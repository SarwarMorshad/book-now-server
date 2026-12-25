import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { startServer } from "./setup.js";

let s, vendor, traveller, trip;
before(async () => {
  s = await startServer();
  vendor = await s.addUser({ role: "vendor" });
});
after(() => s.stop());
beforeEach(async () => {
  traveller = await s.addUser();
  trip = await s.addTicket(vendor);
});

const ask = (selectedSeats, { ticket = trip, classKey = ticket.classes[0].key } = {}) =>
  s.call("POST", "/bookings", {
    as: traveller,
    body: {
      ticketId: ticket._id,
      classKey,
      selectedSeats,
      passengers: selectedSeats.map((seat) => ({ name: `Rider ${seat}` })),
      phone: "+49 151 23456789",
    },
  });
const change = (body, ticket = trip) => s.call("PATCH", `/tickets/${ticket._id}`, { as: vendor, body });
const letGo = (booking) => s.call("PATCH", `/bookings/${booking._id}/cancel`, { as: traveller });

describe("a trip people have booked", () => {
  const remove = (ticket = trip) => s.call("DELETE", `/tickets/${ticket._id}`, { as: vendor });
  const saved = () => s.db.tickets.findOne({ _id: trip._id });
  const MOVES = [
    { fromLocation: "Munich" },
    { toLocation: "Munich" },
    { departureDate: "2030-01-02" },
    { departureTime: "10:30" },
    { durationMinutes: 300 },
    { boardingPoints: [{ place: "Gate 1", time: "09:00" }] },
    { transportType: "bus", classes: [{ key: "busStandard", price: 9 }] },
  ];

  it("can't be deleted while seats are held or paid", async () => {
    const { booking } = (await ask(["A1"])).body;
    assert.equal((await remove()).status, 409);
    await s.db.bookings.updateOne({ _id: new s.ObjectId(booking._id) }, { $set: { status: "paid" } });
    assert.equal((await remove()).status, 409);
    assert.ok(await saved());
  });

  it("can be deleted once nobody has seats", async () => {
    const { booking } = (await ask(["A1"])).body;
    await letGo(booking);
    assert.equal((await remove()).status, 200);
    assert.equal(await saved(), null);
  });

  it("is never sold and deleted at the same moment", async () => {
    for (let round = 0; round < 6; round += 1) {
      const ticket = await s.addTicket(vendor);
      const [booked, removed] = await Promise.all([ask(["A1"], { ticket }), remove(ticket)]);
      assert.ok((booked.status === 201) !== (removed.status === 200), `${booked.status} and ${removed.status}`);
    }
  });

  it("keeps its journey, but the rest can change", async () => {
    await ask(["A1"]);
    for (const body of MOVES) assert.equal((await change(body)).status, 409, JSON.stringify(body));
    const same = { fromLocation: "Berlin", departureDate: "2030-01-01", departureTime: "09:30", boardingPoints: [] };
    assert.equal((await change({ ...same, title: "New name", isClosed: true, serviceNumber: "7" })).status, 200);
    const now = await saved();
    assert.deepEqual([now.title, now.departureTime, now.verificationStatus], ["New name", "09:30", "approved"]);
  });

  it("goes back to an admin when the journey changes before anyone has booked", async () => {
    for (const body of MOVES) {
      trip = await s.addTicket(vendor, { isAdvertised: true });
      const reply = await change(body);
      assert.equal(reply.status, 200, JSON.stringify(body));
      assert.match(reply.body.message, /admin will check/);
      const now = await saved();
      assert.deepEqual([now.verificationStatus, now.isAdvertised], ["pending", false], JSON.stringify(body));
      assert.equal((await ask(["A1"], { classKey: now.classes[0].key })).status, 404);
    }
  });
});

describe("a trip an admin checks", () => {
  const judge = async (verdict, body, ticket = trip) =>
    s.call("PATCH", `/admin/tickets/${ticket._id}/${verdict}`, { as: await s.addUser({ role: "admin" }), body });
  const statusOf = async ({ _id }) => (await s.db.tickets.findOne({ _id })).verificationStatus;
  const seenBy = async ({ _id }) => ({ seen: (await s.db.tickets.findOne({ _id })).updatedAt.toJSON() });
  const waiting = (fields) =>
    s.addTicket(vendor, { verificationStatus: "pending", updatedAt: new Date(Date.now() - 1000), ...fields });

  for (const [verdict, result] of [
    ["approve", "approved"],
    ["reject", "rejected"],
  ]) {
    it(`can't be ${result} when the vendor changed it meanwhile`, async () => {
      const ticket = await waiting();
      const before = await seenBy(ticket);
      assert.equal((await change({ departureTime: "23:00" }, ticket)).status, 200);
      const late = await judge(verdict, before, ticket);
      assert.equal(late.status, 409);
      assert.match(late.body.message, /Check it again/);
      assert.equal(await statusOf(ticket), "pending");
      assert.equal((await judge(verdict, await seenBy(ticket), ticket)).status, 200);
      assert.equal(await statusOf(ticket), result);
    });
  }

  it("needs to say which version was seen, but old trips without a time still work", async () => {
    const old = await waiting({ updatedAt: undefined });
    for (const body of [undefined, {}, { seen: "yesterday" }, { seen: { $ne: null } }]) {
      assert.equal((await judge("approve", body, old)).status, 400, JSON.stringify(body));
    }
    assert.equal((await judge("approve", { seen: null }, await waiting())).status, 409);
    assert.equal((await judge("approve", { seen: null }, old)).status, 200);
  });
});
