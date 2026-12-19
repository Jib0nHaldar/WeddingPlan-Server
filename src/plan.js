export const FREE_ACTIVE_SERVICE_LIMIT = 3;

function planField(user) {
  return user?.subscriptionPlan || user?.vendorPlan || "free";
}

function expiryDate(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function isPremiumExpired(user, now = new Date()) {
  if (!user || planField(user) !== "premium") return false;
  const expires = expiryDate(user.subscriptionExpiresAt);
  return Boolean(expires && expires.getTime() <= now.getTime());
}

export function resolveVendorPlan(user) {
  if (!user) return "free";
  const plan = planField(user);
  if (plan !== "premium") return "free";

  const expires = expiryDate(user.subscriptionExpiresAt);
  if (expires && expires.getTime() <= Date.now()) {
    return "free";
  }

  return "premium";
}

export function isUserBlockedDocument(user) {
  return user?.isBlocked === true || user?.blocked === true;
}

export async function countActiveServices(db, vendorId) {
  return db.collection("services").countDocuments({
    vendorId,
    active: { $ne: false },
    isActive: { $ne: false },
  });
}

/**
 * When a vendor drops back to Free (cancellation/expiration), keep the newest
 * three active listings and deactivate the rest so the limit holds.
 */
async function downgradeExpiredVendor(db, vendorId, now) {
  const result = await db.collection("user").updateOne(
    {
      _id: vendorId,
      subscriptionExpiresAt: { $lte: now },
      $or: [{ subscriptionPlan: "premium" }, { vendorPlan: "premium" }],
    },
    {
      $set: {
        subscriptionPlan: "free",
        vendorPlan: "free",
        subscriptionExpiresAt: null,
        updatedAt: new Date(),
      },
    }
  );
  if (result.modifiedCount) {
    await enforceFreePlanLimit(db, String(vendorId));
  }
  return result.modifiedCount > 0;
}

/**
 * Persists a vendor's expired Premium plan as Free and deactivates listings
 * beyond the Free plan limit. Returns the effective plan for this request.
 */
export async function reconcileVendorPlan(db, user, now = new Date()) {
  if (!user || !isPremiumExpired(user, now)) return resolveVendorPlan(user);

  const changed = await downgradeExpiredVendor(db, user._id, now);
  if (changed) {
    user.subscriptionPlan = "free";
    user.vendorPlan = "free";
    user.subscriptionExpiresAt = null;
    return "free";
  }

  // A concurrent renewal or downgrade may have won the race.
  const fresh = await db.collection("user").findOne({ _id: user._id });
  if (!fresh) return "free";
  user.subscriptionPlan = fresh.subscriptionPlan;
  user.vendorPlan = fresh.vendorPlan;
  user.subscriptionExpiresAt = fresh.subscriptionExpiresAt;
  return resolveVendorPlan(fresh);
}

/** Downgrades every vendor whose Premium subscription has expired. */
export async function reconcileExpiredVendorPlans(db, now = new Date()) {
  const expired = await db
    .collection("user")
    .find({
      subscriptionExpiresAt: { $lte: now },
      $or: [{ subscriptionPlan: "premium" }, { vendorPlan: "premium" }],
    })
    .project({ _id: 1 })
    .toArray();

  for (const vendor of expired) {
    await downgradeExpiredVendor(db, vendor._id, now);
  }
}

export async function enforceFreePlanLimit(db, vendorId) {
  const active = await db
    .collection("services")
    .find({
      vendorId,
      active: { $ne: false },
      isActive: { $ne: false },
    })
    .sort({ createdAt: -1 })
    .project({ _id: 1 })
    .toArray();

  if (active.length <= FREE_ACTIVE_SERVICE_LIMIT) return;

  const excessIds = active.slice(FREE_ACTIVE_SERVICE_LIMIT).map((service) => service._id);
  await db.collection("services").updateMany(
    { _id: { $in: excessIds } },
    { $set: { active: false, isActive: false, updatedAt: new Date() } }
  );
}

export function setUserPlan(db, userId, plan, extra = {}) {
  return db.collection("user").updateOne(
    { _id: userId },
    {
      $set: {
        subscriptionPlan: plan,
        vendorPlan: plan,
        updatedAt: new Date(),
        ...extra,
      },
    }
  );
}
