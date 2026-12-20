import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it, mock } from "node:test";
import { startServer } from "./setup.js";

let s, user, stranger, vendor, ticket, booking;
before(async () => {
  s = await startServer();
  user = await s.addUser();
  stranger = await s.addUser();
  vendor = await s.addUser({ role: "vendor" });
});
after(() => s.stop());
beforeEach(async () => {
  ticket = await s.addTicket(vendor);
  booking = await s.addBooking(user, ticket, { status: "accepted" });
});

const start = (as = user, bookingId = booking._id) =>
  s.call("POST", "/payments/create-payment-intent", { as, body: { bookingId } });
const confirm = (paymentIntentId, as = user, bookingId = booking._id) =>
  s.call("POST", "/payments/confirm-payment", { as, body: { bookingId, paymentIntentId } });
const idOf = (reply) => reply.body.clientSecret.replace("_secret", "");

/** How the booking, the seats and the records look now. */
const state = async () => [
  (await s.db.bookings.findOne({ _id: booking._id })).status,
  (await s.db.tickets.findOne({ _id: ticket._id })).quantity,
  await s.db.transactions.countDocuments({ bookingId: booking._id }),
];

describe("paying", () => {
  it("works once Stripe has the money", async () => {
    const id = idOf(await start());
    assert.equal(s.stripe.intents.get(id).amount, 2500);
    assert.equal((await confirm(id)).status, 400);
    assert.deepEqual(await state(), ["accepted", 20, 0]);
    s.stripe.charge(id);
    assert.equal((await confirm(id)).status, 200);
    assert.deepEqual(await state(), ["paid", 18, 1]);
    const { body } = await s.call("GET", "/payments/transactions", { as: user });
    assert.equal(body.transactions[0].ticketTitle, ticket.title);
    assert.equal((await s.call("GET", "/payments/transactions", { as: stranger })).body.transactions.length, 0);
  });

  it("rejects made-up payments", async () => {
    const other = await s.addBooking(user, ticket, { status: "accepted" });
    const meta = { currency: "usd", status: "succeeded", metadata: { bookingId: booking._id.toString() } };
    const fakes = {
      unknown: "pi_unknown",
      "for another booking": s.stripe.add({
        ...meta,
        amount_received: 2500,
        metadata: { bookingId: other._id.toString() },
      }).id,
      "too small": s.stripe.add({ ...meta, amount_received: 100 }).id,
      "other currency": s.stripe.add({ ...meta, amount_received: 2500, currency: "bdt" }).id,
      "not finished": s.stripe.add({ ...meta, amount_received: 2500, status: "processing" }).id,
      "not an id": { $ne: null },
    };
    for (const [name, id] of Object.entries(fakes)) assert.equal((await confirm(id)).status, 400, name);
    assert.deepEqual(await state(), ["accepted", 20, 0]);
  });

  it("is only for your own, accepted booking", async () => {
    assert.equal((await start(stranger)).status, 404);
    const id = idOf(await start());
    s.stripe.charge(id);
    assert.equal((await confirm(id, stranger)).status, 404);
    const waiting = await s.addBooking(user, ticket);
    assert.equal((await start(user, waiting._id)).status, 409);
  });

  it("uses one Stripe payment however often you start", async () => {
    const replies = await Promise.all([start(), start(), start()]);
    const later = await start();
    assert.equal(new Set([...replies, later].map(idOf)).size, 1);
  });

  it("counts once when confirmed many times together", async () => {
    const id = idOf(await start());
    s.stripe.charge(id);
    const replies = await Promise.all([confirm(id), confirm(id), confirm(id), confirm(id)]);
    assert.deepEqual(
      replies.map((r) => r.status),
      [200, 200, 200, 200],
    );
    assert.equal((await confirm(id)).status, 200);
    assert.deepEqual(await state(), ["paid", 18, 1]);
    assert.equal((await start()).status, 409);
  });

  it("finishes a payment the browser never told us about", async () => {
    s.stripe.charge(idOf(await start()));
    const again = await start();
    assert.equal(again.status, 409);
    assert.deepEqual(await state(), ["paid", 18, 1]);
  });

  it("starts over after a cancelled Stripe payment", async () => {
    const id = idOf(await start());
    s.stripe.intents.get(id).status = "canceled";
    assert.notEqual(idOf(await start()), id);
  });

  it("saves nothing when one of the steps fails", async () => {
    const id = idOf(await start());
    s.stripe.charge(id);
    const log = mock.method(console, "error", () => {});
    const clash = { bookingId: booking._id, note: "already here" };
    await s.db.transactions.insertOne(clash);
    assert.equal((await confirm(id)).status, 500);
    assert.deepEqual(await state(), ["accepted", 20, 1]);
    await s.db.transactions.deleteOne({ _id: clash._id });
    log.mock.restore();
    assert.equal((await confirm(id)).status, 200);
    assert.deepEqual(await state(), ["paid", 18, 1]);
  });
});
