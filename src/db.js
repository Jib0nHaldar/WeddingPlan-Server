import { MongoClient } from "mongodb";

let client;
let connectionPromise;

function getMongoUri() {
  if (process.env.MONGODB_URI) return process.env.MONGODB_URI;
  if (process.env.BETTER_AUTH_MONGO_URI) return process.env.BETTER_AUTH_MONGO_URI;

  const user = encodeURIComponent(process.env.MONGODB_USER || "");
  const password = encodeURIComponent(process.env.MONGODB_PASSWORD || "");
  return `mongodb+srv://${user}:${password}@ac-s9czkmo-shard-00.fpfogru.mongodb.net/?retryWrites=true&w=majority`;
}

export async function getClient() {
  if (!connectionPromise) {
    client = new MongoClient(getMongoUri(), { serverSelectionTimeoutMS: 10000 });
    connectionPromise = client.connect();
  }

  await connectionPromise;
  return client;
}

export async function getDb() {
  const connected = await getClient();
  return connected.db(process.env.MONGODB_DB || "weddingPlan");
}

async function ensureIndex(collection, keys, options = {}) {
  try {
    await collection.createIndex(keys, options);
  } catch (error) {
    // Drop and recreate when the same key pattern exists with other options.
    if (error?.code === 85 || error?.code === 86) {
      const keyNames = Object.keys(keys);
      const indexes = await collection.indexes().catch(() => []);
      const conflicting = indexes.find((index) => {
        const existingKeys = Object.keys(index.key || {});
        return (
          existingKeys.length === keyNames.length &&
          keyNames.every((key) => existingKeys.includes(key))
        );
      });
      if (conflicting?.name) {
        await collection.dropIndex(conflicting.name).catch(() => {});
      }
      await collection.createIndex(keys, options);
      return;
    }
    throw error;
  }
}

export async function ensureIndexes() {
  const db = await getDb();
  const bookings = db.collection("bookings");

  await Promise.all([
    ensureIndex(db.collection("transactions"), { stripeSessionId: 1 }, {
      unique: true,
      sparse: true,
      name: "stripeSessionId_unique",
    }),
    ensureIndex(db.collection("services"), { status: 1 }, { name: "services_status" }),
    ensureIndex(db.collection("services"), { vendorId: 1 }, { name: "services_vendorId" }),
    ensureIndex(bookings, { vendorId: 1 }, { name: "bookings_vendorId" }),
    ensureIndex(bookings, { customerId: 1 }, { name: "bookings_customerId" }),
    ensureIndex(
      bookings,
      { customerId: 1, serviceId: 1, eventDate: 1 },
      {
        unique: true,
        partialFilterExpression: {
          status: { $in: ["Pending", "Accepted", "pending", "accepted"] },
        },
        name: "one_active_booking_per_service_date",
      }
    ),
  ]);
}
