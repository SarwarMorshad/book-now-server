import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it, mock } from "node:test";
import { leavingIn, startServer } from "./setup.js";

let s, user, vendor, ticket, booking;
before(async () => {
  s = await startServer();
});
after(() => s.stop());

const pay = async (path, body) => {
  const started = await s.call("POST", path, { as: user, body });
  assert.equal(started.status, 200, started.body.message);
  const paymentIntentId = started.body.clientSecret.replace("_secret", "");
  s.stripe.charge(paymentIntentId);
  return paymentIntentId;
};
const buy = async (trip, selectedSeats, fields = {}) => {
  const made = await s.addBooking(user, trip, {
    classKey: "train2",
    item: "seat",
    quantity: selectedSeats.length,
    totalPrice: trip.price * selectedSeats.length,
    selectedSeats,
    passengers: selectedSeats.map((seat) => ({ name: `Rider ${seat}` })),
    ...fields,
  });
  const paymentIntentId = await pay("/payments/create-payment-intent", { bookingId: made._id });
  await s.call("POST", "/payments/confirm-payment", { as: user, body: { bookingId: made._id, paymentIntentId } });
  return { ...made, intentId: paymentIntentId };
};
beforeEach(async () => {
  user = await s.addUser();
  vendor = await s.addUser({ role: "vendor" });
  ticket = await s.addTicket(vendor, {
    ...leavingIn(48),
    classes: [{ key: "train2", price: 19, units: 1 }],
    price: 19,
  });
  booking = await buy(ticket, ["A1", "A2", "A3"]);
  s.stripe.given.length = 0;
});

const cancel = (seats, refund, { of = booking, as = user } = {}) =>
  s.call("PATCH", `/bookings/${of._id}/cancel-ticket`, { as, body: { refund, ...(seats && { seats }) } });
const now = (of = booking) => s.db.bookings.findOne({ _id: of._id });
const mine = async () => (await s.call("GET", "/bookings/my-bookings", { as: user })).body.bookings[0];
const taken = async () => (await s.call("GET", `/tickets/${ticket._id}/seats`)).body.taken.sort();
const given = () => s.stripe.given.map((r) => [r.payment_intent, r.amount]);
const change = (body) => s.call("POST", `/bookings/${booking._id}/change`, { as: user, body });
const check = (code) => s.call("POST", "/bookings/check", { as: vendor, body: { code } });

describe("cancelling some seats", () => {
  it("gives their part back, frees them, and leaves the others as they were", async () => {
    const reply = await cancel(["A2"], 17.1);
    assert.deepEqual([reply.status, reply.body.refund], [200, { amount: 17.1, isWaiting: false }]);
    assert.match(reply.body.message, /€17.10/);
    const saved = await now();
    assert.deepEqual(
      [saved.status, saved.selectedSeats, saved.passengers, saved.quantity, saved.totalPrice, saved.keptFees],
      ["paid", ["A1", "A3"], [{ name: "Rider A1" }, { name: "Rider A3" }], 2, 38, 1.9],
    );
    assert.equal(saved.feesPaid, undefined);
    assert.deepEqual([saved.changes[0].cancelled, saved.changes[0].back.status], [["A2"], "sent"]);
    assert.deepEqual([given(), await taken()], [[[booking.intentId, 1710]], ["A1", "A3"]]);
    const { transactions } = (await s.call("GET", "/payments/transactions", { as: user })).body;
    assert.deepEqual(
      transactions.map((t) => [t.amount, t.refund?.amount, Boolean(t.isCancelled)]),
      [
        [0, 17.1, true],
        [57, undefined, false],
      ],
    );
  });

  it("makes a new ticket code, and the old one stops working", async () => {
    const old = (await mine()).ticketCode;
    await cancel(["A1", "A2"], 34.2);
    assert.equal((await check(old)).status, 409);
    const { status, body } = await check((await mine()).ticketCode);
    assert.deepEqual([status, body.booking.passengers.map(({ name }) => name)], [200, ["Rider A3"]]);
  });

  it("gives half, or nothing, closer to the trip", async () => {
    for (const [hours, amount] of [
      [10, 9.5],
      [2, 0],
    ]) {
      const trip = await s.addTicket(vendor, { ...leavingIn(hours), price: 19 });
      const of = await buy(trip, ["B1", "B2"]);
      s.stripe.given.length = 0;
      const { body } = await cancel(["B1"], amount, { of });
      assert.equal(body.refund.amount, amount);
      const saved = await now(of);
      assert.deepEqual([saved.keptFees, saved.totalPrice], [19 - amount, 19]);
      assert.deepEqual(given(), amount ? [[of.intentId, 950]] : []);
    }
  });

  it("can be done again, and then for the whole ticket, and never gives more than was paid", async () => {
    await cancel(["A1"], 17.1);
    await cancel(["A3"], 17.1);
    assert.equal((await mine()).refundNow.amount, 17.1);
    assert.equal((await cancel(["A2"], 17.1)).status, 200);
    const saved = await now();
    assert.deepEqual([saved.status, saved.refund.amount, saved.keptFees], ["ticketCancelled", 17.1, 3.8]);
    assert.deepEqual(
      given().map(([, amount]) => amount),
      [1710, 1710, 1710],
    );
    assert.deepEqual(await taken(), []);
  });

  it("is the whole ticket when it names every seat", async () => {
    assert.equal((await cancel(["A3", "A1", "A2"], 51.3)).status, 200);
    const saved = await now();
    assert.deepEqual([saved.status, saved.refund.amount, saved.changes], ["ticketCancelled", 51.3, undefined]);
  });

  it("is refused for other seats, for less than was shown, for others, and once it was used", async () => {
    const as = await s.addUser();
    assert.equal((await cancel(["A9"], 0)).status, 409);
    assert.equal((await cancel(["A1", "A9"], 0)).status, 409);
    assert.equal((await cancel(["A1"], 17.11)).status, 409);
    assert.equal((await cancel(["A1", "A1"], 0)).status, 400);
    assert.equal((await cancel([], 0)).status, 400);
    assert.equal((await cancel(["A1"], 0, { as })).status, 404);
    await s.db.bookings.updateOne({ _id: booking._id }, { $set: { boardedAt: new Date() } });
    assert.equal((await cancel(["A1"], 0)).status, 409);
    assert.deepEqual([(await now()).selectedSeats, given()], [["A1", "A2", "A3"], []]);
  });

  it("never cancels the one who stays, when an old page asks for the same seat again", async () => {
    const two = await buy(ticket, ["B1", "B2"]);
    s.stripe.given.length = 0;
    const replies = await Promise.all([cancel(["B2"], 17.1, { of: two }), cancel(["B2"], 17.1, { of: two })]);
    assert.deepEqual(replies.map(({ status }) => status).sort(), [200, 409]);
    assert.equal((await cancel(["B2"], 17.1, { of: two })).status, 409);
    const saved = await now(two);
    assert.deepEqual([saved.status, saved.selectedSeats, given()], ["paid", ["B1"], [[two.intentId, 1710]]]);
  });

  it("does not let two tabs cancel everyone by halves for more than the rules allow", async () => {
    const two = await buy(ticket, ["B1", "B2"]);
    s.stripe.given.length = 0;
    await Promise.all([cancel(["B1"], 17.1, { of: two }), cancel(["B2"], 17.1, { of: two })]);
    const sum = given().reduce((total, [, amount]) => total + amount, 0);
    const saved = await now(two);
    assert.equal(sum, saved.status === "paid" ? 1710 : 3420);
    assert.equal(saved.selectedSeats.length, 1);
  });
});

describe("cancelling some seats and changes", () => {
  it("drops a change that waits for payment, but keeps one that was paid", async () => {
    assert.equal((await change({ fee: 3, selectedSeats: ["A4", "A2", "A3"] })).status, 201);
    assert.equal((await cancel(["A1"], 99)).status, 409);
    assert.ok((await now()).change);
    assert.equal((await cancel(["A1"], 17.1)).status, 200);
    assert.deepEqual([(await now()).change, await taken()], [undefined, ["A2", "A3"]]);

    assert.equal((await change({ fee: 3, selectedSeats: ["A4", "A3"] })).status, 201);
    await pay(`/bookings/${booking._id}/change/pay`);
    assert.equal((await cancel(["A2"], 17.1)).status, 409);
    const saved = await now();
    assert.deepEqual([saved.selectedSeats, saved.status], [["A4", "A3"], "paid"]);
  });

  it("changes afterwards count for those who are left", async () => {
    const dearer = await s.addTicket(vendor, {
      ...leavingIn(72),
      classes: [{ key: "train2", price: 25, units: 1 }],
      price: 25,
    });
    await cancel(["A2"], 17.1);
    assert.equal((await change({ fee: 3, difference: 12, ticketId: dearer._id })).status, 201);
    const id = await pay(`/bookings/${booking._id}/change/pay`);
    const done = { as: user, body: { paymentIntentId: id } };
    assert.equal((await s.call("POST", `/bookings/${booking._id}/change/confirm`, done)).status, 200);
    s.stripe.given.length = 0;
    // All that is left of what they paid: 57 less 17.10, and 15 for the change with its fee.
    assert.equal((await s.call("PATCH", `/tickets/${dearer._id}/cancel`, { as: vendor })).body.sent, 1);
    assert.deepEqual(given(), [
      [booking.intentId, 3990],
      [id, 1310],
    ]);
    const { refund, keptFees } = await now();
    assert.deepEqual([refund.amount, refund.fees, keptFees], [50, 3, 1.9]);
  });
});

describe("money and passports of cancelled seats", () => {
  it("waits when Stripe is away, and an admin can send it once", async () => {
    const log = mock.method(console, "error", () => {});
    const down = mock.method(s.stripe.refunds, "create", async () => {
      throw new Error("No connection");
    });
    const { body } = await cancel(["A1"], 17.1);
    down.mock.restore();
    log.mock.restore();
    assert.deepEqual(body.refund, { amount: 17.1, isWaiting: true });
    const as = await s.addUser({ role: "admin" });
    await s.call("POST", "/admin/refunds/send", { as });
    await s.call("POST", "/admin/refunds/send", { as });
    assert.deepEqual([given(), (await now()).changes[0].back.status], [[[booking.intentId, 1710]], "sent"]);
  });

  it("forgets the passport of the one who was cancelled, and no other", async () => {
    const flight = await s.addTicket(vendor, {
      ...leavingIn(48),
      transportType: "plane",
      needsPassport: true,
      classes: [{ key: "economy", price: 400, units: 5 }],
      price: 400,
    });
    const passengers = ["AB1234567", "CD7654321"].map((passport, i) => ({ name: `Rider ${i + 1}`, passport }));
    const body = { ticketId: flight._id, classKey: "economy", selectedSeats: ["5A", "5B"], passengers };
    const made = await s.call("POST", "/bookings", { as: user, body: { ...body, phone: "+49 151 23456789" } });
    const of = { _id: new s.ObjectId(made.body.booking._id) };
    const paymentIntentId = await pay("/payments/create-payment-intent", { bookingId: of._id });
    await s.call("POST", "/payments/confirm-payment", { as: user, body: { bookingId: of._id, paymentIntentId } });
    assert.equal((await cancel(["5A"], 360, { of })).status, 200);
    const seen = (await check(`BN-${of._id.toString().slice(-8)}`)).body.booking.passengers;
    assert.deepEqual(seen, [{ name: "Rider 2", passport: "CD7654321" }]);
  });
});
