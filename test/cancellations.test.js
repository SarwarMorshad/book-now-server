import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it, mock } from "node:test";
import { refundNow } from "../services/refundRules.js";
import { startServer } from "./setup.js";

const HOUR = 3600000;
let s, user, other, vendor, admin, ticket;
before(async () => {
  s = await startServer();
  admin = await s.addUser({ role: "admin" });
  other = await s.addUser();
});
after(() => s.stop());
beforeEach(async () => {
  // New people each time, so nobody reaches the limit on requests.
  user = await s.addUser();
  vendor = await s.addUser({ role: "vendor" });
  ticket = await s.addTicket(vendor, leavingIn(48));
  s.stripe.given.length = 0;
});

/** The departure fields of a trip that leaves this many hours from now, in Bangladesh time. */
const leavingIn = (hours) => {
  const [day, time] = new Date(Date.now() + (hours + 6) * HOUR).toISOString().split("T");
  return { departureDate: new Date(day), departureTime: time.slice(0, 5) };
};
const buy = async (as = user, seats = ["A1", "A2"], trip = ticket) => {
  const booking = await s.addBooking(as, trip, { selectedSeats: seats });
  const { body } = await s.call("POST", "/payments/create-payment-intent", { as, body: { bookingId: booking._id } });
  const intentId = body.clientSecret.replace("_secret", "");
  s.stripe.charge(intentId);
  assert.equal((await confirm(as, booking._id, intentId)).status, 200);
  return { ...booking, intentId };
};
const confirm = (as, bookingId, paymentIntentId) =>
  s.call("POST", "/payments/confirm-payment", { as, body: { bookingId, paymentIntentId } });
const cancel = (booking, refund, as = user) =>
  s.call("PATCH", `/bookings/${booking._id}/cancel-ticket`, { as, body: { refund } });
const cancelTrip = (as = vendor, trip = ticket) => s.call("PATCH", `/tickets/${trip._id}/cancel`, { as });
const now = ({ _id }) => s.db.bookings.findOne({ _id });
const takenSeats = async () => (await s.call("GET", `/tickets/${ticket._id}/seats`)).body.taken;
const amounts = () => s.stripe.given.map(({ amount }) => amount);
/** Runs `work` while Stripe refuses to make refunds. */
const whileStripeIsDown = async (work) => {
  const log = mock.method(console, "error", () => {});
  const down = mock.method(s.stripe.refunds, "create", async () => {
    throw new Error("No connection");
  });
  try {
    return await work();
  } finally {
    down.mock.restore();
    log.mock.restore();
  }
};

describe("the refund rules", () => {
  it("give 90%, 50% or nothing, by the time that is left", () => {
    const trip = { departureDate: "2030-01-10", departureTime: "12:00" };
    const leaves = Date.parse("2030-01-10T06:00:00Z");
    const at = (hours, extra = 0) => refundNow(trip, { totalPrice: 25 }, new Date(leaves - hours * HOUR + extra));
    assert.deepEqual(at(24, -1), { percent: 90, amount: 22.5 });
    assert.deepEqual(at(24), { percent: 50, amount: 12.5 });
    assert.deepEqual(at(6), { percent: 50, amount: 12.5 });
    assert.deepEqual(at(6, 1), { percent: 0, amount: 0 });
    assert.equal(at(0), null);
  });

  it("round to whole cents", () => {
    const trip = { departureDate: "2030-01-10", departureTime: "12:00" };
    const early = new Date("2030-01-01");
    assert.equal(refundNow(trip, { totalPrice: 12.35 }, early).amount, 11.12);
    assert.equal(refundNow(trip, { totalPrice: 0.1 + 0.2 }, early).amount, 0.27);
  });
});

describe("cancelling a paid ticket", () => {
  it("gives the money back, frees the seats and shows it everywhere", async () => {
    const booking = await buy();
    const before = (await s.call("GET", "/bookings/my-bookings", { as: user })).body.bookings[0];
    assert.deepEqual(before.refundNow, { percent: 90, amount: 22.5 });
    assert.deepEqual(await takenSeats(), ["A1", "A2"]);

    const reply = await cancel(booking, 22.5);
    assert.deepEqual([reply.status, reply.body.message], [200, "Ticket cancelled. $22.50 is on its way to your card."]);
    assert.deepEqual(amounts(), [2250]);
    assert.equal(s.stripe.given[0].payment_intent, booking.intentId);
    const saved = await now(booking);
    assert.deepEqual([saved.status, saved.cancelledBy, saved.refund.status], ["ticketCancelled", "traveller", "sent"]);
    assert.deepEqual(await takenSeats(), []);

    const { transactions } = (await s.call("GET", "/payments/transactions", { as: user })).body;
    assert.deepEqual([transactions[0].amount, transactions[0].refund.amount], [25, 22.5]);
    assert.equal((await s.call("GET", "/bookings/vendor", { as: vendor })).body.bookings.length, 0);
  });

  it("gives nothing back shortly before the trip, but still frees the seats", async () => {
    ticket = await s.addTicket(vendor, leavingIn(3));
    const booking = await buy();
    assert.equal((await cancel(booking, 0)).body.message, "Ticket cancelled");
    assert.deepEqual(amounts(), []);
    assert.equal((await now(booking)).refund.status, "none");
    assert.deepEqual(await takenSeats(), []);
  });

  it("never gives less than the traveller was shown", async () => {
    ticket = await s.addTicket(vendor, leavingIn(20));
    const booking = await buy();
    const reply = await cancel(booking, 22.5);
    assert.equal(reply.status, 409);
    assert.match(reply.body.message, /\$12\.50/);
    assert.equal((await now(booking)).status, "paid");
    assert.equal((await cancel(booking, undefined)).status, 400);
    assert.equal((await cancel(booking, 12.5)).status, 200);
  });

  it("is only for your own paid ticket, before the trip leaves", async () => {
    const booking = await buy();
    assert.equal((await cancel(booking, 0, other)).status, 404);
    assert.equal((await cancel(booking, 0, vendor)).status, 404);
    const held = await s.addBooking(user, ticket, { selectedSeats: ["B1"] });
    assert.equal((await cancel(held, 0)).status, 409);
    await s.db.tickets.updateOne({ _id: ticket._id }, { $set: leavingIn(-1) });
    assert.equal((await cancel(booking, 0)).status, 409);
    assert.deepEqual(amounts(), []);
  });

  it("pays back once, however often it is pressed", async () => {
    const booking = await buy();
    const replies = await Promise.all([cancel(booking, 22.5), cancel(booking, 22.5), cancel(booking, 22.5)]);
    assert.deepEqual(replies.map(({ status }) => status).sort(), [200, 409, 409]);
    assert.deepEqual(amounts(), [2250]);
  });

  it("is not undone when Stripe or the browser reports the old payment again", async () => {
    const booking = await buy();
    await cancel(booking, 22.5);
    assert.equal((await confirm(user, booking._id, booking.intentId)).status, 200);
    const payload = JSON.stringify({
      id: "evt_1",
      object: "event",
      type: "payment_intent.succeeded",
      data: { object: s.stripe.intents.get(booking.intentId) },
    });
    const signature = s.stripe.webhooks.generateTestHeaderString({ payload, secret: "whsec_only_for_tests" });
    const headers = { "stripe-signature": signature };
    assert.equal((await s.call("POST", "/payments/webhook", { body: payload, headers })).status, 200);
    assert.equal((await now(booking)).status, "ticketCancelled");
    assert.deepEqual(amounts(), [2250]);
  });
});

describe("a refund that Stripe does not take", () => {
  it("waits, and an admin can send it again", async () => {
    const booking = await buy();
    const reply = await whileStripeIsDown(() => cancel(booking, 22.5));
    assert.equal(reply.status, 200);
    assert.match(reply.body.message, /could not send your \$22\.50 yet/);
    assert.deepEqual([(await now(booking)).status, (await now(booking)).refund.status], ["ticketCancelled", "waiting"]);

    const send = (as) => s.call("POST", "/admin/refunds/send", { as });
    assert.equal((await send(user)).status, 403);
    const done = await send(admin);
    assert.deepEqual([done.body.sent, done.body.waiting], [1, 0]);
    assert.equal((await now(booking)).refund.status, "sent");
    assert.equal((await send(admin)).body.sent, 0);
    assert.deepEqual(amounts(), [2250]);
  });

  it("is not paid twice when only our own note of it was lost", async () => {
    const booking = await buy();
    await cancel(booking, 22.5);
    // Days later: Stripe has forgotten the key, and we never saved that the money was sent.
    s.stripe.given[0].key = "forgotten";
    await s.db.bookings.updateOne({ _id: booking._id }, { $set: { "refund.status": "waiting" } });
    assert.equal((await s.call("POST", "/admin/refunds/send", { as: admin })).body.sent, 1);
    assert.deepEqual(amounts(), [2250]);
  });

  it("is sent again after a refund that failed at the bank", async () => {
    const booking = await buy();
    await cancel(booking, 22.5);
    s.stripe.given[0].status = "failed";
    await s.db.bookings.updateOne({ _id: booking._id }, { $set: { "refund.status": "waiting" } });
    await s.call("POST", "/admin/refunds/send", { as: admin });
    assert.deepEqual(
      s.stripe.given.map(({ status }) => status),
      ["failed", "succeeded"],
    );
  });
});

describe("a vendor cancelling a trip", () => {
  it("gives everyone all of their money back, even just before it leaves", async () => {
    ticket = await s.addTicket(vendor, leavingIn(1));
    const bookings = [await buy(user, ["A1", "A2"]), await buy(other, ["B1", "B2"])];
    const reply = await cancelTrip();
    assert.deepEqual([reply.status, reply.body.sent, reply.body.waiting], [200, 2, 0]);
    assert.deepEqual(amounts(), [2500, 2500]);
    for (const booking of bookings) {
      const { status, cancelledBy, refund } = await now(booking);
      assert.deepEqual([status, cancelledBy, refund.percent, refund.amount], ["ticketCancelled", "vendor", 100, 25]);
    }
    assert.equal((await s.call("GET", `/tickets/${ticket._id}`)).status, 404);
  });

  it("stops people who are still paying", async () => {
    const held = await s.addBooking(user, ticket, { selectedSeats: ["A1", "A2"] });
    const start = () => s.call("POST", "/payments/create-payment-intent", { as: user, body: { bookingId: held._id } });
    const intentId = (await start()).body.clientSecret.replace("_secret", "");
    await cancelTrip();
    assert.equal(s.stripe.intents.get(intentId).status, "canceled");
    assert.equal((await now(held)).status, "cancelled");
    assert.equal((await start()).status, 409);
  });

  it("gives back a payment that went through at the same moment", async () => {
    const held = await s.addBooking(user, ticket, { selectedSeats: ["A1", "A2"] });
    const { body } = await s.call("POST", "/payments/create-payment-intent", {
      as: user,
      body: { bookingId: held._id },
    });
    const intentId = body.clientSecret.replace("_secret", "");
    s.stripe.charge(intentId);
    await cancelTrip();
    const reply = await confirm(user, held._id, intentId);
    assert.equal(reply.status, 409);
    assert.match(reply.body.message, /This trip was cancelled/);
    assert.equal((await now(held)).status, "refunded");
    assert.deepEqual(amounts(), [2500]);
  });

  it("never leaves a payment behind when both happen together", async () => {
    const held = await s.addBooking(user, ticket, { selectedSeats: ["A1", "A2"] });
    const { body } = await s.call("POST", "/payments/create-payment-intent", {
      as: user,
      body: { bookingId: held._id },
    });
    const intentId = body.clientSecret.replace("_secret", "");
    s.stripe.charge(intentId);
    await Promise.all([confirm(user, held._id, intentId), cancelTrip()]);
    assert.ok(["ticketCancelled", "refunded"].includes((await now(held)).status));
    assert.deepEqual(amounts(), [2500]);
  });

  it("can be pressed again to send refunds that are waiting", async () => {
    await buy();
    const first = await whileStripeIsDown(() => cancelTrip());
    assert.deepEqual([first.status, first.body.waiting], [200, 1]);
    assert.deepEqual([(await cancelTrip()).body.sent, (await cancelTrip()).body.sent], [1, 0]);
    assert.deepEqual(amounts(), [2500]);
  });

  it("leaves tickets alone that were cancelled before", async () => {
    const booking = await buy();
    await cancel(booking, 22.5);
    await cancelTrip();
    assert.equal((await now(booking)).cancelledBy, "traveller");
    assert.deepEqual(amounts(), [2250]);
  });

  it("is only for the vendor who sells it, before it leaves", async () => {
    const rival = await s.addUser({ role: "vendor" });
    assert.equal((await cancelTrip(rival)).status, 404);
    assert.equal((await cancelTrip(user)).status, 403);
    const gone = await s.addTicket(vendor, leavingIn(-1));
    assert.equal((await cancelTrip(vendor, gone)).status, 409);
  });

  it("is for good", async () => {
    await buy();
    await cancelTrip();
    const change = (method, path, as, body) => s.call(method, path, { as, body });
    assert.equal((await change("PATCH", `/tickets/${ticket._id}`, vendor, { title: "Again" })).status, 409);
    assert.equal((await change("DELETE", `/tickets/${ticket._id}`, vendor)).status, 409);
    assert.equal((await change("PATCH", `/admin/tickets/${ticket._id}/approve`, admin)).status, 404);
    assert.equal((await change("PATCH", `/admin/tickets/${ticket._id}/reject`, admin)).status, 404);
    assert.equal((await s.db.tickets.findOne({ _id: ticket._id })).verificationStatus, "cancelled");
  });
});

describe("an admin cancelling a trip", () => {
  const cancelAny = (as, trip = ticket) => s.call("PATCH", `/admin/tickets/${trip._id}/cancel`, { as });

  it("gives everyone their money back when the vendor is blocked", async () => {
    const booking = await buy();
    await s.call("PATCH", `/admin/users/${vendor._id}/fraud`, { as: admin });
    vendor = await s.db.users.findOne({ _id: vendor._id });
    assert.equal((await cancelTrip()).status, 403);
    assert.equal((await cancelAny(admin)).body.sent, 1);
    const { status, cancelledBy, refund } = await now(booking);
    assert.deepEqual([status, cancelledBy, refund.amount], ["ticketCancelled", "admin", 25]);
    assert.deepEqual(amounts(), [2500]);
  });

  it("is only for admins, before the trip leaves", async () => {
    for (const as of [user, vendor]) assert.equal((await cancelAny(as)).status, 403);
    const gone = await s.addTicket(vendor, leavingIn(-1));
    assert.equal((await cancelAny(admin, gone)).status, 409);
    assert.equal((await cancelAny(admin, { _id: "0".repeat(24) })).status, 404);
  });
});

describe("what a vendor sees of cancelled bookings", () => {
  const seen = async () => (await s.call("GET", "/bookings/vendor", { as: vendor })).body;
  const details = { phone: "01711 222333", passengers: [{ name: "Nusrat", passport: "AB1234567" }] };

  it("is who to call after a cancelled trip, without passport numbers", async () => {
    const booking = await buy(user, ["A1"]);
    await s.db.bookings.updateOne({ _id: booking._id }, { $set: details });
    await cancelTrip();
    const { bookings, cancelled } = await seen();
    assert.equal(bookings.length, 0);
    assert.equal(cancelled[0].phone, details.phone);
    assert.deepEqual(cancelled[0].passengers, [{ name: "Nusrat" }]);
  });

  it("is only the money when the traveller cancelled", async () => {
    const booking = await buy(user, ["A1", "A2"]);
    await s.db.bookings.updateOne({ _id: booking._id }, { $set: details });
    await cancel(booking, 22.5);
    const [kept] = (await seen()).cancelled;
    assert.deepEqual([kept.totalPrice, kept.refund.amount], [25, 22.5]);
    assert.deepEqual([kept.phone, kept.passengers, kept.user], [undefined, undefined, undefined]);
  });
});
