// Runs the server on a database that lives in this computer's memory, filled with made-up trips.
// The live database is never opened, and everything is gone when the server stops.
import "dotenv/config";
import { randomBytes } from "node:crypto";
import { MongoMemoryReplSet } from "mongodb-memory-server-core";
import Stripe from "stripe";
import { createApp } from "../app.js";
import { connectDB, getCollections } from "../config/db.js";
import { createTokenVerifier } from "../utils/firebaseToken.js";
import { fillRegularTrips } from "../services/regularTrips.js";
import { demoRegularTrips, demoTrips } from "./demo-trips.js";
import { addSampleData } from "./sample-data.js";

const PORT = process.env.PORT || 5000;
// The database is gone when this stops, so any key will do.
process.env.PASSPORT_KEY ||= randomBytes(32).toString("base64");
const stripeKey = process.env.STRIPE_SECRET_KEY ?? "";
if (!stripeKey.startsWith("sk_test_")) throw new Error("Use a Stripe test key (sk_test_...) here.");

const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
await connectDB({ uri: mongo.getUri(), name: "book-now-local" });
await addSampleData();
const seller = "vendor@example.test";
await getCollections().tickets.insertMany(demoTrips({ "Blauwald Lines": seller, "Lindenweg Travel": seller }));
await getCollections().regularTrips.insertMany(demoRegularTrips("Blauwald Lines", seller));
await fillRegularTrips();

createApp({ verifyIdToken: createTokenVerifier(), stripe: new Stripe(stripeKey) }).listen(PORT, () =>
  console.log(`Book Now API on port ${PORT}, with a temporary test database`),
);
