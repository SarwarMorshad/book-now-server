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
  booking = await s.addBooking(user, ticket, { selectedSeats: ["A1", "A2"] });
});

const start = (as = user, bookingId = booking._id) =>
  s.call("POST", "/payments/create-payment-intent", { as, body: { bookingId } });
const confirm = (paymentIntentId, as = user, bookingId = booking._id) =>
  s.call("POST", "/payments/confirm-payment", { as, body: { bookingId, paymentIntentId } });
const idOf = (reply) => reply.body.clientSecret.replace("_secret", "");

/** How the booking and the records look now. */
const state = async () => [
  (await s.db.bookings.findOne({ _id: booking._id })).status,
  await s.db.transactions.countDocuments({ bookingId: booking._id }),
];

describe("paying", () => {
  it("works once Stripe has the money", async () => {
    const id = idOf(await start());
    assert.equal(s.stripe.intents.get(id).amount, 2500);
    assert.equal((await confirm(id)).status, 400);
    assert.deepEqual(await state(), ["held", 0]);
    s.stripe.charge(id);
    assert.equal((await confirm(id)).status, 200);
    assert.deepEqual(await state(), ["paid", 1]);
    const { body } = await s.call("GET", "/payments/transactions", { as: user });
    assert.equal(body.transactions[0].ticketTitle, ticket.title);
    assert.equal((await s.call("GET", "/payments/transactions", { as: stranger })).body.transactions.length, 0);
  });

  it("rejects made-up payments", async () => {
    const other = await s.addBooking(user, ticket);
    const meta = { currency: "eur", status: "succeeded", metadata: { bookingId: booking._id.toString() } };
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
    assert.deepEqual(await state(), ["held", 0]);
  });

  it("is only for your own booking, while its seats are held", async () => {
    assert.equal((await start(stranger)).status, 404);
    const id = idOf(await start());
    s.stripe.charge(id);
    assert.equal((await confirm(id, stranger)).status, 404);
    const late = await s.addBooking(user, ticket, { holdUntil: new Date(Date.now() - 1000) });
    assert.equal((await start(user, late._id)).status, 409);
    const gone = await s.addBooking(user, ticket, { status: "cancelled" });
    assert.equal((await start(user, gone._id)).status, 409);
  });

  it("counts a late payment while the seats are still free", async () => {
    const id = idOf(await start());
    await s.db.bookings.updateOne({ _id: booking._id }, { $set: { holdUntil: new Date(Date.now() - 3600000) } });
    s.stripe.charge(id);
    assert.equal((await confirm(id)).status, 200);
    assert.deepEqual(await state(), ["paid", 1]);
  });

  it("gives the money back when someone else took the seats meanwhile", async () => {
    const id = idOf(await start());
    await s.db.bookings.updateOne({ _id: booking._id }, { $set: { holdUntil: new Date(Date.now() - 3600000) } });
    await s.addBooking(stranger, ticket, { selectedSeats: ["A2"], status: "paid" });
    s.stripe.charge(id);
    const reply = await confirm(id);
    assert.equal(reply.status, 409);
    assert.match(reply.body.message, /gave your money back/);
    assert.deepEqual(await state(), ["refunded", 0]);
    assert.deepEqual(s.stripe.given.at(-1).payment_intent, id);
    assert.equal((await confirm(id)).status, 409);
    assert.equal(s.stripe.given.filter((r) => r.payment_intent === id).length, 1);
  });

  it("lets seats go, and stops their payment", async () => {
    const id = idOf(await start());
    const cancel = (as = user) => s.call("PATCH", `/bookings/${booking._id}/cancel`, { as });
    assert.equal((await cancel(stranger)).status, 404);
    assert.equal((await cancel()).status, 200);
    assert.equal(s.stripe.intents.get(id).status, "canceled");
    assert.deepEqual(await state(), ["cancelled", 0]);
    assert.equal((await cancel()).status, 409);
  });

  it("can't let seats go once they are paid for", async () => {
    s.stripe.charge(idOf(await start()));
    const reply = await s.call("PATCH", `/bookings/${booking._id}/cancel`, { as: user });
    assert.equal(reply.status, 409);
    assert.deepEqual(await state(), ["paid", 1]);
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
    assert.deepEqual(await state(), ["paid", 1]);
    assert.equal((await start()).status, 409);
  });

  it("finishes a payment the browser never told us about", async () => {
    s.stripe.charge(idOf(await start()));
    const again = await start();
    assert.equal(again.status, 409);
    assert.deepEqual(await state(), ["paid", 1]);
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
    assert.deepEqual(await state(), ["held", 1]);
    await s.db.transactions.deleteOne({ _id: clash._id });
    log.mock.restore();
    assert.equal((await confirm(id)).status, 200);
    assert.deepEqual(await state(), ["paid", 1]);
  });
});
