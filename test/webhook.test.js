import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it, mock } from "node:test";
import { startServer } from "./setup.js";

const SECRET = "whsec_only_for_tests";
let s, user, other, vendor, ticket, booking;
before(async () => {
  s = await startServer();
  user = await s.addUser();
  other = await s.addUser();
  vendor = await s.addUser({ role: "vendor" });
});
after(() => s.stop());
beforeEach(async () => {
  ticket = await s.addTicket(vendor);
  booking = await s.addBooking(user, ticket, { selectedSeats: ["A1", "A2"] });
  s.stripe.given.length = 0;
});

/** A message as Stripe sends it. */
const send = (
  intent,
  { type = "payment_intent.succeeded", secret = SECRET, change = (text) => text, ...times } = {},
) => {
  const payload = JSON.stringify({ id: "evt_1", object: "event", type, data: { object: intent } }, null, 2);
  const signature = s.stripe.webhooks.generateTestHeaderString({ payload, secret, ...times });
  return s.call("POST", "/payments/webhook", { body: change(payload), headers: { "stripe-signature": signature } });
};
/** Charges the card, as if the browser closed right after. */
const pay = async (id = booking._id, as = user) => {
  const { body } = await s.call("POST", "/payments/create-payment-intent", { as, body: { bookingId: id } });
  const intentId = body.clientSecret.replace("_secret", "");
  s.stripe.charge(intentId);
  return s.stripe.intents.get(intentId);
};
const statusOf = async (id = booking._id) => (await s.db.bookings.findOne({ _id: id })).status;
const records = () => s.db.transactions.countDocuments({ bookingId: booking._id });
const runOut = () =>
  s.db.bookings.updateOne({ _id: booking._id }, { $set: { holdUntil: new Date(Date.now() - 10 * 60000) } });

describe("a message from Stripe", () => {
  it("records a payment when the browser never came back", async () => {
    assert.equal((await send(await pay())).status, 200);
    assert.deepEqual([await statusOf(), await records()], ["paid", 1]);
  });

  it("counts once when it comes twice, or together with the browser", async () => {
    const intent = await pay();
    const confirm = () =>
      s.call("POST", "/payments/confirm-payment", {
        as: user,
        body: { bookingId: booking._id, paymentIntentId: intent.id },
      });
    const replies = await Promise.all([send(intent), confirm(), send(intent), confirm()]);
    assert.deepEqual(
      replies.map(({ status }) => status),
      [200, 200, 200, 200],
    );
    assert.equal((await send(intent)).status, 200);
    assert.deepEqual([await statusOf(), await records(), s.stripe.given.length], ["paid", 1, 0]);
  });

  it("still counts after the time ran out, while the seats are free", async () => {
    const intent = await pay();
    await runOut();
    assert.equal((await send(intent)).status, 200);
    assert.equal(await statusOf(), "paid");
  });

  it("gives the money back once when someone else has the seats", async () => {
    const intent = await pay();
    await runOut();
    await s.addBooking(other, ticket, { selectedSeats: ["A2"], status: "paid" });
    assert.equal((await send(intent)).status, 200);
    const { refundedAt } = await s.db.bookings.findOne({ _id: booking._id });
    assert.equal((await send(intent)).status, 200);
    // Days later Stripe has forgotten the key, and says the money went back already.
    const again = mock.method(s.stripe.refunds, "create", async () => {
      throw Object.assign(new Error("Refunded"), { code: "charge_already_refunded" });
    });
    assert.equal((await send(intent)).status, 200);
    again.mock.restore();
    assert.deepEqual([await statusOf(), await records(), s.stripe.given.length], ["refunded", 0, 1]);
    assert.deepEqual((await s.db.bookings.findOne({ _id: booking._id })).refundedAt, refundedAt);
  });

  it("is asked for again when something on our side fails", async () => {
    const log = mock.method(console, "error", () => {});
    const intent = await pay();
    await runOut();
    await s.addBooking(other, ticket, { selectedSeats: ["A2"], status: "paid" });
    const down = mock.method(s.stripe.refunds, "create", async () => {
      throw new Error("No connection");
    });
    assert.equal((await send(intent)).status, 500);
    assert.equal(await statusOf(), "held");
    down.mock.restore();
    assert.equal((await send(intent)).status, 200);
    assert.equal(await statusOf(), "refunded");
    log.mock.restore();
  });

  it("is refused when Stripe did not sign it", async () => {
    const intent = await pay();
    assert.equal((await send(intent, { secret: "whsec_someone_else" })).status, 400);
    assert.equal((await send(intent, { change: (text) => text.replace("succeeded", "succeeded ") })).status, 400);
    assert.equal((await send(intent, { timestamp: Math.floor(Date.now() / 1000) - 3600 })).status, 400);
    assert.equal((await s.call("POST", "/payments/webhook", { body: { type: "x" } })).status, 400);
    assert.equal((await s.call("POST", "/payments/webhook")).status, 400);
    assert.equal(await statusOf(), "held");
  });

  it("changes nothing when it is about something else", async () => {
    const warn = mock.method(console, "warn", () => {});
    const intent = await pay();
    assert.equal((await send(intent, { type: "payment_intent.created" })).status, 200);
    assert.equal((await send({ ...intent, amount_received: 1 })).status, 200);
    assert.equal((await send({ ...intent, status: "processing" })).status, 200);
    assert.equal((await send({ ...intent, metadata: {} })).status, 200);
    assert.equal((await send({ ...intent, metadata: { bookingId: new s.ObjectId().toString() } })).status, 200);
    assert.deepEqual([await statusOf(), await records(), s.stripe.given.length], ["held", 0, 0]);
    warn.mock.restore();
  });

  it("waits for later while the secret is not set", async () => {
    const intent = await pay();
    delete process.env.STRIPE_WEBHOOK_SECRET;
    const reply = await send(intent);
    process.env.STRIPE_WEBHOOK_SECRET = SECRET;
    assert.equal(reply.status, 503);
    assert.equal((await send(intent)).status, 200);
  });
});
