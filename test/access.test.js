import assert from "node:assert/strict";
import { after, before, describe, it, mock } from "node:test";
import { startServer } from "./setup.js";

let s, user, stranger, vendor, rival, admin;
before(async () => {
  s = await startServer();
  user = await s.addUser();
  stranger = await s.addUser();
  vendor = await s.addUser({ role: "vendor" });
  rival = await s.addUser({ role: "vendor" });
  admin = await s.addUser({ role: "admin" });
});
after(() => s.stop());

const NEW_TICKET = {
  title: "Morning bus",
  fromLocation: "Berlin",
  toLocation: "Munich",
  transportType: "bus",
  classes: [{ key: "busStandard", price: 10 }],
  departureDate: "2030-05-01",
  departureTime: "08:00",
  durationMinutes: 360,
  perks: ["AC"],
  imageUrl: "",
};

describe("bookings", () => {
  it("can be opened by the traveller, the vendor and an admin only", async () => {
    const booking = await s.addBooking(user, await s.addTicket(vendor));
    const open = async (as) => (await s.call("GET", `/bookings/${booking._id}`, { as })).status;
    assert.deepEqual(
      [await open(user), await open(vendor), await open(admin), await open(stranger), await open(rival)],
      [200, 200, 200, 404, 404],
    );
  });

  it("show a vendor the paid ones for their own trips, with the passengers", async () => {
    const ticket = await s.addTicket(vendor);
    const paid = await s.addBooking(user, ticket, { status: "paid", passengers: [{ name: "Rafi" }] });
    await s.addBooking(user, ticket);
    await s.addBooking(user, await s.addTicket(rival), { status: "paid" });
    const list = async (as) => (await s.call("GET", "/bookings/vendor", { as })).body.bookings;
    const [only, ...rest] = await list(vendor);
    assert.deepEqual(
      [only._id, only.passengers[0].name, only.phone, rest.length],
      [paid._id.toString(), "Rafi", "+49 151 23456789", 0],
    );
    assert.equal((await s.call("GET", "/bookings/vendor", { as: user })).status, 403);
  });

  it("take the price from the trip, not from the browser", async () => {
    const ticket = await s.addTicket(vendor);
    const reply = await s.call("POST", "/bookings", {
      as: user,
      body: {
        ticketId: ticket._id,
        classKey: "train2",
        selectedSeats: ["A1", "A2", "A3"],
        passengers: [{ name: "A" }, { name: "B" }, { name: "C" }],
        phone: "+49 151 23456789",
        totalPrice: 1,
        status: "paid",
      },
    });
    assert.equal(reply.status, 201);
    assert.deepEqual([reply.body.booking.totalPrice, reply.body.booking.status], [37.5, "held"]);
    assert.equal(reply.body.booking.ticket.vendorEmail, undefined);
  });

  it("reject seat numbers and amounts that make no sense", async () => {
    const trip = await s.addTicket(vendor);
    const book = ({ selectedSeats, ...body }, as = user) =>
      s.call("POST", "/bookings", {
        as,
        body: {
          ticketId: trip._id,
          classKey: "train2",
          selectedSeats,
          passengers: Array.isArray(selectedSeats) ? selectedSeats.map(() => ({ name: "Rafi" })) : [],
          phone: "+49 151 23456789",
          ...body,
        },
      });
    const bad = [
      {},
      { selectedSeats: [] },
      { selectedSeats: "A1" },
      { selectedSeats: [4] },
      { selectedSeats: ["A4", "A4"] },
      { selectedSeats: ["A61"] },
      { selectedSeats: ["B1"] },
      { selectedSeats: Array.from({ length: 11 }, (_, i) => `A${i + 1}`) },
      { selectedSeats: ["A1"], classKey: "train1" },
      { selectedSeats: ["A1"], classKey: { $ne: null } },
      { selectedSeats: ["A1"], ticketId: { $ne: null } },
      { selectedSeats: ["A1"], ticketId: "abc" },
      { selectedSeats: ["A1"], passengers: [] },
      { selectedSeats: ["A1"], passengers: [{ name: " " }] },
      { selectedSeats: ["A1"], passengers: [{ name: "A" }, { name: "B" }] },
      { selectedSeats: ["A1"], phone: "" },
      { selectedSeats: ["A1"], phone: "call me" },
    ];
    for (const body of bad) assert.equal((await book(body)).status, 400, JSON.stringify(body));
    assert.equal((await book({ selectedSeats: ["A4", "A5"] })).status, 201);
    assert.equal((await book({ selectedSeats: ["A5"] }, stranger)).status, 409);
  });
});

describe("tickets", () => {
  it("let a vendor change only their own fields", async () => {
    const ticket = await s.addTicket(vendor, { isHidden: true, verificationStatus: "pending" });
    const body = {
      title: "New name",
      isHidden: false,
      verificationStatus: "approved",
      isAdvertised: true,
      vendorEmail: rival.email,
      createdAt: 1,
      "perks.0": "x",
    };
    assert.equal((await s.call("PATCH", `/tickets/${ticket._id}`, { as: vendor, body })).status, 200);
    const saved = await s.db.tickets.findOne({ _id: ticket._id });
    assert.deepEqual(
      [saved.title, saved.isHidden, saved.verificationStatus, saved.isAdvertised, saved.vendorEmail, saved.perks],
      ["New name", true, "pending", false, vendor.email, []],
    );
    assert.deepEqual(saved.createdAt, ticket.createdAt);
  });

  it("can't be changed or deleted by someone else", async () => {
    const ticket = await s.addTicket(vendor);
    for (const [as, status] of [
      [rival, 404],
      [user, 403],
      [undefined, 401],
    ]) {
      assert.equal((await s.call("PATCH", `/tickets/${ticket._id}`, { as, body: { price: 1 } })).status, status);
      assert.equal((await s.call("DELETE", `/tickets/${ticket._id}`, { as })).status, status);
    }
  });

  it("are checked when added, and always wait for an admin", async () => {
    const add = (changes, as = vendor) => s.call("POST", "/tickets", { as, body: { ...NEW_TICKET, ...changes } });
    const added = await add({ verificationStatus: "approved", isAdvertised: true });
    assert.equal(added.status, 201);
    assert.deepEqual(
      [added.body.ticket.verificationStatus, added.body.ticket.isAdvertised, added.body.ticket.vendorName],
      ["pending", false, vendor.name],
    );
    for (const bad of [
      { classes: [] },
      { classes: [{ key: "busStandard", price: -1 }] },
      { classes: [{ key: "busStandard", price: "x" }] },
      {
        classes: [
          { key: "busStandard", price: 10 },
          { key: "busComfort", price: 20 },
        ],
      },
      { classes: [{ key: "train2", price: 10 }] },
      { classes: [{ key: "constructor", price: 10 }] },
      { transportType: "train", classes: [{ key: "train2", price: 10, units: 7 }] },
      { transportType: "train", classes: [{ key: "train2", price: 10, units: 0 }] },
      { transportType: "plane" },
      { fromLocation: "Dhaka" },
      { toLocation: "Berlin" },
      { toLocation: "munich" },
      { transportType: "rocket" },
      { departureTime: "25:00" },
      { departureDate: "soon" },
      { imageUrl: "javascript:1" },
      { title: "" },
    ]) {
      assert.equal((await add(bad)).status, 400, JSON.stringify(bad));
    }
  });

  it("are public only when approved and not hidden, without the vendor's email", async () => {
    const shown = await s.addTicket(vendor, { isAdvertised: true });
    const waiting = await s.addTicket(vendor, { verificationStatus: "pending" });
    const open = await s.call("GET", `/tickets/${shown._id}`);
    assert.equal(open.status, 200);
    assert.equal(open.body.ticket.vendorEmail, undefined);
    assert.equal((await s.call("GET", `/tickets/${waiting._id}`)).status, 404);
    assert.equal((await s.call("GET", "/tickets/not-an-id")).status, 404);
    assert.equal((await s.call("GET", "/tickets/search?from=(((")).status, 200);
    assert.equal((await s.call("GET", "/tickets/search?from[$ne]=x&sort=constructor")).status, 200);
  });
});

describe("admin", () => {
  it("is closed to everyone else", async () => {
    for (const path of ["/admin/users", "/admin/tickets", "/admin/bookings"]) {
      assert.equal((await s.call("GET", path, { as: user })).status, 403);
      assert.equal((await s.call("GET", path, { as: vendor })).status, 403);
      assert.equal((await s.call("GET", path, { as: admin })).status, 200);
    }
    const own = await s.call("PATCH", `/admin/users/${user._id}/role`, { as: user, body: { role: "admin" } });
    assert.equal(own.status, 403);
    assert.equal((await s.call("GET", `/users/${stranger._id}`, { as: user })).status, 404);
  });

  it("can't change their own role", async () => {
    assert.equal(
      (await s.call("PATCH", `/admin/users/${admin._id}/role`, { as: admin, body: { role: "user" } })).status,
      400,
    );
    assert.equal(
      (await s.call("PATCH", `/admin/users/${user._id}/role`, { as: admin, body: { role: "king" } })).status,
      400,
    );
  });

  it("lets only the super admin add and remove admins, and never be changed", async () => {
    const boss = await s.addUser({ role: "admin", isSuperAdmin: true });
    const person = await s.addUser();
    const set = async (as, who, role) =>
      (await s.call("PATCH", `/admin/users/${who._id}/role`, { as, body: { role, isSuperAdmin: true } })).status;
    assert.equal(await set(admin, person, "vendor"), 200);
    assert.equal(await set(admin, person, "admin"), 403);
    assert.equal(await set(boss, person, "admin"), 200);
    assert.equal(await set(admin, person, "user"), 403);
    assert.equal(await set(person, boss, "user"), 403);
    assert.equal(await set(boss, person, "user"), 200);
    const second = await s.addUser({ role: "admin", isSuperAdmin: true });
    assert.equal(await set(boss, second, "user"), 403);
    assert.equal(await set(boss, boss, "user"), 400);
    assert.equal((await s.db.users.findOne({ _id: person._id })).isSuperAdmin, undefined);
    const own = await s.call("PATCH", "/auth/update-profile", { as: admin, body: { name: "A", isSuperAdmin: true } });
    assert.equal(own.body.user.isSuperAdmin, false);
  });

  it("blocks a vendor at once, everywhere", async () => {
    const bad = await s.addUser({ role: "vendor" });
    const ticket = await s.addTicket(bad, { isAdvertised: true });
    assert.equal((await s.call("PATCH", `/admin/users/${bad._id}/fraud`, { as: admin })).status, 200);
    assert.equal((await s.call("POST", "/tickets", { as: bad, body: NEW_TICKET })).status, 403);
    assert.equal((await s.call("PATCH", `/tickets/${ticket._id}`, { as: bad, body: { title: "x" } })).status, 403);
    assert.equal((await s.call("GET", `/tickets/${ticket._id}`)).status, 404);
    assert.equal(
      (
        await s.call("POST", "/bookings", {
          as: user,
          body: {
            ticketId: ticket._id,
            classKey: "train2",
            selectedSeats: ["A1"],
            passengers: [{ name: "A" }],
            phone: "+49 151 23456789",
          },
        })
      ).status,
      404,
    );
    for (const path of ["/tickets/search", "/tickets/home", "/tickets/timetable"]) {
      const { body } = await s.call("GET", path);
      assert.ok(!body.trips.some((t) => t._id === ticket._id.toString()), path);
    }
    assert.equal((await s.call("PATCH", `/admin/users/${bad._id}/remove-fraud`, { as: admin })).status, 200);
    assert.equal((await s.call("GET", `/tickets/${ticket._id}`)).status, 200);
  });
});

describe("problems", () => {
  it("are told without inner details, and kept out of the log", async () => {
    const broken = await s.call("POST", "/auth/register-or-login", { body: '{"idToken": secret@example.com' });
    assert.equal(broken.status, 400);
    assert.ok(!JSON.stringify(broken.body).includes("secret@example.com"));

    const log = mock.method(console, "error", () => {});
    const find = mock.method(s.stripe.paymentIntents, "create", async () => {
      throw new Error("secret@example.com at mongodb://inside");
    });
    const booking = await s.addBooking(user, await s.addTicket(vendor));
    const reply = await s.call("POST", "/payments/create-payment-intent", {
      as: user,
      body: { bookingId: booking._id },
    });
    const logged = JSON.stringify(log.mock.calls.map((c) => c.arguments));
    log.mock.restore();
    find.mock.restore();
    assert.equal(reply.status, 500);
    assert.deepEqual(Object.keys(reply.body), ["success", "message"]);
    assert.ok(!JSON.stringify(reply.body).includes("inside"));
    assert.ok(logged.includes("create-payment-intent") && !logged.includes("secret@example.com"));
  });

  it("slow down someone who tries too often", async () => {
    const busy = await s.addUser();
    const tries = await Promise.all(
      Array.from({ length: 45 }, () => s.call("POST", "/bookings", { as: busy, body: {} })),
    );
    assert.equal(tries.filter((r) => r.status === 429).length, 5);
    assert.equal((await s.call("POST", "/bookings", { as: user, body: {} })).status, 400);
  });
});
