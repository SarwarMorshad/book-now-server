import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it, mock } from "node:test";
import { leavingIn, startServer } from "./setup.js";

const POINTS = [
  { place: "Berlin ZOB", time: "09:00" },
  { place: "Berlin Südkreuz", time: "09:20" },
];
let s, user, other, vendor, admin, ticket, booking;
before(async () => {
  s = await startServer();
  admin = await s.addUser({ role: "admin" });
});
after(() => s.stop());

const pay = async (as, bookingId) => {
  const { body } = await s.call("POST", "/payments/create-payment-intent", { as, body: { bookingId } });
  const paymentIntentId = body.clientSecret.replace("_secret", "");
  s.stripe.charge(paymentIntentId);
  const reply = await s.call("POST", "/payments/confirm-payment", { as, body: { bookingId, paymentIntentId } });
  assert.equal(reply.status, 200);
  return paymentIntentId;
};
const buy = async (as, trip, selectedSeats, fields = {}) => {
  const made = await s.addBooking(as, trip, {
    classKey: trip.classes[0].key,
    item: "seat",
    quantity: selectedSeats.length,
    totalPrice: trip.price * selectedSeats.length,
    selectedSeats,
    passengers: selectedSeats.map((_, i) => ({ name: `Rider ${i + 1}` })),
    boardingPoint: trip.boardingPoints?.[0],
    ...fields,
  });
  return { ...made, intentId: await pay(as, made._id) };
};
beforeEach(async () => {
  // New people each time, so nobody reaches the limit on requests.
  [user, other, vendor] = [await s.addUser(), await s.addUser(), await s.addUser({ role: "vendor" })];
  ticket = await s.addTicket(vendor, { ...leavingIn(48), boardingPoints: POINTS });
  booking = await buy(user, ticket, ["A1", "A2"]);
  s.stripe.given.length = 0;
});

const path = (rest = "", of = booking) => `/bookings/${of._id}/change${rest}`;
const start = (body, { as = user, of } = {}) => s.call("POST", path("", of), { as, body: { fee: 3, ...body } });
const openPayment = async ({ as = user, of } = {}) => {
  const { status, body } = await s.call("POST", path("/pay", of), { as });
  assert.equal(status, 200, body.message);
  return body.clientSecret.replace("_secret", "");
};
const confirm = (paymentIntentId, { as = user, of } = {}) =>
  s.call("POST", path("/confirm", of), { as, body: { paymentIntentId } });
/** Starts a change and pays for it. */
const change = async (body, options) => {
  const started = await start(body, options);
  assert.equal(started.status, 201, started.body.message);
  const id = await openPayment(options);
  s.stripe.charge(id);
  assert.equal((await confirm(id, options)).status, 200);
  return id;
};
const now = (of = booking) => s.db.bookings.findOne({ _id: of._id });
const mine = async () => (await s.call("GET", "/bookings/my-bookings", { as: user })).body.bookings[0];
const taken = async () => (await s.call("GET", `/tickets/${ticket._id}/seats`)).body.taken.sort();
const timeUp = () =>
  s.db.bookings.updateOne({ _id: booking._id }, { $set: { "change.holdUntil": new Date(Date.now() - 600000) } });
const send = (intentId) => {
  const payload = JSON.stringify({
    id: "evt_1",
    object: "event",
    type: "payment_intent.succeeded",
    data: { object: s.stripe.intents.get(intentId) },
  });
  const signature = s.stripe.webhooks.generateTestHeaderString({ payload, secret: "whsec_only_for_tests" });
  return s.call("POST", "/payments/webhook", { body: payload, headers: { "stripe-signature": signature } });
};

describe("changing a booking", () => {
  it("costs a fee for each kind of change, and only counts once that is paid", async () => {
    const wanted = {
      selectedSeats: ["A5", "A6"],
      boardingPoint: "Berlin Südkreuz",
      passengers: [{ name: "Lena Vogt" }, { name: "Rider 2" }],
    };
    assert.equal((await start(wanted)).status, 409);
    const { status, body } = await start({ ...wanted, fee: 9 });
    assert.deepEqual([status, body.booking.change.fee, body.booking.changeFee], [201, 9, 3]);
    assert.deepEqual(body.booking.change.feeFor, ["seats", "boarding", "names"]);
    assert.ok(body.booking.change.secondsLeft > 890);
    assert.deepEqual(await taken(), ["A1", "A2", "A5", "A6"]);
    assert.deepEqual((await now()).selectedSeats, ["A1", "A2"]);

    const id = await openPayment();
    assert.equal(s.stripe.intents.get(id).amount, 900);
    assert.equal((await confirm(id)).status, 400);
    assert.deepEqual((await now()).selectedSeats, ["A1", "A2"]);
    s.stripe.charge(id);
    assert.equal((await confirm(id)).status, 200);

    const saved = await now();
    assert.deepEqual(
      [saved.selectedSeats, saved.boardingPoint, saved.passengers],
      [["A5", "A6"], POINTS[1], wanted.passengers],
    );
    assert.deepEqual([saved.change, saved.feesPaid, saved.totalPrice], [undefined, 9, 25]);
    assert.deepEqual([saved.changes[0].feeFor, saved.feeFor], [["seats", "boarding", "names"], undefined]);
    assert.deepEqual(saved.changes[0].before, {
      selectedSeats: ["A1", "A2"],
      boardingPoint: POINTS[0],
      passengers: [{ name: "Rider 1" }, { name: "Rider 2" }],
    });
    assert.deepEqual(await taken(), ["A5", "A6"]);
  });

  it("is shown to the vendor once paid, and among the payments", async () => {
    await start({ passengers: [{ name: "Lena Vogt" }, { name: "Rider 2" }] });
    const sold = async () => (await s.call("GET", "/bookings/vendor", { as: vendor })).body.bookings[0];
    assert.equal((await sold()).change, undefined);
    assert.equal((await sold()).passengers[0].name, "Rider 1");
    await change({ passengers: [{ name: "Lena Vogt" }, { name: "Rider 2" }] });
    assert.equal((await sold()).passengers[0].name, "Lena Vogt");
    const { transactions } = (await s.call("GET", "/payments/transactions", { as: user })).body;
    assert.deepEqual(
      transactions.map(({ amount, isChange }) => [amount, isChange]),
      [
        [3, true],
        [25, undefined],
      ],
    );
  });

  it("is refused when nothing changes or the choice is wrong", async () => {
    const cases = [
      [{}, 400],
      [{ selectedSeats: ["A1", "A2"], boardingPoint: "Berlin ZOB" }, 400],
      [{ selectedSeats: ["A5"] }, 400],
      [{ selectedSeats: ["A5", "Z99"] }, 400],
      [{ selectedSeats: ["A5", "A5"] }, 400],
      [{ boardingPoint: "Paris" }, 400],
      [{ passengers: [{ name: "Only one" }] }, 400],
      [{ passengers: [{ name: "" }, { name: "Two" }] }, 400],
      [{ boardingPoint: "Berlin Südkreuz", fee: 1 }, 409],
    ];
    for (const [body, status] of cases) assert.equal((await start(body)).status, status, JSON.stringify(body));
    assert.equal((await now()).change, undefined);
  });

  it("is only for your own paid ticket, until 24 hours before", async () => {
    const wanted = { boardingPoint: "Berlin Südkreuz" };
    for (const as of [other, vendor, admin]) assert.equal((await start(wanted, { as })).status, 404);
    const held = await s.addBooking(user, ticket, { selectedSeats: ["B1"] });
    assert.equal((await start(wanted, { of: held })).status, 409);
    await s.db.bookings.deleteOne({ _id: held._id });
    assert.equal((await mine()).changeFee, 3);
    await s.db.tickets.updateOne({ _id: ticket._id }, { $set: leavingIn(23) });
    assert.equal((await mine()).changeFee, null);
    assert.equal((await start(wanted)).status, 409);
    await s.db.tickets.updateOne({ _id: ticket._id }, { $set: leavingIn(48) });
    await s.db.bookings.updateOne({ _id: booking._id }, { $set: { boardedAt: new Date() } });
    assert.equal((await start(wanted)).status, 409);
  });

  it("can swap seats inside the booking, but not take someone else's", async () => {
    await buy(other, ticket, ["A3"]);
    assert.equal((await start({ selectedSeats: ["A2", "A3"] })).status, 409);
    await change({ selectedSeats: ["A2", "A4"] });
    assert.deepEqual(await taken(), ["A2", "A3", "A4"]);
  });

  it("gives a seat to one person when two want it at the same moment", async () => {
    const second = await buy(other, ticket, ["A3"]);
    const replies = await Promise.all([
      start({ selectedSeats: ["A1", "A9"] }),
      start({ selectedSeats: ["A9"] }, { as: other, of: second }),
    ]);
    assert.deepEqual(replies.map(({ status }) => status).sort(), [201, 409]);
  });
});

describe("the fee", () => {
  it("counts once, however often the browser and Stripe report it", async () => {
    await start({ selectedSeats: ["A5", "A6"] });
    const id = await openPayment();
    assert.equal(await openPayment(), id);
    s.stripe.charge(id);
    const replies = await Promise.all([send(id), confirm(id), send(id), confirm(id)]);
    assert.deepEqual(
      replies.map(({ status }) => status),
      [200, 200, 200, 200],
    );
    const saved = await now();
    assert.deepEqual([saved.changes.length, saved.feesPaid, s.stripe.given.length], [1, 3, 0]);
  });

  it("still counts when it is paid late and the seats are free, and goes back when they are not", async () => {
    await start({ selectedSeats: ["A5", "A6"] });
    let id = await openPayment();
    s.stripe.charge(id);
    await timeUp();
    assert.equal((await mine()).change, undefined);
    await send(id);
    assert.deepEqual((await now()).selectedSeats, ["A5", "A6"]);

    await start({ selectedSeats: ["A7", "A8"] });
    id = await openPayment();
    s.stripe.charge(id);
    await timeUp();
    await buy(other, ticket, ["A8"]);
    assert.equal((await confirm(id)).status, 409);
    assert.equal((await send(id)).status, 200);
    assert.deepEqual((await now()).selectedSeats, ["A5", "A6"]);
    assert.deepEqual(
      s.stripe.given.map((r) => [r.payment_intent, r.amount]),
      [[id, 300]],
    );
  });

  it("is not lost when someone starts again or stops after paying", async () => {
    await start({ selectedSeats: ["A5", "A6"] });
    const id = await openPayment();
    s.stripe.charge(id);
    assert.equal((await start({ selectedSeats: ["A7", "A8"] })).status, 409);
    assert.deepEqual((await now()).selectedSeats, ["A5", "A6"]);
    assert.equal((await s.call("DELETE", path(), { as: user })).status, 200);
    assert.deepEqual(s.stripe.given, []);
  });

  it("can't be paid once the change was stopped or replaced", async () => {
    await start({ selectedSeats: ["A5", "A6"] });
    const first = await openPayment();
    await start({ selectedSeats: ["A7", "A8"] });
    assert.equal(s.stripe.intents.get(first).status, "canceled");
    assert.deepEqual(await taken(), ["A1", "A2", "A7", "A8"]);
    const second = await openPayment();
    assert.equal((await s.call("DELETE", path(), { as: other })).status, 404);
    assert.equal((await s.call("DELETE", path(), { as: user })).status, 200);
    assert.equal(s.stripe.intents.get(second).status, "canceled");
    assert.equal((await s.call("POST", path("/pay"), { as: user })).status, 409);
    assert.deepEqual(await taken(), ["A1", "A2"]);
  });

  it("never counts as the price of a booking, nor for another booking", async () => {
    const cheap = await s.addTicket(vendor, {
      ...leavingIn(48),
      classes: [{ key: "train2", price: 3, units: 1 }],
      price: 3,
    });
    await start({ selectedSeats: ["A5", "A6"] });
    const id = await openPayment();
    s.stripe.charge(id);
    const held = await s.addBooking(user, cheap, { quantity: 1, totalPrice: 3, selectedSeats: ["A1"] });
    const reply = await s.call("POST", "/payments/confirm-payment", {
      as: user,
      body: { bookingId: held._id, paymentIntentId: id },
    });
    assert.equal(reply.status, 400);
    assert.equal((await confirm(id, { of: held })).status, 400);
    assert.equal((await confirm(booking.intentId)).status, 400);
    assert.equal((await now(held)).status, "held");
  });
});

describe("cancelling after a change", () => {
  it("gives back a part of the ticket, not the fee", async () => {
    await change({ selectedSeats: ["A5", "A6"] });
    const reply = await s.call("PATCH", `/bookings/${booking._id}/cancel-ticket`, { as: user, body: { refund: 22.5 } });
    assert.equal(reply.status, 200);
    assert.deepEqual(
      s.stripe.given.map((r) => [r.payment_intent, r.amount]),
      [[booking.intentId, 2250]],
    );
    const [sold] = (await s.call("GET", "/bookings/vendor", { as: vendor })).body.cancelled;
    assert.deepEqual([sold.passengers, sold.changes], [undefined, undefined]);
  });

  it("ends a change that waits, and gives a fee back that was just paid", async () => {
    await start({ selectedSeats: ["A5", "A6"] });
    const id = await openPayment();
    s.stripe.charge(id);
    await s.call("PATCH", `/bookings/${booking._id}/cancel-ticket`, { as: user, body: { refund: 0 } });
    assert.deepEqual(await taken(), []);
    assert.equal((await send(id)).status, 200);
    assert.deepEqual(
      s.stripe.given.map((r) => r.amount),
      [2250, 300],
    );
    assert.deepEqual([(await now()).status, (await now()).change], ["ticketCancelled", undefined]);
  });

  it("gives everything back, the fees too, when the trip is cancelled", async () => {
    await change({ selectedSeats: ["A5", "A6"] });
    await change({ boardingPoint: "Berlin Südkreuz" });
    await start({ selectedSeats: ["A7", "A8"] });
    const open = await openPayment();
    const log = mock.method(console, "error", () => {});
    const real = s.stripe.refunds.create;
    // Stripe takes the first refund and then breaks. Trying again must not pay anything twice.
    let calls = 0;
    const down = mock.method(s.stripe.refunds, "create", (...args) => {
      calls += 1;
      if (calls > 1) throw new Error("No connection");
      return real(...args);
    });
    assert.equal((await s.call("PATCH", `/tickets/${ticket._id}/cancel`, { as: vendor })).body.waiting, 1);
    down.mock.restore();
    log.mock.restore();
    assert.equal((await s.call("PATCH", `/tickets/${ticket._id}/cancel`, { as: vendor })).body.sent, 1);
    assert.deepEqual(
      s.stripe.given.map((r) => r.amount),
      [2500, 300, 300],
    );
    assert.equal(s.stripe.intents.get(open).status, "canceled");
    const saved = await now();
    assert.deepEqual(
      [saved.change, saved.refund.amount, saved.refund.fees, saved.refund.status],
      [undefined, 25, 6, "sent"],
    );
    const { transactions } = (await s.call("GET", "/payments/transactions", { as: user })).body;
    assert.deepEqual(
      transactions.map(({ amount, refund }) => [amount, refund.amount]),
      [
        [3, 3],
        [3, 3],
        [25, 25],
      ],
    );
  });
});

describe("passport numbers in a change", () => {
  const NUMBERS = ["AB1234567", "CD7654321"];
  let flight, made;
  beforeEach(async () => {
    flight = await s.addTicket(vendor, {
      transportType: "plane",
      needsPassport: true,
      classes: [{ key: "economy", price: 400, units: 5 }],
      price: 400,
    });
    const reply = await s.call("POST", "/bookings", {
      as: user,
      body: {
        ticketId: flight._id,
        classKey: "economy",
        selectedSeats: ["5A", "5B"],
        passengers: NUMBERS.map((passport, i) => ({ name: `Rider ${i + 1}`, passport })),
        phone: "+49 151 23456789",
      },
    });
    made = { _id: new s.ObjectId(reply.body.booking._id) };
    await pay(user, made._id);
  });
  const checked = async () => {
    const code = `BN-${made._id.toString().slice(-8)}`;
    const { body } = await s.call("POST", "/bookings/check", { as: vendor, body: { code } });
    return body.booking.passengers.map(({ passport }) => passport);
  };
  const names = [{ name: "Rider 1" }, { name: "Rider 2" }];

  it("replaces only the ones entered, and only once paid", async () => {
    const passengers = [names[0], { ...names[1], passport: "xy9998887" }];
    const { body } = await start({ passengers }, { of: made });
    assert.ok(!JSON.stringify(body).includes("XY9998887"));
    assert.ok(!JSON.stringify(await s.db.passports.find().toArray()).includes("XY9998887"));
    assert.deepEqual(await checked(), NUMBERS);
    const { deleteAt } = await s.db.passports.findOne({ _id: made._id });
    const id = await openPayment({ of: made });
    s.stripe.charge(id);
    assert.equal((await confirm(id, { of: made })).status, 200);
    assert.deepEqual(await checked(), [NUMBERS[0], "XY9998887"]);
    const saved = await s.db.passports.find({ ticketId: flight._id }).toArray();
    assert.deepEqual([saved.length, saved[0].deleteAt], [1, deleteAt]);
    assert.ok((await now(made)).changes[0].hasPassports);
  });

  it("are forgotten when the change is stopped, and the same number is no change", async () => {
    await start({ passengers: [names[0], { ...names[1], passport: "XY9998887" }] }, { of: made });
    assert.equal((await s.call("DELETE", path("", made), { as: user })).status, 200);
    assert.equal(await s.db.passports.countDocuments({ ticketId: flight._id }), 1);
    const reply = await start({ passengers: [names[0], { ...names[1], passport: NUMBERS[1] }] }, { of: made });
    assert.equal(reply.status, 400);
  });
});

describe("the phone number", () => {
  const phone = (number, as = user) =>
    s.call("PATCH", `/bookings/${booking._id}/phone`, { as, body: { phone: number } });

  it("changes for free, until the trip leaves", async () => {
    await s.db.tickets.updateOne({ _id: ticket._id }, { $set: leavingIn(2) });
    assert.equal((await phone("+49 160 1112223")).status, 200);
    assert.equal((await now()).phone, "+49 160 1112223");
    assert.equal((await phone("abc")).status, 400);
    assert.equal((await phone("+49 160 1112224", other)).status, 404);
    await s.db.tickets.updateOne({ _id: ticket._id }, { $set: leavingIn(-1) });
    assert.equal((await phone("+49 160 1112224")).status, 409);
  });
});
