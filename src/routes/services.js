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
import {
  categoryAliases,
  escapeRegex,
  normalizeCategory,
  objectId,
  positivePrice,
  requiredString,
} from "../validation.js";

const router = Router();

const MAX_IMAGES = 5;

function publicFilter() {
  return {
    status: "approved",
    active: { $ne: false },
    isActive: { $ne: false },
  };
}

function validateImages(value) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new HttpError(400, "Images must be a list of image URLs.", "VALIDATION_ERROR");
  }
  if (value.length > MAX_IMAGES) {
    throw new HttpError(400, `Add up to ${MAX_IMAGES} service images.`, "VALIDATION_ERROR");
  }
  const images = [];
  for (const image of value) {
    if (typeof image !== "string" || image.length > 2048) {
      throw new HttpError(400, "Each image must be a valid URL.", "VALIDATION_ERROR");
    }
    try {
      const url = new URL(image);
      if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("protocol");
    } catch {
      throw new HttpError(400, "Each image must be an absolute http(s) URL.", "VALIDATION_ERROR");
    }
    images.push(image);
  }
  return images;
}

function validateCategory(value) {
  const category = normalizeCategory(value);
  if (!category) {
    throw new HttpError(400, "Choose a valid service category.", "VALIDATION_ERROR");
  }
  return category;
}

async function attachVendors(db, services) {
  const ids = Array.from(
    new Set(
      services
        .map((service) => String(service.vendorId ?? ""))
        .filter((id) => ObjectId.isValid(id))
        .map((id) => new ObjectId(id))
    )
  );
  const vendors = ids.length
    ? await db
        .collection("user")
        .find(
          { _id: { $in: ids } },
          { projection: { name: 1, businessName: 1, subscriptionPlan: 1, vendorPlan: 1, subscriptionExpiresAt: 1 } }
        )
        .toArray()
    : [];
  const byId = new Map(vendors.map((vendor) => [String(vendor._id), vendor]));

  return services.map((service) => {
    const vendor = byId.get(String(service.vendorId));
    const vendorName =
      (typeof vendor?.businessName === "string" && vendor.businessName.trim()) ||
      (typeof service.vendorName === "string" && service.vendorName.trim()) ||
      (typeof vendor?.name === "string" && vendor.name.trim()) ||
      "Wedding professional";

    return {
      ...service,
      vendorName,
      vendorPlan: resolveVendorPlan(vendor),
      active: service.active !== false && service.isActive !== false,
    };
  });
}

// Older listings may store either the short key or the full category label.
function categoryVariants(value) {
  const canonical = normalizeCategory(value);
  if (!canonical) return null;
  const alias = Object.keys(categoryAliases).find(
    (key) => categoryAliases[key] === canonical
  );
  return [canonical, alias].filter(Boolean);
}

function publicSearchFilter(req) {
  const clauses = [publicFilter()];

  if (req.query.search) {
    const regex = { $regex: escapeRegex(req.query.search), $options: "i" };
    clauses.push({ $or: [{ name: regex }, { serviceName: regex }] });
  }
  if (req.query.category) {
    clauses.push({
      category: {
        $in: [String(req.query.category), ...(categoryVariants(req.query.category) || [])],
      },
    });
  }
  if (req.query.location) {
    clauses.push({
      location: { $regex: escapeRegex(req.query.location), $options: "i" },
    });
  }

  return { $and: clauses };
}

router.get("/", asyncHandler(async (req, res) => {
  const db = await getDb();
  await reconcileExpiredVendorPlans(db);
  const sort =
    req.query.sort === "price_desc"
      ? { price: -1 }
      : req.query.sort === "price_asc"
        ? { price: 1 }
        : { createdAt: -1 };
  const services = await db
    .collection("services")
    .find(publicSearchFilter(req))
    .sort(sort)
    .limit(100)
    .toArray();
  res.json(await attachVendors(db, services));
}));

router.get("/mine", verifyJWT, requireRole("vendor"), asyncHandler(async (req, res) => {
  const db = await getDb();
  const services = await db
    .collection("services")
    .find({ vendorId: userId(req.user) })
    .sort({ createdAt: -1 })
    .limit(100)
    .toArray();
  res.json(services);
}));

router.get("/mine/:id", verifyJWT, requireRole("vendor"), asyncHandler(async (req, res) => {
  const db = await getDb();
  const service = await db.collection("services").findOne({
    _id: objectId(req.params.id, "service id"),
    vendorId: userId(req.user),
  });
  if (!service) throw new HttpError(404, "Service was not found.", "NOT_FOUND");
  res.json(service);
}));

router.get("/:id", asyncHandler(async (req, res) => {
  const db = await getDb();
  await reconcileExpiredVendorPlans(db);
  const service = await db.collection("services").findOne({
    _id: objectId(req.params.id, "service id"),
    ...publicFilter(),
  });
  if (!service) throw new HttpError(404, "Service was not found.", "NOT_FOUND");
  const [withVendor] = await attachVendors(db, [service]);
  res.json(withVendor);
}));

router.post("/", verifyJWT, requireRole("vendor"), asyncHandler(async (req, res) => {
  const db = await getDb();
  const body = req.body || {};
  const vendorId = userId(req.user);
  const plan = resolveVendorPlan(req.user);

  if (plan === "free") {
    const activeCount = await countActiveServices(db, vendorId);
    if (activeCount >= FREE_ACTIVE_SERVICE_LIMIT) {
      throw new HttpError(
        403,
        `Your Free Plan allows up to ${FREE_ACTIVE_SERVICE_LIMIT} active services. Upgrade to Premium or deactivate a service first.`,
        "PLAN_LIMIT_EXCEEDED"
      );
    }
  }

  const name = requiredString(body.serviceName || body.name, "Service name", 80);
  if (name.length < 3) {
    throw new HttpError(400, "Service name must be at least 3 characters.", "VALIDATION_ERROR");
  }
  const now = new Date();
  const document = {
    vendorId,
    vendorName:
      (typeof req.user.businessName === "string" && req.user.businessName.trim()) ||
      req.user.name ||
      "Wedding professional",
    serviceName: name,
    name,
    category: validateCategory(body.category),
    description: requiredString(body.description, "Description", 1000),
    price: positivePrice(body.price),
    location: requiredString(body.location, "Location", 100),
    images: validateImages(body.images) ?? [],
    status: "pending",
    isActive: true,
    active: true,
    createdAt: now,
    updatedAt: now,
  };
  const result = await db.collection("services").insertOne(document);
  res.status(201).json({ ...document, _id: result.insertedId });
}));

router.patch("/:id", verifyJWT, requireRole("vendor"), asyncHandler(async (req, res) => {
  const db = await getDb();
  const id = objectId(req.params.id, "service id");
  const body = req.body || {};
  const updates = {};

  if (body.name !== undefined || body.serviceName !== undefined) {
    const name = requiredString(body.name || body.serviceName, "Service name", 80);
    if (name.length < 3) {
      throw new HttpError(400, "Service name must be at least 3 characters.", "VALIDATION_ERROR");
    }
    updates.name = name;
    updates.serviceName = name;
  }
  if (body.category !== undefined) updates.category = validateCategory(body.category);
  if (body.description !== undefined) {
    updates.description = requiredString(body.description, "Description", 1000);
  }
  if (body.location !== undefined) {
    updates.location = requiredString(body.location, "Location", 100);
  }
  if (body.price !== undefined) updates.price = positivePrice(body.price);
  if (body.images !== undefined) updates.images = validateImages(body.images) ?? [];
  updates.status = "pending";
  updates.updatedAt = new Date();

  const result = await db.collection("services").updateOne(
    { _id: id, vendorId: userId(req.user) },
    { $set: updates }
  );
  if (!result.matchedCount) throw new HttpError(404, "Service was not found.", "NOT_FOUND");
  res.json({ ok: true });
}));

router.patch("/:id/availability", verifyJWT, requireRole("vendor"), asyncHandler(async (req, res) => {
  const db = await getDb();
  const id = objectId(req.params.id, "service id");
  const active = Boolean(req.body?.isActive ?? req.body?.active);
  const vendorId = userId(req.user);

  if (active) {
    const plan = resolveVendorPlan(req.user);
    if (plan === "free") {
      const activeCount = await countActiveServices(db, vendorId);
      const current = await db
        .collection("services")
        .findOne(
          { _id: id, vendorId },
          { projection: { active: 1, isActive: 1 } }
        );
      if (!current) throw new HttpError(404, "Service was not found.", "NOT_FOUND");
      const currentlyInactive =
        current.active === false || current.isActive === false;
      if (currentlyInactive && activeCount >= FREE_ACTIVE_SERVICE_LIMIT) {
        throw new HttpError(
          403,
          `Your Free Plan allows up to ${FREE_ACTIVE_SERVICE_LIMIT} active services. Upgrade to Premium or deactivate another service first.`,
          "PLAN_LIMIT_EXCEEDED"
        );
      }
    }
  }

  const result = await db.collection("services").updateOne(
    { _id: id, vendorId },
    { $set: { active, isActive: active, updatedAt: new Date() } }
  );
  if (!result.matchedCount) throw new HttpError(404, "Service was not found.", "NOT_FOUND");
  res.json({ ok: true });
}));

router.delete("/:id", verifyJWT, requireRole("vendor", "admin"), asyncHandler(async (req, res) => {
  const db = await getDb();
  const query = { _id: objectId(req.params.id, "service id") };
  if (req.user.role === "vendor") query.vendorId = userId(req.user);
  const result = await db.collection("services").deleteOne(query);
  if (!result.deletedCount) throw new HttpError(404, "Service was not found.", "NOT_FOUND");
  res.status(204).end();
}));

export default router;
