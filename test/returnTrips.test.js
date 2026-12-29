import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { leavingIn, startServer } from "./setup.js";

let s, user, vendor, there, back;
before(async () => {
  s = await startServer();
});
after(() => s.stop());

const trip = (hours, fields = {}) =>
  s.addTicket(vendor, {
    ...leavingIn(hours),
    durationMinutes: 180,
    classes: [{ key: "train2", price: 19, units: 1 }],
    price: 19,
    ...fields,
  });
const homeward = { fromLocation: "Hamburg", toLocation: "Berlin" };
beforeEach(async () => {
  user = await s.addUser();
  vendor = await s.addUser({ role: "vendor" });
  there = await trip(72);
  back = await trip(120, { ...homeward, price: 21, classes: [{ key: "train2", price: 21, units: 1 }] });
  s.stripe.given.length = 0;
});

const book = (fields = {}, as = user) =>
  s.call("POST", "/bookings", {
    as,
    body: {
      ticketId: there._id,
      classKey: "train2",
      selectedSeats: ["A1", "A2"],
      passengers: [{ name: "Lena Vogt" }, { name: "Jonas Weber" }],
      phone: "+49 151 23456789",
      back: { ticketId: back._id, classKey: "train2", selectedSeats: ["A9", "A10"] },
      ...fields,
    },
  });
const startPaying = (bookingId, as = user) =>
  s.call("POST", "/payments/create-payment-intent", { as, body: { bookingId } });
const confirm = (bookingId, paymentIntentId, as = user) =>
  s.call("POST", "/payments/confirm-payment", { as, body: { bookingId, paymentIntentId } });
const buy = async () => {
  const { body } = await book();
  const { clientSecret } = (await startPaying(body.booking._id)).body;
  const intentId = clientSecret.replace("_secret", "");
  s.stripe.charge(intentId);
  assert.equal((await confirm(body.booking._id, intentId)).status, 200);
  return { out: body.booking, home: body.back, intentId };
};
const saved = ({ _id }) => s.db.bookings.findOne({ _id: new s.ObjectId(String(_id)) });
const mine = async () => (await s.call("GET", "/bookings/my-bookings", { as: user })).body.bookings;
const cancel = ({ _id }, refund, seats) =>
  s.call("PATCH", `/bookings/${_id}/cancel-ticket`, { as: user, body: { refund, ...(seats && { seats }) } });
const cancelTrip = ({ _id }) => s.call("PATCH", `/tickets/${_id}/cancel`, { as: vendor });
const given = () => s.stripe.given.map((r) => [r.payment_intent, r.amount]);
const taken = async ({ _id }) => (await s.call("GET", `/tickets/${_id}/seats`)).body.taken;

describe("booking a return trip", () => {
  it("holds the seats of both trips for the same people, until the same moment", async () => {
    const { status, body } = await book();
    assert.equal(status, 201);
    const [out, home] = await Promise.all([saved(body.booking), saved(body.back)]);
    assert.deepEqual([out.totalPrice, home.totalPrice, out.pair.total, home.pair.total], [38, 42, 80, 80]);
    assert.deepEqual([out.pair.leg, home.pair.leg], ["there", "back"]);
    assert.ok(out.pair.other.equals(home._id) && home.pair.other.equals(out._id));
    assert.deepEqual(out.passengers, home.passengers);
    assert.deepEqual(out.holdUntil, home.holdUntil);
    assert.deepEqual(
      [await taken(there), await taken(back)],
      [
        ["A1", "A2"],
        ["A9", "A10"],
      ],
    );
  });

  it("holds nothing when one of the trips can't be booked", async () => {
    const other = await s.addUser();
    await book({ ticketId: back._id, selectedSeats: ["A10", "A11"], back: undefined }, other);
    assert.equal((await book()).status, 409);
    assert.deepEqual([await taken(there), await taken(back)], [[], ["A10", "A11"]]);
    assert.equal(await s.db.bookings.countDocuments({ userId: user._id }), 0);
  });

  it("refuses a different number of seats, and a trip back that leaves too early", async () => {
    const few = await book({ back: { ticketId: back._id, classKey: "train2", selectedSeats: ["A9"] } });
    assert.deepEqual([few.status, /as many seats/.test(few.body.message)], [400, true]);
    const early = await trip(74, homeward);
    const reply = await book({ back: { ticketId: early._id, classKey: "train2", selectedSeats: ["A9", "A10"] } });
    assert.deepEqual([reply.status, /must leave after/.test(reply.body.message)], [409, true]);
    assert.deepEqual(await taken(there), []);
  });

  it("asks for a boarding place on the trip that needs one", async () => {
    const points = [
      { place: "Hamburg Hbf", time: "10:00" },
      { place: "Hamburg-Harburg", time: "10:15" },
    ];
    await s.db.tickets.updateOne({ _id: back._id }, { $set: { boardingPoints: points } });
    assert.equal((await book()).status, 400);
    const leg = { ticketId: back._id, classKey: "train2", selectedSeats: ["A9", "A10"] };
    const { body } = await book({ back: { ...leg, boardingPoint: "Hamburg-Harburg" } });
    assert.deepEqual([body.booking.boardingPoint, body.back.boardingPoint], [undefined, points[1]]);
  });

  it("keeps passport numbers only for the flight that needs them", async () => {
    await s.db.tickets.updateOne({ _id: back._id }, { $set: { needsPassport: true } });
    assert.equal((await book()).status, 400);
    const people = [
      { name: "Lena Vogt", passport: "C01X00T47" },
      { name: "Jonas Weber", passport: "C01X00T48" },
    ];
    const { body } = await book({ passengers: people });
    const kept = await s.db.passports.find().toArray();
    assert.deepEqual(
      kept.map(({ _id }) => String(_id)),
      [body.back._id],
    );
    await s.db.passports.deleteMany({});
  });

  it("does not tell the vendor about the other trip", async () => {
    const { out } = await buy();
    const { body } = await s.call("GET", "/bookings/vendor", { as: vendor });
    assert.equal(body.bookings.find(({ _id }) => _id === out._id).pair, undefined);
  });
});

describe("paying for a return trip", () => {
  it("takes one payment and makes two tickets with their own codes", async () => {
    const { out, home, intentId } = await buy();
    assert.equal(s.stripe.intents.get(intentId).amount, 8000);
    const list = await mine();
    assert.deepEqual(
      list.map(({ status }) => status),
      ["paid", "paid"],
    );
    assert.equal(new Set(list.map(({ ticketCode }) => ticketCode)).size, 2);
    const records = await s.db.transactions.find({ paymentIntentId: intentId }).toArray();
    assert.deepEqual(records.map(({ amount }) => amount).sort(), [38, 42]);
    // Telling us again changes nothing, from either trip.
    assert.equal((await confirm(home._id, intentId)).status, 200);
    assert.equal((await confirm(out._id, intentId)).status, 200);
    assert.equal(await s.db.transactions.countDocuments({ paymentIntentId: intentId }), 2);
  });

  it("is the same payment, whichever trip someone starts from", async () => {
    const { body } = await book();
    const [a, b] = await Promise.all([startPaying(body.booking._id), startPaying(body.back._id)]);
    assert.equal(a.body.clientSecret, b.body.clientSecret);
  });

  it("records both trips when only Stripe tells us, together with the browser", async () => {
    const { body } = await book();
    const intentId = (await startPaying(body.booking._id)).body.clientSecret.replace("_secret", "");
    s.stripe.charge(intentId);
    const event = { id: "evt_1", object: "event", type: "payment_intent.succeeded" };
    const payload = JSON.stringify({ ...event, data: { object: s.stripe.intents.get(intentId) } });
    const secret = "whsec_only_for_tests";
    const signature = s.stripe.webhooks.generateTestHeaderString({ payload, secret });
    const tell = () =>
      s.call("POST", "/payments/webhook", { body: payload, headers: { "stripe-signature": signature } });
    const replies = await Promise.all([tell(), confirm(body.back._id, intentId), tell()]);
    assert.deepEqual(
      replies.map(({ status }) => status),
      [200, 200, 200],
    );
    assert.deepEqual([(await saved(body.booking)).status, (await saved(body.back)).status], ["paid", "paid"]);
    assert.equal(await s.db.transactions.countDocuments({ paymentIntentId: intentId }), 2);
    assert.equal(s.stripe.given.length, 0);
  });

  it("does not take a payment that is only enough for one trip", async () => {
    const { body } = await book();
    const metadata = { bookingId: body.booking._id };
    const { id } = s.stripe.add({ amount: 3800, currency: "eur", metadata });
    s.stripe.charge(id);
    assert.equal((await confirm(body.booking._id, id)).status, 400);
    assert.equal((await saved(body.booking)).status, "held");
  });

  it("gives everything back when seats of one trip went to someone else", async () => {
    const { body } = await book();
    const intentId = (await startPaying(body.booking._id)).body.clientSecret.replace("_secret", "");
    await s.db.bookings.updateMany({ userId: user._id }, { $set: { holdUntil: new Date(Date.now() - 3600000) } });
    const other = await s.addUser();
    await book({ ticketId: back._id, selectedSeats: ["A9", "A10"], back: undefined }, other);
    s.stripe.charge(intentId);
    assert.equal((await confirm(body.booking._id, intentId)).status, 409);
    assert.deepEqual(given(), [[intentId, 8000]]);
    assert.deepEqual([(await saved(body.booking)).status, (await saved(body.back)).status], ["refunded", "refunded"]);
    assert.deepEqual(await taken(there), []);
  });

  it("lets the seats of both trips go at once", async () => {
    const { body } = await book();
    assert.equal((await s.call("PATCH", `/bookings/${body.back._id}/cancel`, { as: user })).status, 200);
    assert.deepEqual([(await saved(body.booking)).status, (await saved(body.back)).status], ["cancelled", "cancelled"]);
    assert.deepEqual([await taken(there), await taken(back)], [[], []]);
  });

  it("stops both when the vendor cancels one trip before it is paid", async () => {
    const { body } = await book();
    const intentId = (await startPaying(body.booking._id)).body.clientSecret.replace("_secret", "");
    await cancelTrip(back);
    assert.deepEqual([(await saved(body.booking)).status, await taken(there)], ["cancelled", []]);
    assert.equal(s.stripe.intents.get(intentId).status, "canceled");
    assert.equal((await startPaying(body.booking._id)).status, 409);
  });
});

describe("after buying a return trip", () => {
  it("cancels one trip and keeps the other", async () => {
    const { out, home, intentId } = await buy();
    assert.equal((await cancel(out, 34.2)).status, 200);
    assert.deepEqual([(await saved(out)).status, (await saved(home)).status], ["ticketCancelled", "paid"]);
    assert.deepEqual(given(), [[intentId, 3420]]);
    assert.equal((await mine()).find(({ _id }) => _id === home._id).refundNow.amount, 37.8);
  });

  it("gives back the same amount for each trip when both cost the same", async () => {
    await s.db.tickets.updateOne({ _id: back._id }, { $set: { price: 19, "classes.0.price": 19 } });
    const { out, home, intentId } = await buy();
    await cancel(out, 34.2);
    await cancel(home, 34.2);
    assert.deepEqual(given(), [
      [intentId, 3420],
      [intentId, 3420],
    ]);
    const all = await Promise.all([saved(out), saved(home)]);
    assert.deepEqual(
      all.map(({ refund }) => refund.status),
      ["sent", "sent"],
    );
  });

  it("gives back only what belongs to a trip when some seats are cancelled first", async () => {
    const { out, home, intentId } = await buy();
    await cancel(out, 17.1, ["A2"]);
    await cancel(home, 37.8);
    await cancel(out, 17.1);
    assert.deepEqual(
      given().map(([, amount]) => amount),
      [1710, 3780, 1710],
    );
    assert.ok(given().every(([id]) => id === intentId));
  });

  it("gives all of the money back for the other trip after the vendor cancelled one", async () => {
    const { out, home, intentId } = await buy();
    await s.db.bookings.updateOne({ _id: (await saved(home))._id }, { $set: { ticketId: back._id } });
    await cancelTrip(there);
    assert.deepEqual(given(), [[intentId, 3800]]);
    const left = (await mine()).find(({ _id }) => _id === home._id);
    assert.deepEqual([left.status, left.refundNow, left.pair.isFree], ["paid", { percent: 100, amount: 42 }, true]);
    assert.equal((await cancel(home, 42)).status, 200);
    assert.deepEqual(given().at(-1), [intentId, 4200]);
    assert.equal((await saved(out)).cancelledBy, "vendor");
  });

  it("gives fees for changes back too when it is free", async () => {
    const { home } = await buy();
    const wanted = { fee: 3, selectedSeats: ["A9", "A11"] };
    const changed = await s.call("POST", `/bookings/${home._id}/change`, { as: user, body: wanted });
    assert.equal(changed.status, 201, changed.body.message);
    const { clientSecret } = (await s.call("POST", `/bookings/${home._id}/change/pay`, { as: user })).body;
    const paymentIntentId = clientSecret.replace("_secret", "");
    s.stripe.charge(paymentIntentId);
    await s.call("POST", `/bookings/${home._id}/change/confirm`, { as: user, body: { paymentIntentId } });
    await cancelTrip(there);
    const { body } = await cancel(home, 42);
    assert.equal(body.refund.amount, 45);
    assert.deepEqual(
      given()
        .slice(1)
        .map(([, amount]) => amount),
      [4200, 300],
    );
  });

  it("does not make the other trip free when the traveller cancels", async () => {
    const { out, home } = await buy();
    await cancel(out, 34.2);
    assert.equal((await saved(home)).pair.isFree, undefined);
  });

  it("only offers and takes other dates that keep the trips in order", async () => {
    const { out, home } = await buy();
    const early = await trip(48);
    const late = await trip(144);
    const offered = await s.call("GET", `/bookings/${out._id}/other-trips`, { as: user });
    assert.deepEqual(
      offered.body.trips.map(({ _id }) => _id),
      [String(early._id)],
    );
    const move = (to) =>
      s.call("POST", `/bookings/${out._id}/change`, {
        as: user,
        body: { fee: 3, difference: 0, ticketId: to._id, selectedSeats: ["A1", "A2"] },
      });
    assert.equal((await move(late)).status, 409);
    assert.equal((await move(early)).status, 201);
    // Once the trip back is cancelled, any date will do.
    await cancel(home, 37.8);
    assert.equal((await move(late)).status, 201);
  });
});

describe("looking for a trip back", () => {
  it("finds trips that leave late enough and have room for everyone", async () => {
    const homeward = { fromLocation: "Munich", toLocation: "Vienna" };
    const home = await trip(120, homeward);
    const full = await trip(130, homeward);
    const names = (await s.call("GET", `/tickets/${full._id}/seats`)).body.classes[0].sections.flatMap(({ rows }) =>
      rows.flat().filter(Boolean),
    );
    await s.addBooking(await s.addUser(), full, { status: "paid", selectedSeats: names.slice(1) });
    await trip(74, homeward);
    const find = async (people) => {
      const after = new Date(Date.now() + 75 * 3600000).toISOString();
      const query = new URLSearchParams({ from: "Munich", to: "Vienna", after, people });
      const { trips } = (await s.call("GET", `/tickets/search?${query}`)).body;
      return trips.map(({ _id }) => _id);
    };
    assert.deepEqual(await find(1), [String(home._id), String(full._id)]);
    assert.deepEqual(await find(2), [String(home._id)]);
  });
});
