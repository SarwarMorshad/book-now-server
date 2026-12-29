import dns from "node:dns";
import { MongoClient } from "mongodb";

let client;
let db;

const uriFromEnv = () => {
  const { DB_USER, DB_PASSWORD, DB_CLUSTER } = process.env;
  return `mongodb+srv://${encodeURIComponent(DB_USER)}:${encodeURIComponent(DB_PASSWORD)}@${DB_CLUSTER}/?retryWrites=true&w=majority`;
};

// The unique ones stop two requests at the same moment from making the same person or payment twice.
const createIndexes = async () => {
  const { users, tickets, regularTrips, bookings, transactions, passports, limits } = getCollections();
  const results = await Promise.allSettled([
    users.createIndex({ email: 1 }, { unique: true }),
    transactions.createIndex({ bookingId: 1 }, { unique: true }),
    bookings.createIndex({ ticketId: 1 }),
    bookings.createIndex({ userId: 1 }),
    // Few bookings have a change that waits, so only those are in it.
    bookings.createIndex({ "change.ticketId": 1 }, { sparse: true }),
    bookings.createIndex({ "pair._id": 1 }, { sparse: true }),
    bookings.createIndex({ createdAt: -1 }),
    tickets.createIndex({ verificationStatus: 1, departureDate: 1 }),
    tickets.createIndex({ vendorEmail: 1 }),
    tickets.createIndex({ regularId: 1, departureDate: 1 }, { sparse: true }),
    regularTrips.createIndex({ vendorEmail: 1 }),
    regularTrips.createIndex({ verificationStatus: 1, filledTo: 1 }),
    // MongoDB deletes each one by itself once its time has come.
    passports.createIndex({ deleteAt: 1 }, { expireAfterSeconds: 0 }),
    limits.createIndex({ resetAt: 1 }, { expireAfterSeconds: 0 }),
  ]);
  for (const { reason } of results) {
    // Old data can hold duplicates. Keep running without the index until they are cleaned up.
    if (reason) console.warn("Index not created:", reason.codeName);
  }
};

export const connectDB = async ({ uri = uriFromEnv(), name = process.env.DB_NAME } = {}) => {
  // Some computers cannot look up Atlas addresses with their own DNS. See .env.example.
  if (process.env.DNS_SERVERS) dns.setServers(process.env.DNS_SERVERS.split(","));
  client = new MongoClient(uri);
  await client.connect();
  db = client.db(name);
  await createIndexes();
};

/** Fails when the database does not answer within 3 seconds. `timeoutMS` waits 30 while it looks for a server. */
export const pingDB = () => db.command({ ping: 1 }, { signal: AbortSignal.timeout(3000) });

/** Fails when the database refuses to save, as a full one does. Writes over the same small document each time. */
export const trySaving = () =>
  getCollections().health.updateOne(
    { _id: "last-check" },
    { $set: { at: new Date() } },
    { upsert: true, timeoutMS: 3000 },
  );

export const closeDB = () => client.close();

export const getCollections = () => {
  if (!db) throw new Error("Call connectDB first.");
  return {
    users: db.collection("users"),
    tickets: db.collection("tickets"),
    regularTrips: db.collection("regularTrips"),
    bookings: db.collection("bookings"),
    transactions: db.collection("transactions"),
    passports: db.collection("passports"),
    health: db.collection("health"),
    limits: db.collection("limits"),
  };
};

/** Runs `work(session)` so that all of its writes are saved, or none of them. */
export const inTransaction = (work) => client.withSession((session) => session.withTransaction(() => work(session)));
