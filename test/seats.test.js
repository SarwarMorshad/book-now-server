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
  trip = await s.addTicket(vendor);
});

const ask = (selectedSeats, { as = travellers[0], ticket = trip, classKey = ticket.classes[0].key } = {}) =>
  s.call("POST", "/bookings", { as, body: { ticketId: ticket._id, classKey, selectedSeats } });
const statuses = (replies) => replies.map(({ status }) => status).sort();
const shown = async (ticket = trip) => (await s.call("GET", `/tickets/${ticket._id}`)).body.ticket;
const free = async () => (await shown()).quantity;
const plan = async (ticket = trip) => (await s.call("GET", `/tickets/${ticket._id}/seats`)).body;
const change = (body, ticket = trip) => s.call("PATCH", `/tickets/${ticket._id}`, { as: vendor, body });
const answer = (word, booking) => s.call("PATCH", `/bookings/${booking._id}/${word}`, { as: vendor });

const TRIPS = [
  ["bus", [{ key: "busAc28", price: 30, units: 1 }], ["I3", "I4"]],
  ["train", [{ key: "train2", price: 9, units: 2 }], ["B59", "B60"]],
  ["launch", [{ key: "cabinDouble", price: 40, units: 10 }], ["DN1", "DN10"]],
  ["plane", [{ key: "economyDomestic", price: 70, units: 15 }], ["15C", "15D"]],
];

describe("seats", () => {
  for (const [transportType, classes, seats] of TRIPS) {
    it(`on a ${transportType} go to one person when many ask at the same moment`, async () => {
      // Once is not enough: requests in the same millisecond are the hard case.
      for (let round = 0; round < 4; round += 1) {
        const ticket = await s.addTicket(vendor, { transportType, classes });
        const replies = await Promise.all(travellers.map((as) => ask(seats, { as, ticket })));
        assert.deepEqual(statuses(replies), [201, ...Array(11).fill(409)]);
        assert.equal(await s.db.bookings.countDocuments({ ticketId: ticket._id }), 1);
      }
    });
  }

  it("count as taken from the request on, and come back when it ends", async () => {
    const { booking } = (await ask(["A1", "A2", "A3"])).body;
    const { booking: other } = (await ask(["A9"])).body;
    assert.equal(await free(), 56);
    assert.deepEqual((await plan()).taken.sort(), ["A1", "A2", "A3", "A9"]);
    await s.call("PATCH", `/bookings/${other._id}/cancel`, { as: travellers[0] });
    await answer("accept", booking);
    assert.equal(await free(), 57);
    const { booking: third } = (await ask(["A4"])).body;
    await answer("reject", third);
    assert.equal(await free(), 57);
    assert.equal((await ask(["A4"])).status, 201);
  });

  it("stay taken once when paid", async () => {
    const { booking } = (await ask(["A1", "A2"])).body;
    await answer("accept", booking);
    const body = { bookingId: booking._id };
    const start = await s.call("POST", "/payments/create-payment-intent", { as: travellers[0], body });
    const paymentIntentId = start.body.clientSecret.replace("_secret", "");
    s.stripe.charge(paymentIntentId);
    await s.call("POST", "/payments/confirm-payment", { as: travellers[0], body: { ...body, paymentIntentId } });
    assert.equal(await free(), 58);
    assert.equal((await ask(["A1"])).status, 409);
  });
});

describe("travel classes", () => {
  const train = (units = 1) => ({
    classes: [
      { key: "train1Ac", price: 25.5, units },
      { key: "train2", price: 9, units: 2 },
    ],
  });

  it("have their own price, seats and free places", async () => {
    const ticket = await s.addTicket(vendor, train());
    const { booking } = (await ask(["A1", "A48"], { ticket, classKey: "train1Ac" })).body;
    assert.deepEqual([booking.totalPrice, booking.className, booking.quantity], [51, "1st class AC", 2]);
    // Coach A is 1st class, so it can't be had for the 2nd class price.
    assert.equal((await ask(["A2"], { ticket, classKey: "train2" })).status, 400);
    assert.equal((await ask(["C60"], { ticket, classKey: "train2" })).status, 201);
    const { classes, quantity, seats } = await shown(ticket);
    assert.deepEqual(
      classes.map(({ name, free: left }) => [name, left]),
      [
        ["1st class AC", 46],
        ["2nd class Non AC", 119],
      ],
    );
    assert.deepEqual([quantity, seats], [165, 168]);
  });

  it("can be seen without logging in, without anyone's details", async () => {
    await ask(["A7"]);
    const { classes, taken } = await plan();
    assert.deepEqual(taken, ["A7"]);
    assert.deepEqual(classes[0].sections[0].rows[0], ["A1", "A2", null, "A3", "A4", "A5"]);
    const hidden = await s.addTicket(vendor, { verificationStatus: "pending" });
    assert.equal((await s.call("GET", `/tickets/${hidden._id}/seats`)).status, 404);
  });

  it("are put in order with the lowest price first in lists", async () => {
    const body = {
      title: "Night flight",
      fromLocation: "Dhaka",
      toLocation: "Dubai",
      transportType: "plane",
      flightType: "international",
      departureDate: "2030-05-01",
      departureTime: "08:00",
      classes: [
        { key: "economyInternational", price: 400, units: 20 },
        { key: "first", price: 1500, units: 2 },
      ],
    };
    const { status, body: reply } = await s.call("POST", "/tickets", { as: vendor, body });
    assert.equal(status, 201);
    assert.deepEqual([reply.ticket.classes[0].key, reply.ticket.price], ["first", 400]);
  });

  it("can't change once people have seats, but prices can", async () => {
    const ticket = await s.addTicket(vendor, train());
    assert.equal((await change(train(2), ticket)).status, 200);
    await ask(["A1"], { ticket, classKey: "train1Ac" });
    assert.equal((await change(train(1), ticket)).status, 409);
    assert.equal((await change({ classes: [train(2).classes[0]] }, ticket)).status, 409);
    const bus = { transportType: "bus", classes: [{ key: "busAc40", price: 9 }] };
    assert.equal((await change(bus, ticket)).status, 409);
    const dearer = train(2).classes.map((kind) => ({ ...kind, price: kind.price + 1 }));
    assert.equal((await change({ classes: dearer, title: "New" }, ticket)).status, 200);
    const saved = await s.db.tickets.findOne({ _id: ticket._id });
    assert.deepEqual([saved.price, saved.title, saved.classes.length], [10, "New", 2]);
  });

  it("are not sold after the vendor stops selling", async () => {
    assert.equal((await change({ isClosed: true })).status, 200);
    assert.equal(await free(), 0);
    assert.equal((await ask(["A1"])).status, 409);
    await change({ isClosed: false });
    assert.equal((await ask(["A1"])).status, 201);
  });

  it("are listed for the vendor's form", async () => {
    const { classes } = (await s.call("GET", "/tickets/classes")).body;
    const size = (mode, key) => classes[mode].find((kind) => kind.key === key).perUnit;
    assert.deepEqual(
      [size("bus", "busAc28"), size("bus", "busNonAc"), size("train", "train1"), size("plane", "economyInternational")],
      [28, 40, 48, 6],
    );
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
    assert.equal((await ask(["A1"], { ticket: left })).status, 409);
    const waiting = await s.addBooking(travellers[0], left);
    assert.equal((await answer("accept", waiting)).status, 409);
    assert.equal((await answer("reject", waiting)).status, 200);
    const accepted = await s.addBooking(travellers[0], left, { status: "accepted" });
    const body = { bookingId: accepted._id };
    const pay = await s.call("POST", "/payments/create-payment-intent", { as: travellers[0], body });
    assert.equal(pay.status, 409);
  });

  it("is open until the minute it leaves", async () => {
    assert.equal((await ask(["A1"], { ticket: await s.addTicket(vendor, at(3)) })).status, 201);
  });
});
