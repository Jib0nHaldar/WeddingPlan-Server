import { Router } from "express";
import { ObjectId } from "mongodb";

import { getDb } from "../db.js";
import { HttpError, asyncHandler } from "../errors.js";
import { verifyJWT, requireRole, userId } from "../middleware/auth.js";
import {
  FREE_ACTIVE_SERVICE_LIMIT,
  countActiveServices,
  reconcileExpiredVendorPlans,
  resolveVendorPlan,
} from "../plan.js";
import { escapeRegex, objectId } from "../validation.js";

const router = Router();
router.use(verifyJWT, requireRole("admin"));
router.use(asyncHandler(async (_req, _res, next) => {
  const db = await getDb();
  await reconcileExpiredVendorPlans(db);
  next();
}));

router.get("/stats", asyncHandler(async (_req, res) => {
  const db = await getDb();
  const [totalUsers, totalVendors, totalCustomers, totalServices, pendingServices, totalTransactions] =
    await Promise.all([
      db.collection("user").countDocuments({}),
      db.collection("user").countDocuments({ role: "vendor" }),
      db.collection("user").countDocuments({ role: "customer" }),
      db.collection("services").countDocuments({}),
      db.collection("services").countDocuments({ status: "pending" }),
      db.collection("transactions").countDocuments({}),
    ]);
  res.json({ totalUsers, totalVendors, totalCustomers, totalServices, pendingServices, totalTransactions });
}));

router.get("/users", asyncHandler(async (req, res) => {
  const db = await getDb();
  const query = {};
  if (req.query.role) query.role = String(req.query.role);
  if (req.query.search) {
    const regex = { $regex: escapeRegex(req.query.search), $options: "i" };
    query.$or = [{ name: regex }, { email: regex }];
  }
  const projection = {
    password: 0,
    passwordHash: 0,
    token: 0,
    accessToken: 0,
    refreshToken: 0,
    idToken: 0,
    twoFactorSecret: 0,
    recoveryCodes: 0,
    emailVerificationToken: 0,
    resetPasswordToken: 0,
  };
  const users = await db
    .collection("user")
    .find(query, { projection })
    .sort({ createdAt: -1 })
    .limit(500)
    .toArray();
  res.json(
    users.map((user) => ({
      ...user,
      blocked: user.isBlocked === true || user.blocked === true,
      isBlocked: user.isBlocked === true || user.blocked === true,
    }))
  );
}));

router.patch("/users/:id/block", asyncHandler(async (req, res) => {
  const db = await getDb();
  const id = objectId(req.params.id, "user id");
  if (String(id) === userId(req.user)) {
    throw new HttpError(400, "You cannot block yourself.", "INVALID_OPERATION");
  }
  const target = await db.collection("user").findOne({ _id: id }, { projection: { role: 1 } });
  if (!target) throw new HttpError(404, "User was not found.", "NOT_FOUND");
  if (target.role === "admin") {
    throw new HttpError(403, "Admin accounts cannot be blocked.", "FORBIDDEN");
  }

  const blocked = Boolean(req.body?.isBlocked ?? req.body?.blocked);
  await db.collection("user").updateOne(
    { _id: id, role: { $ne: "admin" } },
    blocked
      ? {
          $set: {
            isBlocked: true,
            blocked: true,
            blockedAt: new Date(),
            updatedAt: new Date(),
          },
        }
      : {
          $set: { isBlocked: false, blocked: false, updatedAt: new Date() },
          $unset: { blockedAt: "" },
        }
  );

  if (blocked) {
    await db.collection("session").deleteMany({
      userId: { $in: [id, String(id)] },
    });
  }

  res.json({ ok: true, blocked });
}));

router.get("/services", asyncHandler(async (req, res) => {
  const db = await getDb();
  const query = {};
  if (req.query.status) query.status = String(req.query.status);
  if (req.query.category) query.category = String(req.query.category);
  if (req.query.search) {
    const regex = { $regex: escapeRegex(req.query.search), $options: "i" };
    query.$or = [{ name: regex }, { serviceName: regex }, { vendorName: regex }, { location: regex }];
  }
  const services = await db
    .collection("services")
    .find(query)
    .sort({ createdAt: -1 })
    .limit(500)
    .toArray();

  const vendorObjectIds = Array.from(
    new Set(
      services
        .map((service) => String(service.vendorId ?? ""))
        .filter((id) => ObjectId.isValid(id))
        .map((id) => new ObjectId(id))
    )
  );
  const vendors = vendorObjectIds.length
    ? await db
        .collection("user")
        .find(
          { _id: { $in: vendorObjectIds } },
          { projection: { name: 1, businessName: 1 } }
        )
        .toArray()
    : [];
  const vendorsById = new Map(vendors.map((vendor) => [String(vendor._id), vendor]));

  res.json(
    services.map((service) => {
      const vendor = vendorsById.get(String(service.vendorId ?? ""));
      const vendorName =
        (typeof vendor?.businessName === "string" && vendor.businessName.trim()) ||
        (typeof service.vendorName === "string" && service.vendorName.trim()) ||
        (typeof vendor?.name === "string" && vendor.name.trim()) ||
        "Wedding professional";
      const active =
        service.active !== false && service.isActive !== false;
      return {
        ...service,
        vendorName,
        active,
        isActive: active,
      };
    })
  );
}));

router.patch("/services/:id/status", asyncHandler(async (req, res) => {
  const status = ["pending", "approved", "rejected"].includes(req.body?.status)
    ? req.body.status
    : null;
  if (!status) throw new HttpError(400, "Invalid service status.", "VALIDATION_ERROR");

  const db = await getDb();
  const result = await db
    .collection("services")
    .updateOne(
      { _id: objectId(req.params.id, "service id") },
      { $set: { status, updatedAt: new Date() } }
    );
  if (!result.matchedCount) throw new HttpError(404, "Service was not found.", "NOT_FOUND");
  res.json({ ok: true, status });
}));

router.patch("/services/:id/active", asyncHandler(async (req, res) => {
  const active = Boolean(req.body?.isActive ?? req.body?.active);
  const db = await getDb();
  const id = objectId(req.params.id, "service id");
  const service = await db
    .collection("services")
    .findOne({ _id: id, status: "approved" });
  if (!service) {
    throw new HttpError(
      409,
      "Only approved services can be activated or deactivated.",
      "INVALID_OPERATION"
    );
  }

  const currentlyActive = service.active !== false && service.isActive !== false;
  if (active && !currentlyActive) {
    const vendorId = String(service.vendorId ?? "");
    const vendor = ObjectId.isValid(vendorId)
      ? await db.collection("user").findOne({
          $or: [{ _id: new ObjectId(vendorId) }, { _id: vendorId }],
        })
      : await db.collection("user").findOne({ _id: vendorId });
    if (resolveVendorPlan(vendor) === "free") {
      const activeCount = await countActiveServices(db, service.vendorId);
      if (activeCount >= FREE_ACTIVE_SERVICE_LIMIT) {
        throw new HttpError(
          403,
          `The vendor's Free Plan allows up to ${FREE_ACTIVE_SERVICE_LIMIT} active services. Deactivate another service or upgrade them to Premium first.`,
          "PLAN_LIMIT_EXCEEDED"
        );
      }
    }
  }

  const result = await db
    .collection("services")
    .updateOne(
      { _id: id, status: "approved" },
      { $set: { active, isActive: active, updatedAt: new Date() } }
    );
  if (!result.matchedCount) {
    throw new HttpError(404, "Service was not found.", "NOT_FOUND");
  }
  res.json({ ok: true, active });
}));

router.delete("/services/:id", asyncHandler(async (req, res) => {
  const db = await getDb();
  const result = await db
    .collection("services")
    .deleteOne({ _id: objectId(req.params.id, "service id") });
  if (!result.deletedCount) throw new HttpError(404, "Service was not found.", "NOT_FOUND");
  res.status(204).end();
}));

router.get("/transactions", asyncHandler(async (_req, res) => {
  const db = await getDb();
  const transactions = await db
    .collection("transactions")
    .find({})
    .sort({ createdAt: -1 })
    .limit(500)
    .toArray();

  const vendorIds = Array.from(
    new Set(
      transactions
        .map((transaction) => String(transaction.vendorId ?? ""))
        .filter((id) => ObjectId.isValid(id))
        .map((id) => new ObjectId(id))
    )
  );
  const vendors = vendorIds.length
    ? await db
        .collection("user")
        .find(
          { _id: { $in: vendorIds } },
          { projection: { name: 1, email: 1, businessName: 1 } }
        )
        .toArray()
    : [];
  const vendorsById = new Map(vendors.map((vendor) => [String(vendor._id), vendor]));

  res.json(
    transactions.map((transaction) => {
      const vendor = vendorsById.get(String(transaction.vendorId));
      return {
        ...transaction,
        vendorName:
          (typeof vendor?.businessName === "string" && vendor.businessName) ||
          (typeof vendor?.name === "string" && vendor.name) ||
          "Vendor",
        vendorEmail: typeof vendor?.email === "string" ? vendor.email : "",
      };
    })
  );
}));

export default router;
