import express from "express";
import cors from "cors";

import "./src/env.js";
import { ensureIndexes } from "./src/db.js";
import { errorHandler } from "./src/errors.js";
import adminRoutes from "./src/routes/admin.js";
import bookingRoutes from "./src/routes/bookings.js";
import serviceRoutes from "./src/routes/services.js";
import stripeRoutes, { stripeWebhook } from "./src/routes/stripe.js";
import uploadRoutes from "./src/routes/uploads.js";
import userRoutes from "./src/routes/users.js";

const app = express();
const PORT = Number(process.env.PORT || 8000);
const allowedOrigins = new Set(
  [
    process.env.CLIENT_URL,
    "http://localhost:3000",
    "http://127.0.0.1:3000",
  ].filter(Boolean)
);

app.disable("x-powered-by");
app.use(
  cors({
    origin: (origin, callback) => {
      callback(null, !origin || allowedOrigins.has(origin));
    },
    credentials: true,
  })
);

// Stripe needs the raw request body for signature verification.
app.post("/stripe/webhook", express.raw({ type: "application/json" }), stripeWebhook);
app.use(express.json({ limit: "1mb" }));

app.get("/", (_req, res) => res.json({ name: "WedPlan API", status: "ok" }));
app.get("/health", (_req, res) => res.json({ status: "ok" }));

app.use("/services", serviceRoutes);
app.use("/bookings", bookingRoutes);
app.use("/admin", adminRoutes);
app.use("/uploads", uploadRoutes);
app.use("/users", userRoutes);
app.use("/stripe", stripeRoutes);

app.use((_req, res) => {
  res.status(404).json({
    error: { code: "NOT_FOUND", message: "The requested endpoint was not found." },
  });
});
app.use(errorHandler);

await ensureIndexes().catch((error) => {
  console.error("Index setup failed:", error);
});
if (!process.env.VERCEL) {
  app.listen(PORT, () => console.log(`WedPlan API listening on ${PORT}`));
}

export default app;
