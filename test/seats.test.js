import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { startServer } from "./setup.js";

let s, vendor, travellers, trip;
before(async () => {
  s = await startServer();
  vendor = await s.addUser({ role: "vendor" });
  travellers = await Promise.all(Array.from({ length: 12 }, () => s.addUser()));
});
after(() => s.stop());
beforeEach(async () => {
  trip = await s.addTicket(vendor, { quantity: 10 });
});

const ask = (seats, { as = travellers[0], ticket = trip } = {}) =>
  s.call("POST", "/bookings", {
    as,
    body: { ticketId: ticket._id, quantity: seats.length, selectedSeats: seats },
  });
const statuses = (replies) => replies.map(({ status }) => status).sort();
const free = async () => (await s.call("GET", `/tickets/${trip._id}`)).body.ticket.quantity;
const plan = async (ticket = trip) => {
  const { body } = await s.call("GET", `/bookings/seats/${ticket._id}`, { as: travellers[0] });
  return [body.seatCount, body.bookedSeats.sort((a, b) => a - b)];
};
const change = (body, ticket = trip) => s.call("PATCH", `/tickets/${ticket._id}`, { as: vendor, body });
const answer = (word, booking) => s.call("PATCH", `/bookings/${booking._id}/${word}`, { as: vendor });

describe("seats", () => {
  for (const transportType of ["bus", "train", "launch", "plane"]) {
    it(`on a ${transportType} go to one person when many ask at the same moment`, async () => {
      const ticket = await s.addTicket(vendor, { transportType });
      const replies = await Promise.all(travellers.map((as) => ask([4, 5], { as, ticket })));
      assert.deepEqual(statuses(replies), [201, ...Array(11).fill(409)]);
      assert.equal(await s.db.bookings.countDocuments({ ticketId: ticket._id }), 1);
    });
  }

  it("are never promised to more people than there are seats", async () => {
    // A bus shows 40 seats, but this vendor sells only 5 of them.
    // Once is not enough: requests in the same millisecond are the hard case.
    for (let round = 0; round < 10; round += 1) {
      const bus = await s.addTicket(vendor, { transportType: "bus", quantity: 5 });
      const replies = await Promise.all(travellers.map((as, i) => ask([i + 1], { as, ticket: bus })));
      assert.deepEqual(statuses(replies), [...Array(5).fill(201), ...Array(7).fill(409)]);
    }
  });

  it("count as taken from the request on, and come back when it ends", async () => {
    const { booking } = (await ask([1, 2, 3])).body;
    const { booking: other } = (await ask([9])).body;
    assert.equal(await free(), 6);
    assert.deepEqual(await plan(), [10, [1, 2, 3, 9]]);
    await s.call("PATCH", `/bookings/${other._id}/cancel`, { as: travellers[0] });
    assert.equal(await free(), 9 - 2);
    await answer("accept", booking);
    assert.equal(await free(), 7);
    const { booking: third } = (await ask([4])).body;
    await answer("reject", third);
    assert.equal(await free(), 7);
    assert.equal((await ask([4])).status, 201);
  });

  it("are taken off once when paid, and the plan keeps its size", async () => {
    const { booking } = (await ask([1, 2])).body;
    await answer("accept", booking);
    const body = { bookingId: booking._id };
    const start = await s.call("POST", "/payments/create-payment-intent", { as: travellers[0], body });
    const paymentIntentId = start.body.clientSecret.replace("_secret", "");
    s.stripe.charge(paymentIntentId);
    await s.call("POST", "/payments/confirm-payment", { as: travellers[0], body: { ...body, paymentIntentId } });
    assert.equal(await free(), 8);
    assert.deepEqual(await plan(), [10, [1, 2]]);
  });

  it("must be on the plan", async () => {
    assert.equal((await ask([11])).status, 400);
    assert.equal((await ask([10])).status, 201);
    assert.equal((await ask([0])).status, 400);
  });

  it("from before seat plans still count, without a number", async () => {
    await s.addBooking(travellers[1], trip, { quantity: 8, status: "accepted" });
    assert.equal(await free(), 2);
    assert.equal((await ask([1, 2, 3])).status, 409);
    assert.equal((await ask([1, 2])).status, 201);
  });

  it("can't be offered twice by the vendor", async () => {
    const bus = await s.addTicket(vendor, { transportType: "bus", quantity: 38 });
    await s.addBooking(travellers[0], bus, { status: "paid", selectedSeats: [1, 2] });
    await s.addBooking(travellers[0], bus, { selectedSeats: [3, 4] });
    assert.equal((await change({ quantity: 39 }, bus)).status, 400);
    assert.equal((await change({ quantity: 1 }, bus)).status, 409);
    assert.equal((await change({ transportType: "train" }, bus)).status, 409);
    assert.equal((await s.db.tickets.findOne({ _id: bus._id })).quantity, 38);
    assert.equal((await change({ quantity: 2, price: 9 }, bus)).status, 200);
    assert.equal((await change({ transportType: "plane" })).status, 200);
  });

  it("have a limit for each way to travel", async () => {
    for (const [transportType, most] of [
      ["bus", 40],
      ["train", 900],
      ["launch", 600],
      ["plane", 240],
    ]) {
      const ticket = await s.addTicket(vendor, { transportType });
      assert.equal((await change({ quantity: most }, ticket)).status, 200, transportType);
      assert.equal((await change({ quantity: most + 1 }, ticket)).status, 400, transportType);
    }
  });
});

describe("a trip that has left", () => {
  // Bangladesh is 6 hours ahead, so the date and time there can differ from this computer's.
  const at = (minutes) => {
    const [day, time] = new Date(Date.now() + (360 + minutes) * 60000).toISOString().split("T");
    return { departureDate: new Date(day), departureTime: time.slice(0, 5) };
  };

  it("can't be requested, accepted or paid for", async () => {
    const left = await s.addTicket(vendor, at(-2));
    assert.equal((await ask([1], { ticket: left })).status, 409);
    const waiting = await s.addBooking(travellers[0], left);
    assert.equal((await answer("accept", waiting)).status, 409);
    assert.equal((await answer("reject", waiting)).status, 200);
    const accepted = await s.addBooking(travellers[0], left, { status: "accepted" });
    const body = { bookingId: accepted._id };
    const pay = await s.call("POST", "/payments/create-payment-intent", { as: travellers[0], body });
    assert.equal(pay.status, 409);
  });

  it("is open until the minute it leaves", async () => {
    assert.equal((await ask([1], { ticket: await s.addTicket(vendor, at(3)) })).status, 201);
  });
});
