import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it, mock } from "node:test";
import { leavingIn, startServer } from "./setup.js";

const CLASSES = [
  { key: "train1", price: 50, units: 1 },
  { key: "train2", price: 20, units: 1 },
];
let s, user, other, vendor, ticket, dearer, cheaper, booking;
before(async () => {
  s = await startServer();
});
after(() => s.stop());

const pay = async (as, bookingId) => {
  const { body } = await s.call("POST", "/payments/create-payment-intent", { as, body: { bookingId } });
  const paymentIntentId = body.clientSecret.replace("_secret", "");
  s.stripe.charge(paymentIntentId);
  const reply = await s.call("POST", "/payments/confirm-payment", { as, body: { bookingId, paymentIntentId } });
  assert.equal(reply.status, 200, reply.body.message);
  return paymentIntentId;
};
const buy = async (as, trip, selectedSeats, fields = {}) => {
  const kind = trip.classes.at(-1);
  const made = await s.addBooking(as, trip, {
    classKey: kind.key,
    className: "2nd class",
    item: "seat",
    quantity: selectedSeats.length,
    totalPrice: kind.price * selectedSeats.length,
    selectedSeats,
    passengers: selectedSeats.map((_, i) => ({ name: `Rider ${i + 1}` })),
    ...fields,
  });
  return { ...made, intentId: await pay(as, made._id) };
};
const priced = (price) => ({ classes: [CLASSES[0], { ...CLASSES[1], price }], price });
beforeEach(async () => {
  [user, other, vendor] = [await s.addUser(), await s.addUser(), await s.addUser({ role: "vendor" })];
  ticket = await s.addTicket(vendor, { ...leavingIn(48), ...priced(20) });
  dearer = await s.addTicket(vendor, { ...leavingIn(72), ...priced(25) });
  cheaper = await s.addTicket(vendor, { ...leavingIn(96), ...priced(16) });
  // Coach B is 2nd class: coach A is the 1st.
  booking = await buy(user, ticket, ["B1", "B2"]);
  s.stripe.given.length = 0;
});

const path = (rest = "", of = booking) => `/bookings/${of._id}/change${rest}`;
const start = (body, { as = user, of } = {}) => s.call("POST", path("", of), { as, body: { fee: 3, ...body } });
const openPayment = async (options = {}) => {
  const { status, body } = await s.call("POST", path("/pay", options.of), { as: options.as ?? user });
  assert.equal(status, 200, body.message);
  return body.clientSecret.replace("_secret", "");
};
const confirm = (paymentIntentId, { as = user, of } = {}) =>
  s.call("POST", path("/confirm", of), { as, body: { paymentIntentId } });
const change = async (body, options) => {
  const started = await start(body, options);
  assert.equal(started.status, 201, started.body.message);
  if (!started.body.booking.change) return null;
  const id = await openPayment(options);
  s.stripe.charge(id);
  assert.equal((await confirm(id, options)).status, 200);
  return id;
};
const now = (of = booking) => s.db.bookings.findOne({ _id: of._id });
const taken = async (trip) => (await s.call("GET", `/tickets/${trip._id}/seats`)).body.taken.sort();
const given = () => s.stripe.given.map((r) => [r.payment_intent, r.amount]);
const cancel = () => s.call("PATCH", `/bookings/${booking._id}/cancel-ticket`, { as: user, body: { refund: 0 } });
const cancelTrip = (trip) => s.call("PATCH", `/tickets/${trip._id}/cancel`, { as: vendor });
const payments = async () => (await s.call("GET", "/payments/transactions", { as: user })).body.transactions;
const trips = (query = "", as = user) => s.call("GET", `/bookings/${booking._id}/other-trips${query}`, { as });

describe("the trips a booking can move to", () => {
  it("are of the same company, route and way to travel, on sale and more than a day away", async () => {
    const rival = await s.addUser({ role: "vendor" });
    const base = { ...leavingIn(50), ...priced(20) };
    await s.addTicket(rival, base);
    for (const fields of [
      { toLocation: "Munich" },
      { fromLocation: "Munich" },
      { transportType: "bus", classes: [{ key: "busStandard", price: 20, units: 1 }] },
      { verificationStatus: "pending" },
      { verificationStatus: "cancelled" },
      { isClosed: true },
      { isHidden: true },
      { classes: [CLASSES[0]] },
      leavingIn(20),
    ])
      await s.addTicket(vendor, { ...base, ...fields });
    const { status, body } = await trips();
    assert.equal(status, 200);
    assert.deepEqual(
      body.trips.map(({ _id }) => _id),
      [dearer, cheaper].map(({ _id }) => _id.toString()),
    );
    assert.equal(body.hasMore, false);
    assert.equal(body.trips[0].classes[1].free, 48);
    assert.equal(body.trips[0].vendorEmail, undefined);
    assert.equal((await trips("?classKey=train1")).body.trips.length, 3);
    assert.equal((await trips("", other)).status, 404);
  });

  it("come in pages, and not when it is too late to change", async () => {
    for (let i = 0; i < 6; i += 1) await s.addTicket(vendor, { ...leavingIn(100 + i), ...priced(20) });
    const first = (await trips()).body;
    const second = (await trips("?page=2")).body;
    assert.deepEqual([first.trips.length, first.hasMore, second.trips.length, second.hasMore], [6, true, 2, false]);
    await s.db.tickets.updateOne({ _id: ticket._id }, { $set: leavingIn(23) });
    assert.equal((await trips()).status, 409);
  });
});

describe("moving to another trip", () => {
  it("costs the difference and the fee, and holds the seats on both trips until then", async () => {
    const { status, body } = await start({ ticketId: dearer._id, difference: 10 });
    assert.deepEqual([status, body.booking.change.fee, body.booking.change.difference], [201, 3, 10]);
    assert.equal(body.booking.change.trip.departureTime, dearer.departureTime);
    assert.deepEqual(
      [await taken(ticket), await taken(dearer)],
      [
        ["B1", "B2"],
        ["B1", "B2"],
      ],
    );
    const id = await openPayment();
    assert.equal(s.stripe.intents.get(id).amount, 1300);
    s.stripe.charge(id);
    assert.deepEqual((await now()).ticketId, ticket._id);
    assert.equal((await confirm(id)).status, 200);

    const saved = await now();
    assert.deepEqual(
      [saved.ticketId, saved.totalPrice, saved.feesPaid, saved.change, saved.trip],
      [dearer._id, 50, 3, undefined, undefined],
    );
    assert.deepEqual([saved.changes[0].before.ticketId, saved.changes[0].before.totalPrice], [ticket._id, 40]);
    assert.equal(saved.changes[0].before.trip.departureTime, ticket.departureTime);
    assert.deepEqual([await taken(ticket), await taken(dearer)], [[], ["B1", "B2"]]);
    assert.deepEqual(
      (await payments()).map(({ amount, refund }) => [amount, refund]),
      [
        [13, null],
        [40, null],
      ],
    );
    const sold = (await s.call("GET", "/bookings/vendor", { as: vendor })).body.bookings[0];
    assert.equal(sold.ticket._id, dearer._id.toString());
  });

  it("happens at once when money goes back, and gives it back once", async () => {
    const { status, body } = await start({ ticketId: cheaper._id, difference: -8 });
    assert.deepEqual([status, body.booking.change, body.booking.totalPrice], [201, undefined, 32]);
    assert.deepEqual(given(), [[booking.intentId, 500]]);
    const saved = await now();
    assert.deepEqual([saved.changes[0].back.status, saved.feesPaid], ["sent", 3]);
    assert.equal((await start({ ticketId: cheaper._id, difference: -8 })).status, 400);
    assert.deepEqual(given(), [[booking.intentId, 500]]);
    const [row] = await payments();
    assert.deepEqual([row.amount, row.refund.amount, row.paymentIntentId], [0, 5, booking.intentId]);
  });

  it("keeps money that Stripe did not take on the list, and sends it later", async () => {
    const log = mock.method(console, "error", () => {});
    const down = mock.method(s.stripe.refunds, "create", () => Promise.reject(new Error("No connection")));
    assert.equal((await start({ ticketId: cheaper._id, difference: -8 })).status, 201);
    down.mock.restore();
    log.mock.restore();
    assert.equal((await now()).changes[0].back.status, "waiting");
    const admin = await s.addUser({ role: "admin" });
    const list = await s.call("GET", "/admin/bookings?page=1&show=waiting", { as: admin });
    assert.deepEqual([list.body.waitingRefunds, list.body.bookings.length], [1, 1]);
    // Cancelling meanwhile sends both, each once.
    assert.equal((await cancel()).status, 200);
    assert.deepEqual(given(), [
      [booking.intentId, 500],
      [booking.intentId, 2880],
    ]);
    assert.equal((await now()).changes[0].back.status, "sent");
  });

  it("asks nothing when only a few cents would be left, and nothing when it comes out even", async () => {
    const [cents, even] = [
      await s.addTicket(vendor, { ...leavingIn(80), ...priced(18.6) }),
      await s.addTicket(vendor, { ...leavingIn(81), ...priced(17.1) }),
    ];
    const reply = await start({ ticketId: cents._id, difference: -2.8, fee: 2.8 });
    assert.deepEqual([reply.status, reply.body.booking.change], [201, undefined]);
    assert.equal((await start({ ticketId: even._id, difference: -3 })).status, 201);
    const saved = await now();
    assert.deepEqual([saved.totalPrice, given()], [34.2, []]);
    assert.ok(Math.abs(saved.feesPaid - 5.8) < 1e-9);
    assert.equal((await payments()).length, 1);
  });

  it("is refused for a wrong price, a taken seat, or a trip it can't move to", async () => {
    await buy(other, dearer, ["B2"]);
    const rival = await s.addUser({ role: "vendor" });
    const theirs = await s.addTicket(rival, { ...leavingIn(72), ...priced(20) });
    const tooSoon = await s.addTicket(vendor, { ...leavingIn(23), ...priced(20) });
    const cases = [
      [{ ticketId: cheaper._id }, 409],
      [{ ticketId: cheaper._id, difference: -9 }, 409],
      [{ ticketId: dearer._id, difference: 10 }, 409],
      [{ ticketId: theirs._id }, 409],
      [{ ticketId: tooSoon._id }, 409],
      [{ ticketId: "nonsense" }, 400],
      [{ ticketId: cheaper._id, selectedSeats: ["B1"], difference: -24 }, 400],
      [{ ticketId: ticket._id }, 400],
    ];
    for (const [body, status] of cases) assert.equal((await start(body)).status, status, JSON.stringify(body));
    assert.deepEqual([(await now()).change, (await now()).changes], [undefined, undefined]);
    await change({ ticketId: dearer._id, difference: 10, selectedSeats: ["B1", "B3"] });
    assert.deepEqual(await taken(dearer), ["B1", "B2", "B3"]);
  });

  it("costs a fee for other seats only when they could keep their own", async () => {
    const wanted = { ticketId: dearer._id, difference: 10 };
    assert.equal((await start({ ...wanted, selectedSeats: ["B1", "B3"] })).status, 409);
    const chosen = await start({ ...wanted, fee: 6, selectedSeats: ["B1", "B3"] });
    assert.deepEqual([chosen.status, chosen.body.booking.change.feeFor], [201, ["date", "seats"]]);
    await buy(other, dearer, ["B2"]);
    const forced = await start({ ...wanted, selectedSeats: ["B1", "B4"] });
    assert.deepEqual([forced.status, forced.body.booking.change.feeFor], [201, ["date"]]);
    assert.equal((await start({ ...wanted, selectedSeats: ["B4", "B5"] })).status, 409);
    assert.equal((await start({ ...wanted, fee: 6, selectedSeats: ["B4", "B5"] })).status, 201);
  });

  it("takes all fees off the money that goes back, and asks for the rest when they are more", async () => {
    await start({ ticketId: cheaper._id, difference: -8, fee: 6, selectedSeats: ["B5", "B6"] });
    assert.deepEqual([given(), (await now()).feesPaid], [[[booking.intentId, 200]], 6]);
    const near = await s.addTicket(vendor, { ...leavingIn(99), ...priced(14) });
    const names = [{ name: "Lena Vogt" }, { name: "Rider 2" }];
    const { body } = await start({ ticketId: near._id, difference: -4, fee: 6, passengers: names });
    assert.deepEqual(body.booking.change.feeFor, ["date", "names"]);
    assert.equal(s.stripe.intents.get(await openPayment()).amount, 200);
  });

  it("gives a seat to one person when a buyer and a mover want it at the same moment", async () => {
    const book = { ticketId: dearer._id, classKey: "train2", selectedSeats: ["B1"], passengers: [{ name: "Quick" }] };
    const replies = await Promise.all([
      start({ ticketId: dearer._id, difference: 10 }),
      s.call("POST", "/bookings", { as: other, body: { ...book, phone: "+49 151 23456789" } }),
    ]);
    assert.deepEqual(replies.map(({ status }) => status).sort(), [201, 409]);
  });

  it("keeps the place to board when both trips stop there, and asks when they don't", async () => {
    const at = (place, time) => ({ place, time });
    await s.db.tickets.updateOne({ _id: ticket._id }, { $set: { boardingPoints: [at("ZOB", "09:00")] } });
    await s.db.bookings.updateOne({ _id: booking._id }, { $set: { boardingPoint: at("ZOB", "09:00") } });
    const set = (points) => s.db.tickets.updateOne({ _id: dearer._id }, { $set: { boardingPoints: points } });
    await set([at("Airport", "10:00")]);
    assert.equal((await start({ ticketId: dearer._id, difference: 10 })).status, 400);
    assert.equal((await start({ ticketId: dearer._id, difference: 10, boardingPoint: "Airport" })).status, 201);
    await set([at("Airport", "10:00"), at("ZOB", "10:20")]);
    assert.equal((await start({ ticketId: dearer._id, difference: 10, boardingPoint: "Airport" })).status, 409);
    await change({ ticketId: dearer._id, difference: 10 });
    assert.deepEqual((await now()).boardingPoint, at("ZOB", "10:20"));
    await change({ ticketId: cheaper._id, difference: -18 });
    assert.equal((await now()).boardingPoint, null);
  });

  it("stops the vendor from changing or deleting the new trip while someone pays", async () => {
    await start({ ticketId: dearer._id, difference: 10 });
    assert.equal((await s.call("DELETE", `/tickets/${dearer._id}`, { as: vendor })).status, 409);
    await s.call("DELETE", path(), { as: user });
    assert.deepEqual(await taken(dearer), []);
    assert.equal((await s.call("DELETE", `/tickets/${dearer._id}`, { as: vendor })).status, 200);
  });

  it("gives everything back when it was paid but the new trip is cancelled", async () => {
    await start({ ticketId: dearer._id, difference: 10 });
    const id = await openPayment();
    s.stripe.charge(id);
    assert.equal((await cancelTrip(dearer)).status, 200);
    assert.equal((await now()).change, undefined);
    assert.equal((await confirm(id)).status, 409);
    assert.deepEqual(given(), [[id, 1300]]);
    assert.deepEqual([(await now()).status, (await now()).ticketId], ["paid", ticket._id]);
  });
});

describe("another class", () => {
  it("has its own seats and price, and is remembered", async () => {
    assert.equal((await start({ classKey: "train1", difference: 60 })).status, 400);
    assert.equal((await start({ classKey: "first", difference: 60 })).status, 400);
    await change({ classKey: "train1", difference: 60, selectedSeats: ["A1", "A2"] });
    const saved = await now();
    assert.deepEqual([saved.className, saved.totalPrice, saved.selectedSeats], ["1st class", 100, ["A1", "A2"]]);
    const { before } = saved.changes[0];
    assert.deepEqual([before.classKey, before.className, before.trip], ["train2", "2nd class", undefined]);
  });

  it("can change together with the trip, with a fee for each, and its seats are free", async () => {
    await change({ fee: 6, ticketId: dearer._id, classKey: "train1", difference: 60, selectedSeats: ["A1", "A2"] });
    const saved = await now();
    assert.deepEqual([saved.ticketId, saved.classKey, saved.feesPaid], [dearer._id, "train1", 6]);
    assert.deepEqual(saved.changes[0].feeFor, ["date", "class"]);
  });
});

describe("cancelling after the price changed", () => {
  it("gives back a part of the new price, from more than one payment", async () => {
    const id = await change({ ticketId: dearer._id, difference: 10 });
    const [mine] = (await s.call("GET", "/bookings/my-bookings", { as: user })).body.bookings;
    assert.deepEqual(mine.refundNow, { percent: 90, amount: 45 });
    assert.equal((await cancel()).status, 200);
    assert.deepEqual(given(), [
      [booking.intentId, 4000],
      [id, 500],
    ]);
    assert.deepEqual(
      (await payments()).map(({ amount, refund }) => [amount, refund.amount]),
      [
        [13, 5],
        [40, 40],
      ],
    );
  });

  it("gives back everything that was paid when the new trip is cancelled, however it was paid", async () => {
    const first = await change({ ticketId: dearer._id, difference: 10 });
    await change({ ticketId: cheaper._id, difference: -18 });
    const last = await change({ classKey: "train1", difference: 68, selectedSeats: ["A1", "A2"] });
    assert.equal((await cancelTrip(cheaper)).body.sent, 1);
    const back = (intent) => given().reduce((sum, [id, amount]) => sum + (id === intent ? amount : 0), 0);
    assert.deepEqual([back(booking.intentId), back(first), back(last)], [4000, 1300, 7100]);
    const { refund } = await now();
    assert.deepEqual([refund.amount, refund.fees, refund.status], [100, 9, "sent"]);
    assert.equal((await cancelTrip(ticket)).body.sent, 0);
  });
});

describe("after moving", () => {
  it("the old printed ticket does not work any more, and the new one does", async () => {
    const code = async () => (await s.call("GET", `/bookings/${booking._id}`, { as: user })).body.booking.ticketCode;
    const check = (value, as = vendor) => s.call("POST", "/bookings/check", { as, body: { code: value } });
    const old = await code();
    await change({ ticketId: dearer._id, difference: 10 });
    assert.equal((await check(old)).status, 409);
    assert.equal((await check(old, await s.addUser({ role: "vendor" }))).status, 404);
    const reply = await check(await code());
    assert.deepEqual([reply.status, reply.body.booking.ticket._id], [200, dearer._id.toString()]);
  });

  it("passport numbers are kept for the new trip", async () => {
    const NUMBERS = ["AB1234567", "CD7654321"];
    const flights = [];
    for (const hours of [48, 480]) {
      flights.push(
        await s.addTicket(vendor, {
          ...leavingIn(hours),
          transportType: "plane",
          needsPassport: true,
          classes: [{ key: "economy", price: 400, units: 5 }],
          price: 400,
        }),
      );
    }
    const reply = await s.call("POST", "/bookings", {
      as: user,
      body: {
        ticketId: flights[0]._id,
        classKey: "economy",
        selectedSeats: ["5A", "5B"],
        passengers: NUMBERS.map((passport, i) => ({ name: `Rider ${i + 1}`, passport })),
        phone: "+49 151 23456789",
      },
    });
    const of = { _id: new s.ObjectId(reply.body.booking._id) };
    await pay(user, of._id);
    const { deleteAt } = await s.db.passports.findOne({ _id: of._id });
    await change({ ticketId: flights[1]._id }, { of });
    const saved = await s.db.passports.findOne({ _id: of._id });
    assert.deepEqual([saved.ticketId, saved.deleteAt - deleteAt > 17 * 86400000], [flights[1]._id, true]);
    assert.equal((await cancelTrip(flights[0])).status, 200);
    const body = { code: `BN-${of._id.toString().slice(-8)}` };
    const seen = (await s.call("POST", "/bookings/check", { as: vendor, body })).body.booking.passengers;
    assert.deepEqual(
      seen.map(({ passport }) => passport),
      NUMBERS,
    );
  });
});
