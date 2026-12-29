import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { fillRegularTrips } from "../services/regularTrips.js";
import { dayAfter } from "../utils/zones.js";
import { startServer } from "./setup.js";

let s, vendor, admin, traveller;
before(async () => {
  s = await startServer();
});
after(() => s.stop());
beforeEach(async () => {
  for (const name of ["tickets", "regularTrips", "bookings", "limits"]) await s.db[name].deleteMany({});
  [vendor, admin, traveller] = await Promise.all([
    s.addUser({ role: "vendor" }),
    s.addUser({ role: "admin" }),
    s.addUser(),
  ]);
});

const EVERY_DAY = [1, 2, 3, 4, 5, 6, 7];
const today = () => new Date().toISOString().slice(0, 10);
const inDays = (days) => dayAfter(today(), days);
const weekday = (day) => new Date(day).getUTCDay() || 7;
const dayOf = ({ departureDate }) => new Date(departureDate).toISOString().slice(0, 10);

const FORM = {
  title: "Morning coach",
  fromLocation: "Berlin",
  toLocation: "Hamburg",
  transportType: "bus",
  classes: [{ key: "busStandard", price: 19, units: 1 }],
  departureTime: "08:00",
  arrivalTime: "11:15",
  days: EVERY_DAY,
  firstDay: inDays(2),
  boardingPoints: [{ place: "Berlin ZOB", time: "07:50" }],
};

const add = (fields, as = vendor) => s.call("POST", "/regular-trips", { as, body: { ...FORM, ...fields } });
const change = (regular, fields) =>
  s.call("PUT", `/regular-trips/${regular._id}`, { as: vendor, body: { ...FORM, ...fields } });
const stop = (regular) => s.call("PATCH", `/regular-trips/${regular._id}/stop`, { as: vendor });
const saved = ({ _id }) => s.db.regularTrips.findOne({ _id: new s.ObjectId(_id) });
const judge = async (verdict, regular, seen) =>
  s.call("PATCH", `/admin/regular-trips/${regular._id}/${verdict}`, {
    as: admin,
    body: { seen: seen ?? (await saved(regular)).updatedAt.toJSON() },
  });
/** A regular trip an admin has approved. */
const running = async (fields) => {
  const { body, status } = await add(fields);
  assert.equal(status, 201, body.message);
  assert.equal((await judge("approve", body.regular)).status, 200);
  return body.regular;
};
/** Its days as they are saved, in order. */
const daysOf = (regular, filter = {}) =>
  s.db.tickets
    .find({ regularId: new s.ObjectId(regular._id), ...filter })
    .sort({ departureDate: 1 })
    .toArray();
const onSale = (regular) => daysOf(regular, { verificationStatus: "approved", isClosed: false });
const book = (ticket, seats = ["A1"], as = traveller) =>
  s.call("POST", "/bookings", {
    as,
    body: {
      ticketId: ticket._id,
      classKey: ticket.classes[0].key,
      selectedSeats: seats,
      passengers: seats.map((seat) => ({ name: `Rider ${seat}` })),
      phone: "+49 151 23456789",
      boardingPoint: ticket.boardingPoints[0].place,
    },
  });
const bookAndPay = async (ticket) => {
  const reply = await book(ticket);
  assert.equal(reply.status, 201, reply.body.message);
  const _id = new s.ObjectId(reply.body.booking._id);
  await s.db.bookings.updateOne({ _id }, { $set: { status: "paid", paidAt: new Date() } });
  return _id;
};
const get = async (path, as) => {
  const { status, body } = await s.call("GET", path, { as });
  assert.equal(status, 200, body.message);
  return body;
};

describe("adding a regular trip", () => {
  it("puts nothing on sale until an admin approves it, then 8 weeks of days", async () => {
    const { regular } = (await add()).body;
    assert.equal(regular.verificationStatus, "pending");
    assert.equal((await daysOf(regular)).length, 0);
    assert.equal((await judge("approve", regular)).status, 200);
    const days = await onSale(regular);
    assert.equal(dayOf(days[0]), inDays(2));
    assert.equal(dayOf(days.at(-1)), inDays(56));
    assert.equal(days.length, 55);
    const { departureTime, durationMinutes, vendorEmail, fromZone } = days[0];
    assert.deepEqual(
      [departureTime, durationMinutes, vendorEmail, fromZone],
      ["08:00", 195, vendor.email, "Europe/Berlin"],
    );
  });

  it("runs only on its weekdays, from the first to the last day", async () => {
    const regular = await running({ days: [1, 5], firstDay: inDays(3), lastDay: inDays(30) });
    const days = (await onSale(regular)).map(dayOf);
    const expected = Array.from({ length: 28 }, (_, i) => inDays(3 + i)).filter((day) => [1, 5].includes(weekday(day)));
    assert.deepEqual(days, expected);
  });

  it("arrives at the same time by the clock in summer and in winter, and in another time zone", async () => {
    const regular = await running({ toLocation: "London", arrivalTime: "06:00", arrivalDays: 1 });
    const [day] = await onSale(regular);
    assert.equal(day.durationMinutes, 23 * 60);
  });

  it("refuses what can't run", async () => {
    const wrong = [
      { days: [] },
      { days: [0] },
      { days: [1, 1] },
      { days: ["1"] },
      { firstDay: "soon" },
      { firstDay: inDays(9), lastDay: inDays(5) },
      { firstDay: inDays(-9), lastDay: inDays(-5) },
      { firstDay: inDays(3), lastDay: inDays(3), days: [weekday(inDays(4))] },
      { arrivalTime: "07:00" },
      { arrivalTime: "08:05" },
      { arrivalDays: 9 },
      { toLocation: "Nowhere" },
      { classes: [{ key: "first", price: 9 }] },
    ];
    for (const fields of wrong) assert.equal((await add(fields)).status, 400, JSON.stringify(fields));
    assert.equal(await s.db.regularTrips.countDocuments(), 0);
  });

  it("is for vendors who are not blocked, and each sees only their own", async () => {
    const other = await s.addUser({ role: "vendor" });
    const blocked = await s.addUser({ role: "vendor", isFraud: true });
    assert.equal((await add({}, traveller)).status, 403);
    assert.equal((await add({}, blocked)).status, 403);
    assert.equal((await s.call("POST", "/regular-trips", { body: FORM })).status, 401);
    const regular = await running();
    assert.equal((await get("/regular-trips", other)).regularTrips.length, 0);
    const path = `/regular-trips/${regular._id}`;
    assert.equal((await s.call("GET", path, { as: other })).status, 404);
    assert.equal((await s.call("PUT", path, { as: other, body: FORM })).status, 404);
    assert.equal((await s.call("PATCH", `${path}/stop`, { as: other })).status, 404);
    assert.equal((await s.call("PATCH", `/admin${path}/approve`, { as: vendor, body: { seen: null } })).status, 403);
    assert.equal((await saved(regular)).verificationStatus, "approved");
  });
});

describe("new days", () => {
  it("go on sale by themselves, once, and old unbooked ones go", async () => {
    const regular = await running();
    const _id = new s.ObjectId(regular._id);
    // As if the last visitor came 3 days ago.
    await s.db.tickets.deleteMany({ departureDate: { $gt: new Date(inDays(53)) } });
    const [, second] = await onSale(regular);
    const booking = await bookAndPay(second);
    const [first] = await onSale(regular);
    const long = new Date(inDays(-20));
    await s.db.tickets.updateMany({ _id: { $in: [first._id, second._id] } }, { $set: { departureDate: long } });
    await s.db.regularTrips.updateOne({ _id }, { $set: { filledTo: inDays(53) } });
    await Promise.all([fillRegularTrips(), fillRegularTrips(), fillRegularTrips()]);
    const days = (await daysOf(regular)).map(dayOf);
    assert.deepEqual(days.slice(-4), [53, 54, 55, 56].map(inDays));
    assert.equal(days.filter((day) => day > inDays(50)).length, 6);
    assert.equal(await s.db.tickets.countDocuments({ _id: first._id }), 0);
    // Someone travelled on this one.
    assert.equal(await s.db.tickets.countDocuments({ _id: second._id }), 1);
    assert.ok(await s.db.bookings.findOne({ _id: booking }));
  });

  it("do not bring back a day that was taken off sale or cancelled", async () => {
    const regular = await running();
    const [closed, cancelled] = await onSale(regular);
    await s.call("PATCH", `/tickets/${closed._id}`, { as: vendor, body: { isClosed: true } });
    await s.call("PATCH", `/tickets/${cancelled._id}/cancel`, { as: vendor });
    assert.equal((await change(regular, { title: "New name" })).status, 200);
    const all = await daysOf(regular);
    assert.equal(all.length, 55);
    assert.deepEqual([all[0].isClosed, all[0].title], [true, "New name"]);
    assert.deepEqual([all[1].verificationStatus, all[1].title], ["cancelled", "Morning coach"]);
  });
});

describe("changing a regular trip", () => {
  it("a new price counts at once, also on booked days, and nobody who booked pays more", async () => {
    const regular = await running();
    const [day] = await onSale(regular);
    const booking = await bookAndPay(day);
    const reply = await change(regular, { classes: [{ key: "busStandard", price: 25, units: 1 }] });
    assert.equal(reply.body.message, "Changes saved");
    const days = await onSale(regular);
    assert.equal(days.length, 55);
    assert.ok(days.every(({ price, classes }) => price === 25 && classes[0].price === 25));
    assert.equal(String(days[0]._id), String(day._id));
    assert.equal((await s.db.bookings.findOne({ _id: booking })).totalPrice, 19);
  });

  it("another kind of bus leaves booked days as they are", async () => {
    const regular = await running();
    const [day] = await onSale(regular);
    await bookAndPay(day);
    await change(regular, { classes: [{ key: "busComfort", price: 30, units: 1 }] });
    const [booked, next] = await onSale(regular);
    assert.deepEqual([booked.classes[0].key, booked.price], ["busStandard", 19]);
    assert.deepEqual([next.classes[0].key, next.price], ["busComfort", 30]);
  });

  it("a new time waits for an admin, and booked days keep the old one", async () => {
    const regular = await running();
    const [day, free] = await onSale(regular);
    await bookAndPay(day);
    const late = { departureTime: "08:30", arrivalTime: "11:45" };
    assert.match((await change(regular, late)).body.message, /admin/);
    assert.equal((await saved(regular)).change.departureTime, "08:30");
    assert.ok((await onSale(regular)).every(({ departureTime }) => departureTime === "08:00"));

    assert.equal((await judge("approve", regular)).status, 200);
    const [booked, ...others] = await onSale(regular);
    assert.deepEqual([String(booked._id), booked.departureTime], [String(day._id), "08:00"]);
    assert.equal(others.length, 54);
    assert.ok(others.every(({ departureTime }) => departureTime === "08:30"));
    assert.equal((await saved(regular)).change, undefined);
    // Someone who still looks at the old page can't book the new time by mistake.
    assert.equal((await book(free)).status, 404);
  });

  it("a change an admin turns down leaves the trip on sale as it was", async () => {
    const regular = await running();
    await change(regular, { days: [1], title: "New name" });
    assert.equal((await judge("reject", regular)).status, 200);
    const { verificationStatus, days, change: left, title } = await saved(regular);
    assert.deepEqual([verificationStatus, days, left, title], ["approved", EVERY_DAY, undefined, "New name"]);
    assert.equal((await onSale(regular)).length, 55);
    assert.equal((await judge("approve", regular)).status, 409);
  });

  it("changing it back drops the change that waits", async () => {
    const regular = await running();
    await change(regular, { departureTime: "09:00" });
    assert.equal((await change(regular, {})).body.message, "Changes saved");
    assert.equal((await saved(regular)).change, undefined);
  });

  it("can't be approved in another version than the admin saw", async () => {
    const { regular } = (await add()).body;
    const seen = (await saved(regular)).updatedAt.toJSON();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await change(regular, { departureTime: "09:00" });
    assert.equal((await judge("approve", regular, seen)).status, 409);
    assert.equal((await judge("approve", regular)).status, 200);
    assert.equal((await onSale(regular))[0].departureTime, "09:00");
  });

  it("a weekday that goes takes its unbooked days away, but keeps a day an old booking names readable", async () => {
    const regular = await running();
    const [day] = await onSale(regular);
    const { booking } = (await book(day)).body;
    await s.call("PATCH", `/bookings/${booking._id}/cancel`, { as: traveller });
    await change(regular, { days: [weekday(dayOf(day)) === 1 ? 2 : 1] });
    await judge("approve", regular);
    assert.equal((await s.db.tickets.findOne({ _id: day._id })).verificationStatus, "removed");
    for (const path of ["", "/cancel"]) {
      const reply = await s.call("PATCH", `/tickets/${day._id}${path}`, { as: vendor, body: { isClosed: false } });
      assert.equal(reply.status, 404);
    }
    const { days } = await get(`/regular-trips/${regular._id}`, vendor);
    assert.ok(days.every((one) => dayOf(one) !== dayOf(day)));
    assert.equal((await get("/bookings/my-bookings", traveller)).bookings[0].ticket.title, "Morning coach");
  });

  it("one day can only be taken off sale or cancelled, not changed by itself", async () => {
    const [day] = await onSale(await running());
    for (const body of [{ title: "X" }, { departureTime: "10:00" }, { isClosed: true, title: "X" }]) {
      assert.equal((await s.call("PATCH", `/tickets/${day._id}`, { as: vendor, body })).status, 400);
    }
    assert.equal((await s.call("DELETE", `/tickets/${day._id}`, { as: vendor })).status, 400);
  });

  it("never loses a booking made at the same moment", async () => {
    const regular = await running();
    for (let round = 0; round < 5; round += 1) {
      const day = (await onSale(regular))[round];
      const fields = { departureTime: `09:0${round}` };
      await change(regular, fields);
      const [booked] = await Promise.all([book(day), judge("approve", regular)]);
      const now = await s.db.tickets.findOne({ _id: day._id });
      if (booked.status === 201) assert.equal(now?.verificationStatus, "approved");
      else assert.equal(booked.status, 404);
    }
  });
});

describe("stopping a regular trip", () => {
  it("takes unbooked days off sale, and booked days still run", async () => {
    const regular = await running();
    const day = (await onSale(regular))[4];
    await bookAndPay(day);
    assert.equal((await stop(regular)).status, 200);
    assert.deepEqual(
      (await daysOf(regular)).map(({ _id }) => String(_id)),
      [String(day._id)],
    );
    await s.db.regularTrips.updateOne({}, { $set: { filledTo: inDays(1) } });
    await fillRegularTrips();
    assert.equal((await daysOf(regular)).length, 1);
    assert.equal((await get("/regular-trips", vendor)).regularTrips.length, 1);
    assert.equal((await stop(regular)).status, 409);
    assert.equal((await change(regular, {})).status, 409);
    assert.equal((await judge("approve", regular)).status, 409);
  });

  it("leaves the vendor's list when its last booked day is cancelled", async () => {
    const regular = await running();
    const [day] = await onSale(regular);
    await bookAndPay(day);
    await stop(regular);
    await s.call("PATCH", `/tickets/${day._id}/cancel`, { as: vendor });
    assert.equal((await get("/regular-trips", vendor)).regularTrips.length, 0);
  });

  it("leaves the vendor's list when no day is left", async () => {
    const regular = await running();
    await stop(regular);
    assert.equal((await get("/regular-trips", vendor)).regularTrips.length, 0);
  });
});

describe("what people see", () => {
  it("travellers see it once in a list, on its day in a search, and all its days on its page", async () => {
    const regular = await running({ days: [1, 2, 3, 4, 5, 6] });
    const single = await s.addTicket(vendor);
    const list = await get("/tickets/search");
    assert.equal(list.total, 2);
    assert.deepEqual([list.trips[0].runsOn, list.trips[1].runsOn], [[1, 2, 3, 4, 5, 6], undefined]);
    assert.equal(list.trips[0].vendorEmail, undefined);
    const days = await onSale(regular);
    const onDay = await get(`/tickets/search?on=${dayOf(days[7])}`);
    assert.deepEqual([onDay.total, onDay.trips[0]._id], [1, String(days[7]._id)]);
    assert.equal((await get("/tickets/home")).offers.bus.count, 1);
    const shown = await get(`/tickets/${days[7]._id}/days`);
    assert.deepEqual(
      shown.days.map(({ _id }) => _id),
      days.map(({ _id }) => String(_id)),
    );
    assert.deepEqual((await get(`/tickets/${single._id}/days`)).days, []);
  });

  it("a full day or one off sale is not offered", async () => {
    const regular = await running();
    const [first, second, third] = await onSale(regular);
    await s.call("PATCH", `/tickets/${first._id}`, { as: vendor, body: { isClosed: true } });
    const seats = (await get(`/tickets/${second._id}/seats`)).classes[0].sections.flatMap(({ rows }) => rows.flat());
    await s.addBooking(traveller, second, { status: "paid", selectedSeats: seats.filter(Boolean) });
    assert.equal((await get("/tickets/search")).trips[0]._id, String(third._id));
    assert.equal((await get(`/tickets/search?on=${dayOf(first)}`)).total, 0);
    const { days } = await get(`/tickets/${third._id}/days`);
    assert.equal(days[0]._id, String(third._id));
  });

  it("a trip is found when it starts later, or when all its next days are full", async () => {
    const later = await running({ firstDay: inDays(30) });
    const search = await get("/tickets/search");
    assert.deepEqual([search.total, dayOf(search.trips[0])], [1, inDays(30)]);
    assert.equal((await get("/tickets/timetable")).day, inDays(30));

    await stop(later);
    const regular = await running();
    const days = await onSale(regular);
    const seats = (await get(`/tickets/${days[0]._id}/seats`)).classes[0].sections.flatMap(({ rows }) => rows.flat());
    const fill = (day) => s.addBooking(traveller, day, { status: "paid", selectedSeats: seats.filter(Boolean) });
    await Promise.all(days.slice(0, 20).map(fill));
    const next = await get("/tickets/search");
    assert.deepEqual([next.total, next.trips[0]._id, next.offer.count], [1, String(days[20]._id), 1]);
    assert.equal((await get("/tickets/home")).trips[0]._id, String(days[20]._id));
    const group = await get("/tickets/search?people=2&by=bus&inClass=Standard");
    assert.equal(group.trips[0]._id, String(days[20]._id));

    await Promise.all(days.slice(20).map(fill));
    const full = await get("/tickets/search");
    assert.deepEqual([full.total, full.trips[0]._id, full.offer], [1, String(days[0]._id), null]);
  });

  it("the days of a blocked vendor are hidden", async () => {
    const regular = await running();
    await s.call("PATCH", `/admin/users/${vendor._id}/fraud`, { as: admin });
    const [day] = await daysOf(regular);
    assert.equal((await get("/tickets/search")).total, 0);
    assert.equal((await s.call("GET", `/tickets/${day._id}/days`)).status, 404);
  });

  it("the vendor sees seats sold for each day, and single trips on their own list", async () => {
    const regular = await running();
    await s.addTicket(vendor);
    const [, day] = await onSale(regular);
    await bookAndPay(day);
    const [mine] = (await get("/regular-trips", vendor)).regularTrips;
    assert.deepEqual([mine.sold, mine.comingDays], [1, 55]);
    const one = await get(`/regular-trips/${regular._id}`, vendor);
    assert.deepEqual(
      one.days.slice(0, 3).map(({ sold, isBooked }) => [sold, isBooked]),
      [
        [0, false],
        [1, true],
        [0, false],
      ],
    );
    assert.equal((await get("/tickets/vendor/my-tickets", vendor)).tickets.length, 1);
  });

  it("the admin checks it once, also a change, first in the list", async () => {
    const regular = await running();
    await s.addTicket(vendor, { createdAt: new Date(Date.now() + 1000) });
    await s.addTicket(vendor, { verificationStatus: "pending", createdAt: new Date(0) });
    const list = (query = "") => get(`/admin/tickets?page=1${query}`, admin);
    assert.deepEqual([(await list()).total, (await list()).waiting], [3, 1]);
    assert.equal((await list("&show=regular")).total, 1);
    await change(regular, { departureTime: "09:00" });
    const now = await list();
    assert.deepEqual([now.waiting, now.tickets[0]._id], [2, regular._id]);
    assert.equal((await list("&show=pending")).total, 2);
    assert.equal((await list("&text=hamburg")).total, 3);
    await stop(regular);
    assert.deepEqual([(await list()).total, (await list()).waiting], [2, 1]);
  });

  it("the admin puts all of it on the home page as one trip", async () => {
    const regular = await running();
    const advertise = (path) => s.call("PATCH", `/admin/${path}/advertise`, { as: admin });
    assert.equal((await advertise(`regular-trips/${regular._id}`)).status, 200);
    await Promise.all(Array.from({ length: 5 }, () => s.addTicket(vendor, { isAdvertised: true })));
    assert.equal((await get("/tickets/home")).trips.length, 6);
    const extra = await s.addTicket(vendor);
    assert.equal((await advertise(`tickets/${extra._id}`)).status, 400);
    const [day] = await onSale(regular);
    assert.equal((await advertise(`tickets/${day._id}`)).status, 400);
    assert.equal((await advertise(`regular-trips/${regular._id}`)).body.isAdvertised, false);
  });
});

describe("one day of a regular trip", () => {
  it("can be cancelled with all money back while the other days keep running", async () => {
    const regular = await running();
    const [day] = await onSale(regular);
    const _id = await bookAndPay(day);
    assert.equal((await s.call("PATCH", `/tickets/${day._id}/cancel`, { as: vendor })).status, 200);
    assert.notEqual((await s.db.bookings.findOne({ _id })).status, "paid");
    assert.equal((await onSale(regular)).length, 54);
  });

  it("is a trip a booking can move to", async () => {
    const regular = await running();
    const _id = await bookAndPay((await onSale(regular))[5]);
    const { trips } = await get(`/bookings/${_id}/other-trips?classKey=busStandard`, traveller);
    assert.ok(trips.length > 1);
  });
});
