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
      phone: "01711000000",
    },
  });
const change = (body, ticket = trip) => s.call("PATCH", `/tickets/${ticket._id}`, { as: vendor, body });
const letGo = (booking) => s.call("PATCH", `/bookings/${booking._id}/cancel`, { as: traveller });

describe("a trip people have booked", () => {
  const remove = (ticket = trip) => s.call("DELETE", `/tickets/${ticket._id}`, { as: vendor });
  const saved = () => s.db.tickets.findOne({ _id: trip._id });
  const MOVES = [
    { fromLocation: "Khulna" },
    { toLocation: "Khulna" },
    { departureDate: "2030-01-02" },
    { departureTime: "10:30" },
    { durationMinutes: 300 },
    { boardingPoints: [{ place: "Gate 1", time: "09:00" }] },
    { transportType: "bus", classes: [{ key: "busNonAc", price: 9 }] },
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
    const same = { fromLocation: "Dhaka", departureDate: "2030-01-01", departureTime: "09:30", boardingPoints: [] };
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
