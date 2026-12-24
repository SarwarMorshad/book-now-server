import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { startServer } from "./setup.js";

const NUMBERS = ["AB1234567", "CD7654321"];
const DAY = 24 * 3600000;

let s, admin, vendor, user, flight;
before(async () => {
  s = await startServer();
  admin = await s.addUser({ role: "admin" });
});
after(() => s.stop());
beforeEach(async () => {
  [vendor, user] = [await s.addUser({ role: "vendor" }), await s.addUser()];
  flight = await s.addTicket(vendor, {
    transportType: "plane",
    flightType: "international",
    classes: [{ key: "economyInternational", price: 400, units: 5 }],
  });
});

const hold = async () => {
  const passengers = NUMBERS.map((passport, i) => ({ name: `Rider ${i + 1}`, passport }));
  const body = {
    ticketId: flight._id,
    classKey: "economyInternational",
    selectedSeats: ["5A", "5B"],
    passengers,
    phone: "01711000000",
  };
  const reply = await s.call("POST", "/bookings", { as: user, body });
  assert.equal(reply.status, 201);
  return { ...reply.body.booking, _id: new s.ObjectId(reply.body.booking._id) };
};
const buy = async () => {
  const booking = await hold();
  const send = (path, body) => s.call("POST", path, { as: user, body: { bookingId: booking._id, ...body } });
  await send("/payments/create-payment-intent");
  const { paymentIntentId } = await s.db.bookings.findOne({ _id: booking._id });
  s.stripe.charge(paymentIntentId);
  assert.equal((await send("/payments/confirm-payment", { paymentIntentId })).status, 200);
  return booking;
};
const saved = (booking) => s.db.passports.findOne({ _id: booking._id });
const check = async (booking, as = vendor) =>
  (await s.call("POST", "/bookings/check", { as, body: { code: `BN-${booking._id.toString().slice(-8)}` } })).body;
const passportsIn = ({ booking }) => booking.passengers.map(({ passport }) => passport);

describe("passport numbers", () => {
  it("are locked in the database, never the same twice", async () => {
    const booking = await hold();
    const everything = JSON.stringify([await saved(booking), await s.db.bookings.findOne({ _id: booking._id })]);
    for (const number of NUMBERS) {
      assert.ok(!everything.includes(number));
      assert.ok(!everything.includes(Buffer.from(number).toString("base64").slice(0, 8)));
    }
    await s.db.bookings.updateOne({ _id: booking._id }, { $set: { status: "cancelled" } });
    assert.notEqual((await saved(await hold())).locked, (await saved(booking)).locked);
  });

  it("are shown only to the vendor who checks the ticket", async () => {
    const booking = await buy();
    assert.deepEqual(passportsIn(await check(booking)), NUMBERS);
    const rival = await s.addUser({ role: "vendor" });
    assert.equal((await check(booking, rival)).booking, undefined);
    const others = [
      ["/bookings/vendor", vendor],
      ["/bookings/my-bookings", user],
      [`/bookings/${booking._id}`, user],
      [`/bookings/${booking._id}`, vendor],
      [`/bookings/${booking._id}`, admin],
      ["/admin/bookings", admin],
    ];
    for (const [path, as] of others) {
      const { status, body } = await s.call("GET", path, { as });
      assert.equal(status, 200, path);
      assert.ok(JSON.stringify(body).includes("Rider 1"), path);
      assert.ok(!NUMBERS.some((number) => JSON.stringify(body).includes(number)), path);
    }
  });

  it("can't be moved to another booking or read with another key, and people can still board", async () => {
    const booking = await buy();
    const { locked } = await saved(booking);
    await s.db.passports.updateOne({ _id: booking._id }, { $set: { locked: `AAAA${locked.slice(4)}` } });
    const reply = await check(booking);
    assert.deepEqual([reply.success, ...passportsIn(reply)], [true, undefined, undefined]);
    await s.db.passports.updateOne({ _id: booking._id }, { $set: { locked } });
    const key = process.env.PASSPORT_KEY;
    process.env.PASSPORT_KEY = "another-key-another-key-another-key-another";
    assert.deepEqual(passportsIn(await check(booking)), [undefined, undefined]);
    process.env.PASSPORT_KEY = key;
    const other = new s.ObjectId();
    await s.db.passports.insertOne({ _id: other, locked, deleteAt: new Date(Date.now() + DAY) });
    const { readPassports } = await import("../services/passports.js");
    assert.deepEqual(await readPassports(booking._id), NUMBERS);
    assert.deepEqual(await readPassports(other), []);
  });

  it("are never saved without a key", async () => {
    const key = process.env.PASSPORT_KEY;
    delete process.env.PASSPORT_KEY;
    try {
      await assert.rejects(hold);
      assert.equal(await s.db.bookings.countDocuments({ ticketId: flight._id }), 0);
    } finally {
      process.env.PASSPORT_KEY = key;
    }
  });
});

describe("deleting passport numbers", () => {
  it("is set for 3 days when unpaid, and 7 days after the trip when paid", async () => {
    const unpaid = (await saved(await hold())).deleteAt - Date.now();
    assert.ok(unpaid > 2.9 * DAY && unpaid <= 3 * DAY);
    await s.db.bookings.deleteMany({ ticketId: flight._id });
    const { deleteAt } = await saved(await buy());
    assert.equal(deleteAt.toISOString(), "2030-01-08T03:30:00.000Z");
  });

  it("is done by the database when the time has come", async () => {
    const [old, current] = [await buy(), new s.ObjectId()];
    await s.db.passports.insertOne({ _id: current, deleteAt: new Date(Date.now() + DAY) });
    await s.speedUpDeleting();
    await s.db.passports.updateOne({ _id: old._id }, { $set: { deleteAt: new Date(Date.now() - 1000) } });
    for (let i = 0; i < 100 && (await saved(old)); i += 1) await new Promise((next) => setTimeout(next, 100));
    assert.equal(await saved(old), null);
    assert.ok(await s.db.passports.findOne({ _id: current }));
    assert.equal((await check(old)).booking.passengers[0].name, "Rider 1");
  });

  it("happens at once when a ticket or a trip is cancelled", async () => {
    const first = await buy();
    const cancelled = await s.call("PATCH", `/bookings/${first._id}/cancel-ticket`, { as: user, body: { refund: 0 } });
    assert.equal(cancelled.status, 200);
    assert.equal(await saved(first), null);
    const second = await buy();
    assert.ok(await saved(second));
    assert.equal((await s.call("PATCH", `/tickets/${flight._id}/cancel`, { as: vendor })).status, 200);
    assert.equal(await saved(second), null);
  });
});
