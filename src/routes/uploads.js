import { Router } from "express";
import multer from "multer";

import { HttpError, asyncHandler } from "../errors.js";
import { verifyJWT } from "../middleware/auth.js";

const router = Router();
const ACCEPTED_TYPES = ["image/jpeg", "image/png", "image/webp"];
const MAX_BYTES = 5 * 1024 * 1024;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_BYTES, files: 1 },
  fileFilter: (_req, file, callback) => {
    if (!ACCEPTED_TYPES.includes(file.mimetype)) {
      return callback(new HttpError(400, "Upload a PNG, JPG or WebP image.", "INVALID_IMAGE"));
    }
    callback(null, true);
  },
});

router.post("/image", verifyJWT, upload.single("file"), asyncHandler(async (req, res) => {
  if (!req.file) {
    throw new HttpError(400, "Choose a JPEG, PNG, or WebP image.", "INVALID_IMAGE");
  }
  if (!process.env.IMGBB_API_KEY) {
    throw new HttpError(500, "Image hosting is not configured.", "UPLOAD_CONFIG_ERROR");
  }

  const body = new URLSearchParams({ image: req.file.buffer.toString("base64") });
  let response;
  try {
    response = await fetch(
      `https://api.imgbb.com/1/upload?key=${encodeURIComponent(process.env.IMGBB_API_KEY)}`,
      { method: "POST", body, signal: AbortSignal.timeout(20_000) }
    );
  } catch {
    throw new HttpError(502, "Image hosting is unavailable. Please try again.", "UPLOAD_FAILED");
  }

  const payload = await response.json().catch(() => null);
  const url = payload?.data?.display_url || payload?.data?.url;
  if (typeof url !== "string" || !url.startsWith("https://")) {
    throw new HttpError(502, "ImgBB rejected the image.", "UPLOAD_FAILED");
  }
  res.json({ url });
}));

export default router;
