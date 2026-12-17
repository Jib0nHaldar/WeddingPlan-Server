import { Router } from "express";
import { ObjectId } from "mongodb";

import { getDb } from "../db.js";
import { HttpError, asyncHandler } from "../errors.js";
import { verifyJWT, requireRole, userId } from "../middleware/auth.js";
import { objectId, requiredString } from "../validation.js";

const router = Router();

const ACTIVE_STATUSES = ["Pending", "Accepted", "pending", "accepted"];
const PENDING_STATUSES = ["Pending", "pending"];

function normalizeStatus(value) {
  const raw = String(value || "").toLowerCase();
  if (raw === "accepted") return "Accepted";
  if (raw === "rejected" || raw === "declined") return "Rejected";
  if (raw === "cancelled" || raw === "canceled") return "Cancelled";
  return null;
}

function validateEventDate(value) {
  const eventDate = requiredString(value, "Event date", 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(eventDate)) {
    throw new HttpError(400, "Choose a valid event date.", "VALIDATION_ERROR");
  }
  const parsed = new Date(`${eventDate}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== eventDate) {
    throw new HttpError(400, "Choose a valid event date.", "VALIDATION_ERROR");
  }
  return eventDate;
}

router.use(verifyJWT);

router.get("/", asyncHandler(async (req, res) => {
  const db = await getDb();
  let query;

  if (req.user.role === "vendor") {
    const vendorId = userId(req.user);
    const owned = await db
      .collection("services")
      .find({ vendorId })
      .project({ _id: 1 })
      .toArray();
    const serviceIds = owned.flatMap((service) => [service._id, String(service._id)]);
    query = serviceIds.length
      ? { $or: [{ vendorId }, { serviceId: { $in: serviceIds } }] }
      : { vendorId };
  } else if (req.user.role === "customer") {
    query = { customerId: userId(req.user) };
  } else {
    query = {};
  }

  const bookings = await db
    .collection("bookings")
    .find(query)
    .sort({ createdAt: -1 })
    .limit(200)
    .toArray();

  const serviceObjectIds = Array.from(
    new Set(
      bookings
        .map((booking) => String(booking.serviceId ?? ""))
        .filter((id) => ObjectId.isValid(id))
        .map((id) => new ObjectId(id))
    )
  );
  const services = serviceObjectIds.length
    ? await db
        .collection("services")
        .find({ _id: { $in: serviceObjectIds } })
        .project({ images: 1, location: 1, description: 1 })
        .toArray()
    : [];
  const servicesById = new Map(services.map((service) => [String(service._id), service]));

  res.json(
    bookings.map((booking) => {
      const service = servicesById.get(String(booking.serviceId ?? ""));
      const image = Array.isArray(service?.images)
        ? service.images.find((item) => typeof item === "string") ?? null
        : null;
      return {
        ...booking,
        serviceImage: image,
        serviceLocation: typeof service?.location === "string" ? service.location : null,
      };
    })
  );
}));

router.post("/", requireRole("customer"), asyncHandler(async (req, res) => {
  const db = await getDb();
  const body = req.body || {};
  const serviceId = objectId(body.serviceId, "service id");
  const service = await db.collection("services").findOne({
    _id: serviceId,
    status: "approved",
    active: { $ne: false },
    isActive: { $ne: false },
  });
  if (!service) {
    throw new HttpError(404, "Service is not available for booking.", "NOT_FOUND");
  }

  const customerId = userId(req.user);
  const vendorId = String(service.vendorId);
  if (vendorId === customerId) {
    throw new HttpError(403, "You cannot book your own service.", "FORBIDDEN");
  }

  const eventDate = validateEventDate(body.eventDate);
  const eventLocation = requiredString(body.eventLocation, "Event location", 100);
  if (eventLocation.length < 2) {
    throw new HttpError(400, "Enter an event location between 2 and 100 characters.", "VALIDATION_ERROR");
  }
  const message = typeof body.message === "string" ? body.message.trim().slice(0, 1000) : "";
  if (typeof body.message === "string" && body.message.length > 1000) {
    throw new HttpError(400, "Your message must be 1,000 characters or fewer.", "VALIDATION_ERROR");
  }

  const duplicate = await db.collection("bookings").findOne({
    customerId,
    serviceId: String(service._id),
    eventDate,
    status: { $in: ACTIVE_STATUSES },
  });
  if (duplicate) {
    throw new HttpError(
      409,
      "You already have an active booking for this service and date.",
      "DUPLICATE_BOOKING"
    );
  }

  const vendor = ObjectId.isValid(vendorId)
    ? await db
        .collection("user")
        .findOne(
          { _id: new ObjectId(vendorId) },
          { projection: { name: 1, businessName: 1 } }
        )
    : null;
  const vendorName =
    (typeof vendor?.businessName === "string" && vendor.businessName.trim()) ||
    (typeof service.vendorName === "string" && service.vendorName.trim()) ||
    (typeof vendor?.name === "string" && vendor.name.trim()) ||
    "Wedding professional";
  const serviceTitle =
    (typeof service.name === "string" && service.name.trim()) ||
    (typeof service.serviceName === "string" && service.serviceName.trim()) ||
    "Wedding service";
  const now = new Date();

  const document = {
    serviceId: String(service._id),
    vendorId,
    customerId,
    serviceName: serviceTitle,
    serviceTitle,
    vendorName,
    customerName: req.user.name || "Customer",
    customerEmail: req.user.email || "",
    eventDate,
    eventLocation,
    message,
    customerMessage: message,
    status: "Pending",
    activeFlag: true,
    createdAt: now,
    updatedAt: now,
  };

  const result = await db.collection("bookings").insertOne(document);
  res.status(201).json({ ...document, _id: result.insertedId });
}));

router.patch("/:id/status", asyncHandler(async (req, res) => {
  const db = await getDb();
  const bookingId = objectId(req.params.id, "booking id");
  const status = normalizeStatus(req.body?.status);
  if (!status) {
    throw new HttpError(400, "Invalid booking status.", "VALIDATION_ERROR");
  }

  if (req.user.role === "admin") {
    throw new HttpError(403, "Admins cannot change booking statuses.", "FORBIDDEN");
  }
  if (req.user.role === "customer" && status !== "Cancelled") {
    throw new HttpError(403, "Customers can only cancel bookings.", "FORBIDDEN");
  }
  if (req.user.role === "vendor" && status === "Cancelled") {
    throw new HttpError(403, "Vendors can only accept or reject booking requests.", "FORBIDDEN");
  }

  let ownership = { customerId: userId(req.user) };
  if (req.user.role === "vendor") {
    const vendorId = userId(req.user);
    const ownedServices = await db
      .collection("services")
      .find({ vendorId })
      .project({ _id: 1 })
      .toArray();
    const serviceIds = ownedServices.flatMap((service) => [
      service._id,
      String(service._id),
    ]);
    ownership = serviceIds.length
      ? { $or: [{ vendorId }, { serviceId: { $in: serviceIds } }] }
      : { vendorId };
  }

  const update = {
    $set: { status, updatedAt: new Date() },
    $unset: { activeFlag: "" },
  };
  if (req.user.role === "vendor") {
    update.$set.respondedAt = new Date();
    update.$set.vendorId = userId(req.user);
  }

  const result = await db.collection("bookings").updateOne(
    {
      $and: [
        { _id: bookingId },
        ownership,
        { status: { $in: PENDING_STATUSES } },
      ],
    },
    update
  );
  if (!result.matchedCount) {
    throw new HttpError(
      409,
      "This request is no longer pending or does not belong to your account.",
      "BOOKING_NOT_PENDING"
    );
  }

  res.json({ ok: true, status });
}));

export default router;
