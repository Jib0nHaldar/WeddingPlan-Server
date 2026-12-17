import { Router } from "express";
import Stripe from "stripe";
import { ObjectId } from "mongodb";

import { getDb } from "../db.js";
import { HttpError, asyncHandler } from "../errors.js";
import { verifyJWT, requireRole, userId } from "../middleware/auth.js";
import {
  enforceFreePlanLimit,
  resolveVendorPlan,
  setUserPlan,
} from "../plan.js";

const router = Router();
const clientUrl = (process.env.CLIENT_URL || "http://localhost:3000").replace(/\/+$/, "");
const PREMIUM_MONTHLY_PRICE = 29;

let stripeInstance = null;
function getStripe() {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) return null;
  if (!stripeInstance) stripeInstance = new Stripe(key);
  return stripeInstance;
}

function toObjectId(value) {
  return ObjectId.isValid(value) ? new ObjectId(value) : null;
}

function periodEndOf(subscription) {
  const seconds =
    subscription?.current_period_end ??
    subscription?.items?.data?.[0]?.current_period_end ??
    null;
  return typeof seconds === "number" ? new Date(seconds * 1000) : null;
}

router.get("/status", verifyJWT, requireRole("vendor"), asyncHandler(async (req, res) => {
  const db = await getDb();
  const sessionId = typeof req.query.session_id === "string" ? req.query.session_id : "";
  const transaction = sessionId
    ? await db.collection("transactions").findOne({
        stripeSessionId: sessionId,
        vendorId: userId(req.user),
      })
    : null;

  res.json({
    plan: resolveVendorPlan(req.user),
    transactionStatus: transaction?.status ?? null,
  });
}));

router.post("/checkout", verifyJWT, requireRole("vendor"), asyncHandler(async (req, res) => {
  const stripe = getStripe();
  const priceId = process.env.STRIPE_PRICE_ID;
  if (!stripe || !priceId) {
    throw new HttpError(500, "Stripe is not configured.", "STRIPE_CONFIG_ERROR");
  }

  if (resolveVendorPlan(req.user) === "premium") {
    throw new HttpError(409, "Premium is already active.", "ALREADY_PREMIUM");
  }

  const vendorId = userId(req.user);
  const db = await getDb();

  // Reuse an existing open checkout session when possible to avoid duplicates.
  const existing = await db.collection("transactions").findOne({
    vendorId,
    plan: "premium",
    status: "pending",
    stripeSessionId: { $exists: true },
  });

  let url = null;
  if (existing?.stripeSessionId) {
    try {
      const existingSession = await stripe.checkout.sessions.retrieve(existing.stripeSessionId);
      if (existingSession.status === "open" && existingSession.url) {
        url = existingSession.url;
      }
    } catch {
      url = null;
    }
  }

  if (!url) {
    const session = await stripe.checkout.sessions.create({
      mode: "subscription",
      line_items: [{ price: priceId, quantity: 1 }],
      customer_email: req.user.email,
      client_reference_id: vendorId,
      metadata: { vendorId, plan: "premium" },
      subscription_data: { metadata: { vendorId, plan: "premium" } },
      success_url: `${clientUrl}/dashboard/vendor/payment-success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${clientUrl}/dashboard/vendor/payment-cancelled`,
    });
    await db.collection("transactions").updateOne(
      { stripeSessionId: session.id },
      {
        $setOnInsert: {
          vendorId,
          plan: "premium",
          amount: PREMIUM_MONTHLY_PRICE,
          currency: "usd",
          stripeSessionId: session.id,
          status: "pending",
          createdAt: new Date(),
        },
      },
      { upsert: true }
    );
    url = session.url;
  }

  if (!url) throw new HttpError(502, "Stripe did not return a checkout URL.", "STRIPE_ERROR");
  res.json({ url });
}));

async function resolveVendorId(db, subscription) {
  const fromMetadata = subscription?.metadata?.vendorId;
  if (typeof fromMetadata === "string" && ObjectId.isValid(fromMetadata)) {
    return fromMetadata;
  }

  const transaction = subscription?.id
    ? await db.collection("transactions").findOne({ stripeSubscriptionId: subscription.id })
    : null;
  return typeof transaction?.vendorId === "string" ? transaction.vendorId : null;
}

async function downgradeVendor(db, vendorId) {
  const objectId = toObjectId(vendorId);
  if (!objectId) return;
  await setUserPlan(db, objectId, "free", { subscriptionExpiresAt: null });
  await enforceFreePlanLimit(db, vendorId);
}

export async function stripeWebhook(req, res) {
  const stripe = getStripe();
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!stripe || !webhookSecret) {
    return res.status(500).json({
      error: { code: "STRIPE_CONFIG_ERROR", message: "Stripe is not configured." },
    });
  }

  let event;
  try {
    event = stripe.webhooks.constructEvent(
      req.body,
      req.headers["stripe-signature"],
      webhookSecret
    );
  } catch {
    return res.status(400).json({
      error: { code: "INVALID_WEBHOOK", message: "Invalid Stripe signature." },
    });
  }

  try {
    const db = await getDb();

    if (event.type === "checkout.session.completed") {
      const session = event.data.object;
      const vendorId = session.metadata?.vendorId || session.client_reference_id;
      if (vendorId && ObjectId.isValid(vendorId)) {
        let subscription = null;
        if (typeof session.subscription === "string") {
          try {
            subscription = await stripe.subscriptions.retrieve(session.subscription);
          } catch {
            subscription = null;
          }
        }
        const expiresAt = periodEndOf(subscription);
        const amount =
          typeof session.amount_total === "number"
            ? Math.round(session.amount_total) / 100
            : PREMIUM_MONTHLY_PRICE;

        // Idempotent: unique stripeSessionId upsert.
        await db.collection("transactions").updateOne(
          { stripeSessionId: session.id },
          {
            $set: {
              vendorId,
              plan: "premium",
              amount,
              currency: (session.currency || "usd").toLowerCase(),
              stripeSubscriptionId:
                typeof session.subscription === "string"
                  ? session.subscription
                  : session.subscription?.id ?? null,
              stripeCustomerId:
                typeof session.customer === "string"
                  ? session.customer
                  : session.customer?.id ?? null,
              status: "paid",
              updatedAt: new Date(),
            },
            $setOnInsert: { createdAt: new Date() },
          },
          { upsert: true }
        );

        await setUserPlan(db, new ObjectId(vendorId), "premium", {
          subscriptionExpiresAt: expiresAt,
          stripeSubscriptionId:
            typeof session.subscription === "string"
              ? session.subscription
              : session.subscription?.id ?? null,
          stripeCustomerId:
            typeof session.customer === "string"
              ? session.customer
              : session.customer?.id ?? null,
        });
      }
    }

    if (event.type === "invoice.paid") {
      const invoice = event.data.object;
      const subscriptionId =
        typeof invoice.subscription === "string"
          ? invoice.subscription
          : invoice.subscription?.id;
      if (subscriptionId) {
        const vendorId = await resolveVendorId(db, {
          id: subscriptionId,
          metadata: invoice.subscription_details?.metadata || invoice.metadata || {},
        });
        if (vendorId) {
          let expiresAt = null;
          try {
            const subscription = await stripe.subscriptions.retrieve(subscriptionId);
            expiresAt = periodEndOf(subscription);
            if (ObjectId.isValid(vendorId)) {
              await db.collection("user").updateOne(
                { _id: new ObjectId(vendorId) },
                {
                  $set: {
                    stripeSubscriptionId: subscriptionId,
                    ...(expiresAt ? { subscriptionExpiresAt: expiresAt } : {}),
                    updatedAt: new Date(),
                  },
                }
              );
            }
          } catch {
            // The webhook still marks the existing transaction below.
          }
          await db
            .collection("transactions")
            .updateMany(
              { vendorId, stripeSubscriptionId: subscriptionId, status: "pending" },
              { $set: { status: "paid", updatedAt: new Date() } }
            );
          if (ObjectId.isValid(vendorId)) {
            await setUserPlan(db, new ObjectId(vendorId), "premium", {});
          }
        }
      }
    }

    if (event.type === "invoice.payment_failed") {
      const invoice = event.data.object;
      const subscriptionId =
        typeof invoice.subscription === "string"
          ? invoice.subscription
          : invoice.subscription?.id;
      if (subscriptionId) {
        const vendorId = await resolveVendorId(db, {
          id: subscriptionId,
          metadata: invoice.subscription_details?.metadata || invoice.metadata || {},
        });
        if (vendorId) {
          await db.collection("transactions").updateOne(
            { stripeSubscriptionId: subscriptionId, vendorId },
            { $set: { status: "failed", updatedAt: new Date() } }
          );
        }
      }
    }

    if (event.type === "customer.subscription.updated") {
      const subscription = event.data.object;
      const vendorId = await resolveVendorId(db, subscription);
      if (vendorId) {
        const inactive = ["canceled", "unpaid", "incomplete_expired"].includes(
          subscription.status
        );
        if (inactive) {
          await downgradeVendor(db, vendorId);
        } else {
          const expiresAt = periodEndOf(subscription);
          if (expiresAt && ObjectId.isValid(vendorId)) {
            await db.collection("user").updateOne(
              { _id: new ObjectId(vendorId) },
              { $set: { subscriptionExpiresAt: expiresAt, updatedAt: new Date() } }
            );
          }
        }
      }
    }

    if (event.type === "customer.subscription.deleted") {
      const subscription = event.data.object;
      const vendorId = await resolveVendorId(db, subscription);
      if (vendorId) {
        await db.collection("transactions").updateMany(
          { vendorId, stripeSubscriptionId: subscription.id },
          { $set: { status: "cancelled", updatedAt: new Date() } }
        );
        await downgradeVendor(db, vendorId);
      }
    }

    res.json({ received: true });
  } catch (error) {
    console.error("Stripe webhook error:", error);
    res.status(500).json({
      error: { code: "WEBHOOK_ERROR", message: "Webhook processing failed." },
    });
  }
}

export default router;
