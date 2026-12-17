export const FREE_ACTIVE_SERVICE_LIMIT = 3;

export function resolveVendorPlan(user) {
  if (!user) return "free";
  const plan = user.subscriptionPlan || user.vendorPlan || "free";
  if (plan !== "premium") return "free";

  const expires = user.subscriptionExpiresAt;
  if (expires) {
    const date = expires instanceof Date ? expires : new Date(expires);
    if (!Number.isNaN(date.getTime()) && date.getTime() < Date.now()) {
      return "free";
    }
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
