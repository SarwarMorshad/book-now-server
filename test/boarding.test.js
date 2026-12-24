import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { startServer } from "./setup.js";

const HOUR = 3600000;
let s, user, vendor, ticket;
before(async () => {
  s = await startServer();
});
after(() => s.stop());
beforeEach(async () => {
  user = await s.addUser();
  vendor = await s.addUser({ role: "vendor" });
  ticket = await s.addTicket(vendor, leavingIn(2));
});

/** The departure fields of a trip that leaves this many hours from now, in Bangladesh time. */
const leavingIn = (hours) => {
  const [day, time] = new Date(Date.now() + (hours + 6) * HOUR).toISOString().split("T");
  return { departureDate: new Date(day), departureTime: time.slice(0, 5) };
};
const paid = (fields = {}, trip = ticket) =>
  s.addBooking(user, trip, { status: "paid", paidAt: new Date(), selectedSeats: ["A1"], ...fields });
const codeOf = async ({ _id }) => {
  const { body } = await s.call("GET", "/bookings/my-bookings", { as: user });
  return body.bookings.find((b) => b._id === _id.toString()).ticketCode;
};
const check = (code, as = vendor) => s.call("POST", "/bookings/check", { as, body: { code } });
const board = ({ _id }, as = vendor) => s.call("PATCH", `/bookings/${_id}/board`, { as });
const cancel = ({ _id }) => s.call("PATCH", `/bookings/${_id}/cancel-ticket`, { as: user, body: { refund: 0 } });
const stored = ({ _id }) => s.db.bookings.findOne({ _id });

describe("checking a ticket", () => {
  it("shows who it is for, and changes nothing", async () => {
    const booking = await paid();
    const { status, body } = await check(await codeOf(booking));
    assert.equal(status, 200);
    assert.equal(body.state, "ready");
    assert.equal(body.booking._id, booking._id.toString());
    assert.equal((await stored(booking)).boardedAt, undefined);
  });

  it("works with the booking number too, however it is typed", async () => {
    const ending = (await paid())._id.toString().slice(-8);
    for (const code of [`BN-${ending.toUpperCase()}`, ` bn${ending} `, ending]) {
      assert.equal((await check(code)).body.state, "ready", code);
    }
  });

  it("refuses a code that was made up or changed", async () => {
    const booking = await paid();
    const code = await codeOf(booking);
    const wrong = code.slice(0, -1) + (code.endsWith("A") ? "B" : "A");
    for (const made of [
      wrong,
      booking._id.toString(),
      `${booking._id}.`,
      `${booking._id}.${"é".repeat(22)}`,
      "hello",
    ]) {
      assert.equal((await check(made)).status, 404, made);
    }
    assert.equal((await check("")).status, 400);
    assert.equal((await check({ $ne: "" })).status, 400);
  });

  it("only works for the vendor who sold it", async () => {
    const booking = await paid();
    const code = await codeOf(booking);
    const rival = await s.addUser({ role: "vendor" });
    assert.equal((await check(code, rival)).status, 404);
    assert.equal((await check(booking._id.toString().slice(-8), rival)).status, 404);
    assert.equal((await board(booking, rival)).status, 404);
    assert.equal((await check(code, user)).status, 403);
    assert.equal((await board(booking, user)).status, 403);
    assert.equal((await stored(booking)).boardedAt, undefined);
  });

  it("gives the code to the traveller only, and only once paid", async () => {
    await paid();
    await s.addBooking(user, ticket, { selectedSeats: ["A2"] });
    const mine = (await s.call("GET", "/bookings/my-bookings", { as: user })).body.bookings;
    assert.deepEqual(mine.map((b) => Boolean(b.ticketCode)).sort(), [false, true]);
    const sold = (await s.call("GET", "/bookings/vendor", { as: vendor })).body.bookings;
    assert.equal(sold[0].ticketCode, undefined);
  });

  it("tells unpaid, cancelled, early and old tickets apart, and none of them can board", async () => {
    const early = await s.addTicket(vendor, leavingIn(13));
    const over = await s.addTicket(vendor, leavingIn(-13));
    const late = await s.addTicket(vendor, leavingIn(-11));
    const cases = [
      ["unpaid", await paid({ status: "held" })],
      ["unpaid", await paid({ status: "cancelled" })],
      ["cancelled", await paid({ status: "ticketCancelled" })],
      ["cancelled", await paid({ status: "refunded" })],
      ["early", await paid({}, early)],
      ["over", await paid({}, over)],
    ];
    for (const [state, booking] of cases) {
      assert.equal((await check(booking._id.toString().slice(-8))).body.state, state);
      assert.equal((await board(booking)).status, 409, state);
      assert.equal((await stored(booking)).boardedAt, undefined);
    }
    assert.equal((await board(await paid({}, late))).status, 200);
  });
});

describe("boarding", () => {
  it("works once, also for two presses at the same moment", async () => {
    const booking = await paid();
    const tries = await Promise.all([board(booking), board(booking), board(booking)]);
    assert.deepEqual(tries.map(({ status }) => status).sort(), [200, 409, 409]);
    const { body } = await check(await codeOf(booking));
    assert.equal(body.state, "used");
    assert.ok(body.booking.boardedAt);
  });

  it("ends the right to cancel", async () => {
    const booking = await paid();
    await board(booking);
    assert.equal((await cancel(booking)).status, 409);
    assert.equal((await stored(booking)).status, "paid");
    const { body } = await s.call("GET", "/bookings/my-bookings", { as: user });
    assert.equal(body.bookings[0].refundNow, null);
  });

  it("never happens together with cancelling", async () => {
    for (let i = 0; i < 8; i++) {
      const booking = await paid();
      const [on, off] = await Promise.all([board(booking), cancel(booking)]);
      assert.deepEqual([on.status, off.status].sort(), [200, 409]);
      const { status, boardedAt } = await stored(booking);
      assert.equal(status === "ticketCancelled", !boardedAt);
    }
  });
});
