# 💍 WedPlan — Express API (Backend)

Express + MongoDB REST API for **WedPlan**, a wedding planning marketplace connecting customers with wedding vendors. The API handles JWT verification against Better Auth's JWKS, services, bookings, admin operations, ImgBB image uploads, and Stripe Premium subscriptions.

## ✨ Features

- **Authentication & authorization**
  - Verifies Better Auth JWTs with `jose` using the remote JWKS endpoint.
  - Validates issuer and audience; loads the user from MongoDB on every request.
  - Returns 401 for missing/invalid tokens, 403 for blocked accounts, and role checks with `requireRole(...)`.
  - Identity always comes from `req.user`; request bodies can never set role, blocked status, or subscription fields.
- **Services**
  - Public listings return only `approved` and active services with search, category, location, and price sorting.
  - Single service lookup by id; invalid ids and unavailable services return JSON errors.
  - Vendors can view their own services, add services, edit services (resets status to pending), toggle availability, and delete their own services.
  - Free Plan allows up to 3 active services; Premium is unlimited. Limit is enforced on create and activation.
  - Image URLs are validated (http/https).
- **Bookings**
  - Customers create booking requests for approved/active services; duplicates for the same service/date are blocked.
  - Vendors and customers cannot book their own service; admins cannot book.
  - Booking statuses: `Pending`, `Accepted`, `Rejected`, `Cancelled`.
  - Vendor sees only requests for their services; customer sees only their own.
  - Vendors can accept/reject only pending requests once; customers can cancel only pending requests.
- **Admin**
  - Stats, user list (search, role filter, secrets projected out), block/unblock (cannot block self or admins; revokes sessions).
  - Service moderation: list with vendor names, approve/reject/pending status changes, activate/deactivate approved services, delete.
  - Read-only transactions list joined with vendor info.
- **Uploads**
  - `POST /uploads/image` requires a valid JWT, accepts one JPEG/PNG/WebP up to 5MB, uploads to ImgBB, and returns `{ url }`.
- **Stripe subscriptions**
  - `POST /stripe/checkout` (vendor only) creates or reuses a Checkout Session for the $29/month Premium plan; blocks repeat checkout when already Premium.
  - Webhook at `POST /stripe/webhook` uses the raw body and verifies `STRIPE_WEBHOOK_SECRET`.
  - Idempotent transaction storage with unique `stripeSessionId`.
  - Activates Premium only on verified webhook events (`checkout.session.completed` / async payment success / `invoice.paid`), verifies the subscription is active before granting access, and downgrades on cancellation/expiration.
  - Expired Premium plans are persisted as Free and reconciled on authenticated, public listing, and admin requests, enforcing the Free active-service limit.
  - Handles both legacy and current Stripe invoice subscription fields (`invoice.subscription` and `invoice.parent.subscription_details.subscription`).
- **Consistent JSON errors** with proper status codes and error codes.

## 🛠️ Technology Stack

- Node.js + Express 5
- MongoDB (official driver)
- Better Auth JWT verification via `jose` + remote JWKS
- Stripe (Checkout + webhooks)
- Multer (memory upload) + ImgBB
- CORS, dotenv

## 📂 Project Structure

```text
WeddingPlan-Server/
├── index.js                 # App wiring, CORS, raw webhook route, error handler
├── src/
│   ├── db.js                # Mongo connection + index setup
│   ├── env.js               # Loads .env before other modules
│   ├── errors.js            # HttpError, asyncHandler, errorHandler
│   ├── plan.js              # Free/Premium plan helpers and limits
│   ├── validation.js        # Validation and category normalization
│   ├── middleware/auth.js   # verifyJWT + requireRole
│   └── routes/
│       ├── services.js
│       ├── bookings.js
│       ├── users.js
│       ├── admin.js
│       ├── uploads.js
│       └── stripe.js
├── .env.example
└── package.json
```

## ⚙️ Installation & Setup

### Prerequisites
- Node.js (LTS) and npm
- MongoDB Atlas database shared with the frontend's Better Auth setup
- ImgBB API key
- Stripe account with a monthly recurring Price for Premium ($29/month)

### 1. Clone and Install

```bash
git clone YOUR_SERVER_REPOSITORY_URL
cd WeddingPlan-Server
npm install
```

### 2. Configure Environment Variables

Copy `.env.example` to `.env` and fill in the values. Never commit `.env`.

**Backend environment variable names:**

- `PORT` — API port (default `8000`)
- `MONGODB_URI` — MongoDB connection string (alternative to `BETTER_AUTH_MONGO_URI`)
- `MONGODB_DB` — database name (default `weddingPlan`)
- `MONGODB_USER`, `MONGODB_PASSWORD` — fallback Atlas credentials
- `BETTER_AUTH_MONGO_URI` — shared MongoDB connection string
- `AUTH_URL` / `BETTER_AUTH_URL` — frontend auth base URL (used to derive JWT issuer/audience defaults and JWKS URL)
- `AUTH_ISSUER` — optional explicit JWT issuer override
- `AUTH_AUDIENCE` — optional explicit JWT audience override
- `CLIENT_URL` — deployed frontend URL (CORS + Stripe redirect URLs)
- `IMGBB_API_KEY` — ImgBB upload key
- `STRIPE_SECRET_KEY` — Stripe secret key
- `STRIPE_PRICE_ID` — Stripe recurring Price ID for Premium
- `STRIPE_WEBHOOK_SECRET` — Stripe webhook signing secret

> The JWT issuer/audience must match the Better Auth frontend's `BETTER_AUTH_URL` (or the frontend `jwt` plugin config). By default Better Auth sets both to its `baseURL`.

### 3. Run Locally

```bash
npm run dev    # node --watch index.js
```

API defaults to http://localhost:8000. Health check: `GET /health`.

### Scripts

```bash
npm run test   # node --check index.js
npm start      # node index.js
npm run dev    # node --watch index.js
```

## 🔌 API Overview

| Method | Endpoint | Access | Purpose |
|---|---|---|---|
| GET | `/` , `/health` | Public | Health/status |
| GET | `/services` | Public | Approved+active listings (search/category/location/sort) |
| GET | `/services/:id` | Public | Single approved+active listing |
| GET | `/services/mine` | Vendor | Own services |
| GET | `/services/mine/:id` | Vendor | Own single service |
| POST | `/services` | Vendor | Create listing (pending, Free limit enforced) |
| PATCH | `/services/:id` | Vendor (owner) | Update listing (resets to pending) |
| PATCH | `/services/:id/availability` | Vendor (owner) | Activate/deactivate (Free limit enforced) |
| DELETE | `/services/:id` | Vendor (owner) / Admin | Delete listing |
| GET | `/bookings` | Authenticated | Role-scoped bookings |
| POST | `/bookings` | Customer | Create booking request |
| PATCH | `/bookings/:id/status` | Customer/Vendor | Cancel pending (customer); accept/reject pending (vendor) |
| GET | `/users/me` | Authenticated | Current profile |
| PATCH | `/users/me` | Authenticated | Update `name`, `image`, `businessName` only |
| GET | `/admin/stats` | Admin | Dashboard stats |
| GET | `/admin/users` | Admin | List users (secrets omitted) |
| PATCH | `/admin/users/:id/block` | Admin | Block/unblock non-admin user |
| GET | `/admin/services` | Admin | List all services |
| PATCH | `/admin/services/:id/status` | Admin | Pending/approved/rejected |
| PATCH | `/admin/services/:id/active` | Admin | Activate/deactivate approved service |
| DELETE | `/admin/services/:id` | Admin | Delete service |
| GET | `/admin/transactions` | Admin | Read-only transactions |
| POST | `/uploads/image` | Authenticated | Upload image to ImgBB (`multipart/form-data`, field `file`) |
| POST | `/stripe/checkout` | Vendor | Create/reuse Premium Checkout Session |
| GET | `/stripe/status` | Vendor | Current plan + transaction status |
| POST | `/stripe/webhook` | Stripe signature | Raw-body verified webhook |

## 🗄️ Data & Indexes

- **user**: includes `role`, `isBlocked`, `blocked`, `businessName`, `subscriptionPlan`, `subscriptionExpiresAt`, `vendorPlan`. Protected fields are never accepted from client input.
- **services**: `vendorId`, `serviceName`/`name`, `category`, `description`, `price`, `location`, `images[]`, `status`, `active`/`isActive`, timestamps.
- **bookings**: `serviceId`, `vendorId`, `customerId`, `eventDate`, `eventLocation`, `message`, `status`, timestamps, active-booking partial unique index.
- **transactions**: `vendorId`, `plan`, `amount`, `currency`, `stripeSessionId` (unique sparse), `stripeSubscriptionId`, `status`, timestamps.

Indexes are created on startup: unique sparse `transactions.stripeSessionId`, `services.status`, `services.vendorId`, `bookings.vendorId`, `bookings.customerId`, and a partial unique active-booking index on `(customerId, serviceId, eventDate)` for pending/accepted statuses.

## 💳 Stripe Webhook Setup

1. Create a recurring monthly Price for $29 in the Stripe Dashboard and set `STRIPE_PRICE_ID`.
2. Add a webhook endpoint pointing to `<API_URL>/stripe/webhook` with events:
   - `checkout.session.completed`
   - `checkout.session.async_payment_succeeded`
   - `checkout.session.async_payment_failed`
   - `invoice.paid`
   - `invoice.payment_failed`
   - `customer.subscription.updated`
   - `customer.subscription.deleted`
3. Set the signing secret as `STRIPE_WEBHOOK_SECRET`.
4. For local testing, forward events with the Stripe CLI to `/stripe/webhook`.

## 🛠️ Promoting an Admin

Admin accounts cannot be created via sign up. Register a normal user first, then promote them in MongoDB:

```js
// MongoDB shell (mongosh)
use weddingPlan
db.user.updateOne(
  { email: "admin@example.com" },
  { $set: { role: "admin" } }
)
```

The user must sign out and sign in again after promotion.

## 🌐 Live Demo

**Live Website:** https://wedding-plan-omega-nine.vercel.app/

## 📌 GitHub Repositories

- **Frontend Repository:** YOUR_CLIENT_REPOSITORY_URL
- **Backend Repository (this repo):** YOUR_SERVER_REPOSITORY_URL

## 🚀 Deployment Notes

- Deploy the API with environment variables set in the host dashboard (Render/Railway/Vercel).
- Set `CLIENT_URL` to the deployed frontend origin and `AUTH_URL` to the deployed frontend URL so CORS, JWT issuer/audience, and Stripe redirects are correct.
- Ensure the Stripe webhook endpoint uses the raw body (handled in `index.js` before `express.json()`).

---

© 2026 WedPlan. All Rights Reserved.
