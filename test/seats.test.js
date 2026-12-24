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

const ask = (selectedSeats, { as = travellers[0], ticket = trip, classKey = ticket.classes[0].key, passport } = {}) =>
  s.call("POST", "/bookings", {
    as,
    body: {
      ticketId: ticket._id,
      classKey,
      selectedSeats,
      passengers: selectedSeats.map((seat) => ({ name: `Rider ${seat}`, passport })),
      phone: "+880 1711-000000",
    },
  });
const statuses = (replies) => replies.map(({ status }) => status).sort();
const shown = async (ticket = trip) => (await s.call("GET", `/tickets/${ticket._id}`)).body.ticket;
const free = async () => (await shown()).quantity;
const plan = async (ticket = trip) => (await s.call("GET", `/tickets/${ticket._id}/seats`)).body;
const change = (body, ticket = trip) => s.call("PATCH", `/tickets/${ticket._id}`, { as: vendor, body });
const letGo = (booking, as = travellers[0]) => s.call("PATCH", `/bookings/${booking._id}/cancel`, { as });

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

  it("are held for 15 minutes, and come back when let go or when the time runs out", async () => {
    const { booking } = (await ask(["A1", "A2", "A3"])).body;
    assert.ok(booking.secondsLeft > 890 && booking.secondsLeft <= 900, booking.secondsLeft);
    assert.equal((await ask(["A9"], { as: travellers[1] })).status, 201);
    assert.equal(await free(), 56);
    assert.deepEqual((await plan()).taken.sort(), ["A1", "A2", "A3", "A9"]);
    await letGo(booking);
    assert.equal(await free(), 59);
    const { booking: next } = (await ask(["A4"])).body;
    // Kept 2 minutes longer than people are told, for payments under way.
    const late = (ms) =>
      s.db.bookings.updateOne({ _id: new s.ObjectId(next._id) }, { $set: { holdUntil: new Date(Date.now() - ms) } });
    await late(60000);
    assert.equal(await free(), 58);
    const [mine] = (await s.call("GET", "/bookings/my-bookings", { as: travellers[0] })).body.bookings;
    assert.equal(mine.status, "expired");
    await late(180000);
    assert.equal(await free(), 59);
    assert.equal((await ask(["A4"], { as: travellers[2] })).status, 201);
  });

  it("wait for one unpaid booking per person on a trip", async () => {
    assert.equal((await ask(["A1"])).status, 201);
    const again = await ask(["A2"]);
    assert.equal(again.status, 409);
    assert.match(again.body.message, /waiting for payment/);
    assert.equal((await ask(["A2"], { ticket: await s.addTicket(vendor) })).status, 201);
  });

  it("stay taken once when paid", async () => {
    const { booking } = (await ask(["A1", "A2"])).body;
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
    assert.equal((await ask(["A2"], { ticket, classKey: "train2", as: travellers[1] })).status, 400);
    assert.equal((await ask(["C60"], { ticket, classKey: "train2", as: travellers[1] })).status, 201);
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

  it("need a passport number for each passenger on a flight abroad only", async () => {
    const abroad = await s.addTicket(vendor, {
      transportType: "plane",
      flightType: "international",
      classes: [{ key: "economyInternational", price: 400, units: 5 }],
    });
    assert.equal((await ask(["5A", "5B"], { ticket: abroad })).status, 400);
    assert.equal((await ask(["5A"], { ticket: abroad, passport: "a1" })).status, 400);
    const { booking } = (await ask(["5A", "5B"], { ticket: abroad, passport: "ab1234567" })).body;
    assert.deepEqual(booking.passengers[1], { name: "Rider 5B" });
    const { booking: home } = (await ask(["A1"], { passport: "AB1234567" })).body;
    assert.deepEqual(home.passengers, [{ name: "Rider A1" }]);
    assert.equal(await s.db.passports.countDocuments({ _id: new s.ObjectId(home._id) }), 0);
  });

  it("keep the boarding point someone chose", async () => {
    const boardingPoints = [
      { place: "Kalabagan", time: "07:00" },
      { place: "Sayedabad", time: "07:30" },
    ];
    const ticket = await s.addTicket(vendor, { boardingPoints });
    const book = (boardingPoint, as) =>
      s.call("POST", "/bookings", {
        as,
        body: {
          ticketId: ticket._id,
          classKey: "train2",
          selectedSeats: ["A1"],
          passengers: [{ name: "Rafi" }],
          phone: "01711000000",
          boardingPoint,
        },
      });
    assert.equal((await book(undefined, travellers[0])).status, 400);
    assert.equal((await book("Gabtoli", travellers[0])).status, 400);
    const { booking } = (await book("Sayedabad", travellers[0])).body;
    assert.deepEqual(booking.boardingPoint, boardingPoints[1]);
    const { booking: plain } = (await ask(["A2"], { as: travellers[1] })).body;
    assert.equal(plain.boardingPoint, undefined);
  });

  it("need an arrival time, and take a number and boarding points", async () => {
    const body = {
      title: "Night coach",
      fromLocation: "Dhaka",
      toLocation: "Sylhet",
      transportType: "bus",
      departureDate: "2030-05-01",
      departureTime: "22:00",
      classes: [{ key: "busNonAc", price: 9 }],
    };
    const add = (extra) => s.call("POST", "/tickets", { as: vendor, body: { ...body, ...extra } });
    assert.equal((await add({})).status, 400);
    assert.equal((await add({ durationMinutes: 5 })).status, 400);
    const points = [{ place: "Kalabagan", time: "22:00" }];
    assert.equal((await add({ durationMinutes: 400, boardingPoints: [...points, ...points] })).status, 400);
    const { status, body: reply } = await add({
      durationMinutes: 400,
      serviceNumber: " Coach 12 ",
      boardingPoints: points,
    });
    assert.equal(status, 201);
    assert.deepEqual(
      [reply.ticket.durationMinutes, reply.ticket.serviceNumber, reply.ticket.boardingPoints],
      [400, "Coach 12", points],
    );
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
      durationMinutes: 330,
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

  it("can't be booked or paid for", async () => {
    const left = await s.addTicket(vendor, at(-2));
    assert.equal((await ask(["A1"], { ticket: left })).status, 409);
    const held = await s.addBooking(travellers[0], left);
    const body = { bookingId: held._id };
    const pay = await s.call("POST", "/payments/create-payment-intent", { as: travellers[0], body });
    assert.equal(pay.status, 409);
  });

  it("is open until the minute it leaves", async () => {
    assert.equal((await ask(["A1"], { ticket: await s.addTicket(vendor, at(3)) })).status, 201);
  });
});
