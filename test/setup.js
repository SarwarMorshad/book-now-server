import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { MongoClient, ObjectId } from "mongodb";
import { MongoMemoryReplSet } from "mongodb-memory-server-core";
import Stripe from "stripe";
import { createApp } from "../app.js";
import { closeDB, connectDB, getCollections } from "../config/db.js";
import { createTokenVerifier } from "../utils/firebaseToken.js";
import { createSession } from "../utils/session.js";

const PROJECT = "test-project";
const ISSUER = `https://securetoken.google.com/${PROJECT}`;

/** Stands in for Stripe: keeps payments in memory and can pretend a card was charged. */
const fakeStripe = () => {
  const intents = new Map();
  const byKey = new Map();
  const add = (fields) => {
    const id = `pi_${intents.size + 1}`;
    const intent = {
      id,
      client_secret: `${id}_secret`,
      status: "requires_payment_method",
      amount_received: 0,
      ...fields,
    };
    intents.set(id, intent);
    return intent;
  };
  const given = [];
  return {
    // The real signature check. It needs no connection and no real key.
    webhooks: new Stripe("sk_test_none").webhooks,
    intents,
    given,
    add,
    charge: (id) => {
      const intent = intents.get(id);
      Object.assign(intent, { status: "succeeded", amount_received: intent.amount });
    },
    paymentIntents: {
      create: async (fields, { idempotencyKey }) => {
        if (!byKey.has(idempotencyKey)) byKey.set(idempotencyKey, add(fields));
        return byKey.get(idempotencyKey);
      },
      retrieve: async (id) => {
        if (!intents.has(id)) throw Object.assign(new Error("No such payment"), { code: "resource_missing" });
        return intents.get(id);
      },
      cancel: async (id) => {
        const intent = intents.get(id);
        if (intent.status === "succeeded") throw new Error("This payment is finished.");
        intent.status = "canceled";
      },
    },
    refunds: {
      create: async ({ payment_intent, amount, metadata }, { idempotencyKey }) => {
        const before = given.find((r) => r.key === idempotencyKey);
        if (before) return before;
        const left = intents.get(payment_intent)?.amount_received ?? 0;
        const refund = { key: idempotencyKey, payment_intent, amount: amount ?? left, metadata, status: "succeeded" };
        given.push(refund);
        return refund;
      },
      list: async ({ payment_intent }) => ({ data: given.filter((r) => r.payment_intent === payment_intent) }),
    },
  };
};

const runAsAdmin = async (uri, command, name = "admin") => {
  const client = await MongoClient.connect(uri);
  await client
    .db(name)
    .command(command)
    .finally(() => client.close());
};

/** A real server with its own empty database in memory. Nothing here can reach the real one. */
/** The departure fields of a trip from Berlin that leaves this many hours from now. */
export const leavingIn = (hours) => {
  const moment = new Date(Date.now() + hours * 3600000);
  const [day, time] = moment.toLocaleString("sv-SE", { timeZone: "Europe/Berlin" }).split(" ");
  return { departureDate: new Date(day), departureTime: time.slice(0, 5) };
};

export const startServer = async () => {
  process.env.JWT_SECRET = "only-for-tests-only-for-tests-only-for-tests";
  process.env.PASSPORT_KEY = "only-for-test-passports-only-for-test-passports";
  process.env.STRIPE_WEBHOOK_SECRET = "whsec_only_for_tests";
  const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await connectDB({ uri: mongo.getUri(), name: "test" });

  const good = await generateKeyPair("RS256");
  const other = await generateKeyPair("RS256");
  const keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(good.publicKey)), kid: "good", alg: "RS256" }] });
  const stripe = fakeStripe();
  const app = createApp({ verifyIdToken: createTokenVerifier({ projectId: PROJECT, keys }), stripe });
  const server = await new Promise((resolve) => {
    const running = app.listen(0, "127.0.0.1", () => resolve(running));
  });
  const address = `http://127.0.0.1:${server.address().port}/api`;

  const call = async (method, path, { as, token, body, headers } = {}) => {
    const auth = token ?? (as && (await createSession(as)));
    const response = await fetch(address + path, {
      method,
      headers: { "content-type": "application/json", ...(auth && { authorization: `Bearer ${auth}` }), ...headers },
      body: typeof body === "string" ? body : body && JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };

  const idToken = (claims = {}, { forged = false, issuer = ISSUER, audience = PROJECT, expires = "1h" } = {}) =>
    new SignJWT({ email: "rafi@example.com", email_verified: true, name: "Rafi", ...claims })
      .setProtectedHeader({ alg: "RS256", kid: "good" })
      .setSubject(claims.sub ?? "firebase-rafi")
      .setIssuer(issuer)
      .setAudience(audience)
      .setIssuedAt()
      .setExpirationTime(expires)
      .sign((forged ? other : good).privateKey);

  let people = 0;
  const addUser = async (fields = {}) => {
    people += 1;
    const user = {
      name: `Person ${people}`,
      email: `p${people}@example.com`,
      photoURL: "",
      role: "user",
      isFraud: false,
      createdAt: new Date(),
      ...fields,
    };
    await getCollections().users.insertOne(user);
    return user;
  };
  const addTicket = async (vendor, fields = {}) => {
    const ticket = {
      title: "Night coach",
      fromLocation: "Berlin",
      toLocation: "Hamburg",
      fromCountry: "Germany",
      toCountry: "Germany",
      fromZone: "Europe/Berlin",
      toZone: "Europe/Berlin",
      needsPassport: false,
      transportType: "train",
      classes: [{ key: "train2", price: 12.5, units: 1 }],
      price: 12.5,
      departureDate: new Date("2030-01-01"),
      departureTime: "09:30",
      perks: [],
      imageUrl: "",
      vendorName: vendor.name,
      vendorEmail: vendor.email,
      verificationStatus: "approved",
      isAdvertised: false,
      createdAt: new Date(),
      ...fields,
    };
    await getCollections().tickets.insertOne(ticket);
    return ticket;
  };
  const addBooking = async (user, ticket, fields = {}) => {
    const booking = {
      userId: user._id,
      ticketId: ticket._id,
      quantity: 2,
      totalPrice: ticket.price * 2,
      selectedSeats: [],
      passengers: [],
      phone: "+49 151 23456789",
      status: "held",
      holdUntil: new Date(Date.now() + 15 * 60000),
      createdAt: new Date(),
      ...fields,
    };
    await getCollections().bookings.insertOne(booking);
    return booking;
  };

  return {
    call,
    stripe,
    idToken,
    addUser,
    addTicket,
    addBooking,
    ObjectId,
    db: getCollections(),
    /** Real databases look for expired documents once a minute. */
    speedUpDeleting: () => runAsAdmin(mongo.getUri(), { setParameter: 1, ttlMonitorSleepSecs: 1 }),
    /** Makes one collection turn down every write, like a full database, or take them again. */
    refuseSaving: (collection, refuse) =>
      runAsAdmin(mongo.getUri(), { collMod: collection, validator: refuse ? { $expr: false } : {} }, "test"),
    /** Takes the database away while the server keeps running. */
    stopDatabase: () => mongo.stop(),
    stop: async () => {
      await new Promise((resolve) => server.close(resolve));
      await closeDB();
      await mongo.stop();
    },
  };
};
