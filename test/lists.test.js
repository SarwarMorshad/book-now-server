import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { leavingIn, startServer } from "./setup.js";

let api;
let vendor;
before(async () => {
  api = await startServer();
});
after(() => api.stop());
beforeEach(async () => {
  for (const name of ["users", "tickets", "bookings", "limits"]) await api.db[name].deleteMany({});
  vendor = await api.addUser({ role: "vendor", name: "Blauwald Lines" });
});

const PLANE = { transportType: "plane", classes: [{ key: "economy", price: 90, units: 20 }], price: 90 };
const BUS = { transportType: "bus", classes: [{ key: "busStandard", price: 9, units: 1 }], price: 9 };

const get = async (path, as) => {
  const { status, body } = await api.call("GET", path, { as });
  assert.equal(status, 200, body.message);
  return body;
};
const search = (query = "") => get(`/tickets/search${query}`);
const routes = ({ trips }) => trips.map(({ fromLocation, toLocation }) => `${fromLocation}-${toLocation}`);
const many = (n, make) => Promise.all(Array.from({ length: n }, (_, i) => make(i)));

test("trips come in pages of 10, soonest first, and no page is repeated or missed", async () => {
  await many(23, (i) => api.addTicket(vendor, { ...leavingIn(24 * (30 - i)), price: 30 - i }));
  const pages = await Promise.all([1, 2, 3].map((page) => search(`?page=${page}`)));
  assert.deepEqual(
    pages.map(({ trips }) => trips.length),
    [10, 10, 3],
  );
  const days = pages.flatMap(({ trips }) => trips.map(({ departureDate }) => departureDate));
  assert.deepEqual(days, [...days].sort());
  assert.equal(new Set(pages.flatMap(({ trips }) => trips.map(({ _id }) => _id))).size, 23);
  assert.deepEqual([pages[0].total, pages[0].pages, pages[0].offer], [23, 3, { count: 23, price: 8 }]);
  assert.equal((await search("?page=99")).page, 3);
});

test("a search finds cities in any spelling, parts of a name, countries, days and ways to travel", async () => {
  await api.addTicket(vendor, { toLocation: "Málaga", toCountry: "Spain", ...PLANE });
  await api.addTicket(vendor, { fromLocation: "Frankfurt am Main", departureDate: new Date("2030-02-02") });
  assert.deepEqual(routes(await search("?to=malaga")), ["Berlin-Málaga"]);
  assert.deepEqual(routes(await search("?to=spain")), ["Berlin-Málaga"]);
  assert.deepEqual(routes(await search("?from=frankfurt")), ["Frankfurt am Main-Hamburg"]);
  assert.deepEqual(routes(await search("?on=2030-02-02")), ["Frankfurt am Main-Hamburg"]);
  assert.deepEqual(routes(await search("?by=plane")), ["Berlin-Málaga"]);
  assert.equal((await search("?from=nowhere")).total, 0);
});

test("odd addresses are taken as no filter, not as a search pattern or an error", async () => {
  await api.addTicket(vendor);
  for (const query of ["?page=-1", "?page=x", "?on=soon", "?by=rocket", "?sort=__proto__", "?from[$ne]=x"]) {
    assert.equal((await search(query)).total, 1, query);
  }
  assert.equal((await search("?from=.*")).total, 1);
});

test("sold-out trips are listed but do not count as an offer, and a class needs a free seat", async () => {
  const traveller = await api.addUser();
  const [cheap] = [await api.addTicket(vendor, { price: 5, classes: [{ key: "train2", price: 5, units: 1 }] })];
  await api.addTicket(vendor, { price: 20, classes: [{ key: "train2", price: 20, units: 1 }] });
  const plan = await get(`/tickets/${cheap._id}`);
  const seats = await get(`/tickets/${cheap._id}/seats`);
  const names = [...JSON.stringify(seats.classes).matchAll(/"([A-Z0-9-]+)"/g)].map(([, name]) => name);
  await api.addBooking(traveller, cheap, { status: "paid", selectedSeats: names });
  const result = await search(`?by=train&inClass=${encodeURIComponent(plan.ticket.classes[0].name)}&sort=cheapest`);
  assert.deepEqual([result.total, result.offer], [1, { count: 1, price: 20 }]);
  assert.deepEqual([(await search()).total, (await search()).offer.count], [2, 1]);
});

test("trips that left are shown only when nothing else fits, and hidden ones never", async () => {
  await api.addTicket(vendor, { ...leavingIn(-3), title: "Left" });
  await api.addTicket(vendor, { verificationStatus: "pending" });
  const nothing = await search();
  assert.deepEqual([nothing.total, nothing.gone.map(({ title }) => title), nothing.offer], [0, ["Left"], null]);
  assert.equal(nothing.gone[0].vendorEmail, undefined);
  await api.addTicket(vendor);
  assert.deepEqual((await search()).gone, []);
  await api.db.users.updateOne({ _id: vendor._id }, { $set: { isFraud: true } });
  assert.deepEqual([(await search()).total, (await search()).gone], [0, []]);
});

test("the home page gets the picked trips, or the next four, and an offer for each way to travel", async () => {
  await many(6, (i) => api.addTicket(vendor, { ...leavingIn(24 * (i + 1)), price: 10 + i }));
  await api.addTicket(vendor, BUS);
  const home = await get("/tickets/home");
  assert.equal(home.trips.length, 4);
  assert.deepEqual(home.offers, { train: { count: 6, price: 10 }, bus: { count: 1, price: 9 } });
  await api.db.tickets.updateOne({ price: 15 }, { $set: { isAdvertised: true } });
  assert.deepEqual(
    (await get("/tickets/home")).trips.map(({ price }) => price),
    [15],
  );
});

test("the timetable starts at the next departure and follows the city and day", async () => {
  await api.addTicket(vendor, { ...leavingIn(48), fromLocation: "Prague", fromZone: "Europe/Prague" });
  await api.addTicket(vendor);
  await api.addTicket(vendor, { departureTime: "07:00" });
  const first = await get("/tickets/timetable");
  assert.deepEqual([first.cities, first.from, first.trips.length], [["Berlin", "Prague"], "Prague", 1]);
  const berlin = await get("/tickets/timetable?from=Berlin");
  assert.deepEqual([berlin.day, berlin.trips.map((t) => t.departureTime)], ["2030-01-01", ["07:00", "09:30"]]);
  assert.deepEqual((await get("/tickets/timetable?from=Berlin&on=2030-05-05")).trips, []);
});

test("admins get pages of 20 with the trips to check first, and can search", async () => {
  const admin = await api.addUser({ role: "admin" });
  await api.addTicket(vendor, { verificationStatus: "pending", createdAt: new Date("2020-01-01"), title: "Old one" });
  await many(24, () => api.addTicket(vendor));
  const list = (query) => get(`/admin/tickets?page=1${query}`, admin);
  const all = await list("");
  assert.deepEqual([all.tickets.length, all.total, all.pages, all.waiting], [20, 25, 2, 1]);
  assert.equal(all.tickets[0].title, "Old one");
  assert.equal((await list("&show=pending")).total, 1);
  assert.equal((await list("&text=berlin+to+hamb")).total, 25);
  assert.equal((await list("&text=.*")).total, 0);
  assert.equal((await list("&show=home&text=blauwald")).total, 0);
  // Without a page: the whole list, for the website from before.
  assert.equal((await get("/admin/tickets", admin)).tickets.length, 25);
});

test("admins search people without seeing their login secrets", async () => {
  const admin = await api.addUser({ role: "admin", firebaseUid: "secret", name: "Ada" });
  const { users, total } = await get("/admin/users?page=1&text=ada", admin);
  assert.deepEqual([total, users[0].name, users[0].firebaseUid], [1, "Ada", undefined]);
  assert.equal((await get("/admin/users?page=1&show=vendor", admin)).total, 1);
});

test("admins find bookings by number, person, route and state", async () => {
  const admin = await api.addUser({ role: "admin" });
  const lena = await api.addUser({ name: "Lena Vogt" });
  const ticket = await api.addTicket(vendor);
  const paid = await api.addBooking(lena, ticket, { status: "paid", refund: { status: "waiting", amount: 1 } });
  await api.addBooking(await api.addUser(), await api.addTicket(vendor, { toLocation: "Munich" }), {
    holdUntil: new Date(Date.now() - 1000),
  });
  const list = (query) => get(`/admin/bookings?page=1${query}`, admin);
  const number = String(paid._id).slice(-8).toUpperCase();
  for (const query of [`&text=BN-${number}`, `&text=${number}`, "&text=lena", "&text=to+Hamburg", "&show=paid"]) {
    const found = await list(query);
    assert.deepEqual([found.total, found.bookings[0]._id], [1, String(paid._id)], query);
  }
  assert.deepEqual([(await list("&show=held")).total, (await list("&show=unpaid")).total], [0, 1]);
  assert.deepEqual([(await list("")).total, (await list("")).waitingRefunds], [2, 1]);
  assert.equal((await list("&text=vogt")).bookings[0].user.name, "Lena Vogt");
});

test("only admins get the admin lists", async () => {
  for (const path of ["tickets", "users", "bookings"]) {
    assert.equal((await api.call("GET", `/admin/${path}?page=1`, { as: vendor })).status, 403);
  }
});

test("tries are counted in the database, for each person and kind apart", async () => {
  const [one, two] = [await api.addUser(), await api.addUser()];
  const tryBooking = (as) => api.call("POST", "/bookings", { as, body: {} });
  const replies = await many(41, () => tryBooking(one));
  assert.equal(replies.filter(({ status }) => status === 429).length, 1);
  assert.equal((await tryBooking(two)).status, 400);
  const saved = await api.db.limits.find().toArray();
  assert.deepEqual(saved.map(({ count }) => count).sort(), [1, 41]);
  assert.ok(!JSON.stringify(saved).includes(String(one._id)));
  // Over when the time is, even if MongoDB has not deleted the count yet.
  await api.db.limits.updateMany({}, { $set: { resetAt: new Date(Date.now() - 1000) } });
  assert.equal((await tryBooking(one)).status, 400);
});

test("people can go on when the count can't be saved", async () => {
  await api.refuseSaving("limits", true);
  const { status } = await api.call("POST", "/bookings", { as: await api.addUser(), body: {} });
  await api.refuseSaving("limits", false);
  assert.equal(status, 400);
});
