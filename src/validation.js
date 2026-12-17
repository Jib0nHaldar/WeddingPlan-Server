import { ObjectId } from "mongodb";

import { HttpError } from "./errors.js";

export const categories = [
  "Photography & Videography",
  "Wedding Venues",
  "Decoration & Florist",
  "Catering Services",
  "Makeup & Styling",
  "Wedding Fashion",
];

// Older listings stored short category keys, so accept both forms and store
// the canonical label.
export const categoryAliases = {
  photography: "Photography & Videography",
  venues: "Wedding Venues",
  florists: "Decoration & Florist",
  catering: "Catering Services",
  makeup: "Makeup & Styling",
  fashion: "Wedding Fashion",
};

export function normalizeCategory(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (categories.includes(trimmed)) return trimmed;
  return categoryAliases[trimmed.toLowerCase()] ?? null;
}

export function objectId(value, label = "id") {
  if (!ObjectId.isValid(value)) throw new HttpError(400, `Invalid ${label}.`, "INVALID_ID");
  return new ObjectId(value);
}

export function requiredString(value, label, max = 1000) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max) {
    throw new HttpError(400, `${label} is required and must be ${max} characters or fewer.`, "VALIDATION_ERROR");
  }
  return value.trim();
}

export function positivePrice(value) {
  const price = Number(value);
  if (!Number.isFinite(price) || price <= 0) throw new HttpError(400, "Price must be greater than zero.", "VALIDATION_ERROR");
  return Math.round(price);
}

export function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
