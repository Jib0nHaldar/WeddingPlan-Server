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
const ACTIVE_SUBSCRIPTION_STATUSES = new Set(["active", "trialing", "past_due"]);
const INACTIVE_SUBSCRIPTION_STATUSES = new Set([
  "canceled",
  "unpaid",
  "incomplete_expired",
  "paused",
]);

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

function idOf(value) {
  if (typeof value === "string") return value;
  return typeof value?.id === "string" ? value.id : null;
}

function periodEndOf(subscription) {
  const seconds =
    subscription?.current_period_end ??
    subscription?.items?.data?.[0]?.current_period_end ??
    null;
  return typeof seconds === "number" ? new Date(seconds * 1000) : null;
}

function subscriptionAllowsPremium(subscription) {
  return ACTIVE_SUBSCRIPTION_STATUSES.has(subscription?.status);
}

// Stripe API versions before and after 2025-03-31 expose the invoice's
// subscription in different locations.
function subscriptionIdFromInvoice(invoice) {
  return (
    idOf(invoice?.subscription) ??
    idOf(invoice?.parent?.subscription_details?.subscription) ??
    idOf(invoice?.subscription_details?.subscription)
  );
}

function metadataFromInvoice(invoice) {
  return (
    invoice?.parent?.subscription_details?.metadata ||
    invoice?.subscription_details?.metadata ||
    invoice?.metadata ||
    {}
  );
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

async function resolveVendorId(db, subscription, fallbackMetadata = {}) {
  const metadata = subscription?.metadata || fallbackMetadata || {};
  const fromMetadata = metadata.vendorId;
  if (typeof fromMetadata === "string" && ObjectId.isValid(fromMetadata)) {
    return fromMetadata;
  }

  const subscriptionId = idOf(subscription?.id) || idOf(subscription);
  if (!subscriptionId) return null;

  const transaction = await db
    .collection("transactions")
    .findOne({ stripeSubscriptionId: subscriptionId });
  if (
    typeof transaction?.vendorId === "string" &&
    ObjectId.isValid(transaction.vendorId)
  ) {
    return transaction.vendorId;
  }

  const user = await db.collection("user").findOne(
    { stripeSubscriptionId: subscriptionId },
    { projection: { _id: 1 } }
  );
  return user?._id ? String(user._id) : null;
}

async function activateVendorPremium(db, vendorId, subscription, customerId) {
  const objectId = toObjectId(vendorId);
  if (!objectId) return;
  const expiresAt = periodEndOf(subscription);
  if (!expiresAt) {
    throw new Error("Stripe subscription is missing its current period end.");
  }
  await setUserPlan(db, objectId, "premium", {
    subscriptionExpiresAt: expiresAt,
    ...(idOf(subscription?.id) ? { stripeSubscriptionId: idOf(subscription.id) } : {}),
    ...(customerId ? { stripeCustomerId: customerId } : {}),
  });
}

async function downgradeVendor(db, vendorId) {
  const objectId = toObjectId(vendorId);
  if (!objectId) return;
  await setUserPlan(db, objectId, "free", { subscriptionExpiresAt: null });
  await enforceFreePlanLimit(db, vendorId);
}

async function processCheckoutSession(db, stripe, session) {
  const vendorId = session.metadata?.vendorId || session.client_reference_id;
  const subscriptionId = idOf(session.subscription);
  if (!vendorId || !ObjectId.isValid(vendorId) || !subscriptionId) return;

  const subscription =
    typeof session.subscription === "object" && session.subscription !== null
      ? session.subscription
      : await stripe.subscriptions.retrieve(subscriptionId);
  const customerId = idOf(session.customer) || idOf(subscription?.customer);
  const amount =
    typeof session.amount_total === "number"
      ? Math.round(session.amount_total) / 100
      : PREMIUM_MONTHLY_PRICE;

  // Store the mapping on first receipt so invoice events arriving before this
  // event can still be tied back to the vendor.
  await db.collection("transactions").updateOne(
    { stripeSessionId: session.id },
    {
      $set: {
        vendorId,
        plan: "premium",
        amount,
        currency: (session.currency || "usd").toLowerCase(),
        stripeSubscriptionId: subscriptionId,
        stripeCustomerId: customerId,
        updatedAt: new Date(),
      },
      $setOnInsert: {
        stripeSessionId: session.id,
        status: "pending",
        createdAt: new Date(),
      },
    },
    { upsert: true }
  );

  const paymentConfirmed = session.payment_status !== "unpaid";
  if (!paymentConfirmed || !subscriptionAllowsPremium(subscription)) {
    return;
  }

  await db.collection("transactions").updateOne(
    { stripeSessionId: session.id, status: { $ne: "cancelled" } },
    { $set: { status: "paid", updatedAt: new Date() } }
  );
  await activateVendorPremium(db, vendorId, subscription, customerId);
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

    if (
      event.type === "checkout.session.completed" ||
      event.type === "checkout.session.async_payment_succeeded"
    ) {
      await processCheckoutSession(db, stripe, event.data.object);
    }

    if (event.type === "checkout.session.async_payment_failed") {
      const session = event.data.object;
      if (typeof session.id === "string") {
        await db.collection("transactions").updateOne(
          { stripeSessionId: session.id, status: { $ne: "cancelled" } },
          { $set: { status: "failed", updatedAt: new Date() } }
        );
      }
    }

    if (event.type === "invoice.paid") {
      const invoice = event.data.object;
      const subscriptionId = subscriptionIdFromInvoice(invoice);
      if (subscriptionId) {
        const subscription = await stripe.subscriptions.retrieve(subscriptionId);
        const vendorId = await resolveVendorId(
          db,
          subscription,
          metadataFromInvoice(invoice)
        );
        if (vendorId) {
          const customerId =
            idOf(subscription?.customer) || idOf(invoice?.customer);
          if (subscriptionAllowsPremium(subscription)) {
            await activateVendorPremium(
              db,
              vendorId,
              subscription,
              customerId
            );
            await db.collection("transactions").updateMany(
              {
                vendorId,
                stripeSubscriptionId: subscriptionId,
                status: { $ne: "cancelled" },
              },
              { $set: { status: "paid", updatedAt: new Date() } }
            );
          } else if (INACTIVE_SUBSCRIPTION_STATUSES.has(subscription.status)) {
            await downgradeVendor(db, vendorId);
          }
        }
      }
    }

    if (event.type === "invoice.payment_failed") {
      const invoice = event.data.object;
      const subscriptionId = subscriptionIdFromInvoice(invoice);
      if (subscriptionId) {
        const vendorId = await resolveVendorId(
          db,
          { id: subscriptionId },
          metadataFromInvoice(invoice)
        );
        if (vendorId) {
          await db.collection("transactions").updateMany(
            {
              vendorId,
              stripeSubscriptionId: subscriptionId,
              status: { $ne: "cancelled" },
            },
            { $set: { status: "failed", updatedAt: new Date() } }
          );
        }
      }
    }

    if (event.type === "customer.subscription.updated") {
      const subscription = event.data.object;
      const vendorId = await resolveVendorId(db, subscription);
      if (vendorId) {
        if (INACTIVE_SUBSCRIPTION_STATUSES.has(subscription.status)) {
          await downgradeVendor(db, vendorId);
        } else if (subscriptionAllowsPremium(subscription)) {
          await activateVendorPremium(
            db,
            vendorId,
            subscription,
            idOf(subscription.customer)
          );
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
