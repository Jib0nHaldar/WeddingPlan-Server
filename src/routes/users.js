import { Router } from "express";
import { ObjectId } from "mongodb";

import { getDb } from "../db.js";
import { HttpError, asyncHandler } from "../errors.js";
import { verifyJWT } from "../middleware/auth.js";
import { resolveVendorPlan } from "../plan.js";

const router = Router();

function isHttpUrl(value) {
  if (typeof value !== "string" || value.length > 2048) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

router.get("/me", verifyJWT, asyncHandler(async (req, res) => {
  const user = req.user;
  res.json({
    id: String(user._id),
    name: user.name ?? "",
    email: user.email ?? "",
    image: user.image ?? null,
    role: user.role ?? "customer",
    businessName: user.businessName ?? null,
    isBlocked: user.isBlocked === true || user.blocked === true,
    subscriptionPlan: resolveVendorPlan(user),
    subscriptionExpiresAt: user.subscriptionExpiresAt ?? null,
  });
}));

// Profile updates may only change display fields. Role, block status and
// subscription fields are never accepted from the request body.
router.patch("/me", verifyJWT, asyncHandler(async (req, res) => {
  const body = req.body ?? {};
  const updates = {};

  if (body.name !== undefined) {
    if (typeof body.name !== "string" || !body.name.trim() || body.name.trim().length > 80) {
      throw new HttpError(
        400,
        "Name is required and must be 80 characters or fewer.",
        "VALIDATION_ERROR"
      );
    }
    updates.name = body.name.trim();
  }

  if (body.image !== undefined) {
    if (body.image === null || body.image === "") {
      updates.image = null;
    } else if (!isHttpUrl(body.image)) {
      throw new HttpError(
        400,
        "Profile image must be an absolute http(s) URL.",
        "VALIDATION_ERROR"
      );
    } else {
      updates.image = body.image;
    }
  }

  if (body.businessName !== undefined) {
    if (req.user.role !== "vendor") {
      throw new HttpError(
        403,
        "Only vendor accounts can set a business name.",
        "FORBIDDEN"
      );
    }
    if (body.businessName !== null && typeof body.businessName !== "string") {
      throw new HttpError(400, "Business name is invalid.", "VALIDATION_ERROR");
    }
    const businessName =
      typeof body.businessName === "string" ? body.businessName.trim() : "";
    if (businessName.length > 80) {
      throw new HttpError(
        400,
        "Business name must be 80 characters or fewer.",
        "VALIDATION_ERROR"
      );
    }
    updates.businessName = businessName || null;
  }

  if (Object.keys(updates).length === 0) {
    throw new HttpError(400, "No supported profile fields were provided.", "VALIDATION_ERROR");
  }

  const db = await getDb();
  const result = await db
    .collection("user")
    .updateOne(
      { _id: ObjectId.isValid(req.user._id) ? new ObjectId(req.user._id) : req.user._id },
      { $set: { ...updates, updatedAt: new Date() } }
    );
  if (!result.matchedCount) {
    throw new HttpError(404, "User account was not found.", "NOT_FOUND");
  }

  res.json({
    id: String(req.user._id),
    name: updates.name ?? req.user.name ?? "",
    email: req.user.email ?? "",
    image: "image" in updates ? updates.image : req.user.image ?? null,
    role: req.user.role ?? "customer",
    businessName:
      "businessName" in updates ? updates.businessName : req.user.businessName ?? null,
  });
}));

export default router;
