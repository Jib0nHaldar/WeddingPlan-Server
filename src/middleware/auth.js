import { createRemoteJWKSet, jwtVerify, errors as joseErrors } from "jose";
import { ObjectId } from "mongodb";

import { HttpError } from "../errors.js";
import { getDb } from "../db.js";
import { isUserBlockedDocument, reconcileVendorPlan } from "../plan.js";

const authUrl = (
  process.env.AUTH_URL ||
  process.env.BETTER_AUTH_URL ||
  "http://localhost:3000"
).replace(/\/+$/, "");
const issuer = process.env.AUTH_ISSUER || authUrl;
const audience = process.env.AUTH_AUDIENCE || authUrl;

let jwks = null;

function getJwks() {
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL(`${authUrl}/api/auth/jwks`));
    // console.log("JWKS URL:", `${authUrl}/api/auth/jwks`);
  }
  return jwks;
  
}

function findUserQuery(userId) {
  if (ObjectId.isValid(userId)) {
    return { $or: [{ _id: new ObjectId(userId) }, { _id: userId }] };
  }
  return { _id: userId };
}

export async function verifyJWT(req, _res, next) {
  try {
    const header = req.headers.authorization || "";
    const [scheme, token] = header.split(" ");
    if (scheme !== "Bearer" || !token) {
      throw new HttpError(401, "Authentication token is required.", "UNAUTHORIZED");
    }

    let payload;
    try {
      const result = await jwtVerify(token, getJwks(), { issuer, audience });
      payload = result.payload;
    } catch (error) {
      if (error instanceof joseErrors.JWTExpired) {
        throw new HttpError(401, "Authentication token has expired.", "TOKEN_EXPIRED");
      }
      throw new HttpError(401, "Invalid authentication token.", "UNAUTHORIZED");
    }

    const userId = typeof payload.sub === "string" ? payload.sub : null;
    if (!userId) {
      throw new HttpError(401, "Invalid authentication token.", "UNAUTHORIZED");
    }

    const db = await getDb();
    const user = await db.collection("user").findOne(findUserQuery(userId));
    if (!user) {
      throw new HttpError(401, "User account was not found.", "UNAUTHORIZED");
    }
    if (isUserBlockedDocument(user)) {
      throw new HttpError(403, "This account is blocked.", "ACCOUNT_BLOCKED");
    }

    await reconcileVendorPlan(db, user);
    req.user = user;
    next();
  } catch (error) {
    next(error);
  }
}

export function requireRole(...roles) {
  return (req, _res, next) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return next(
        new HttpError(403, "You do not have permission for this action.", "FORBIDDEN")
      );
    }
    next();
  };
}

export function userId(user) {
  return String(user._id);
}
