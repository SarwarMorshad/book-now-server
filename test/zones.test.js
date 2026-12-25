import assert from "node:assert/strict";
import { test } from "node:test";
import { withPlaces } from "../services/places.js";
import { leavesAt } from "../services/tickets.js";
import { momentOf } from "../utils/zones.js";

const utc = (...clock) =>
  momentOf(...clock)
    .toISOString()
    .slice(0, 16);
const trip = (fromLocation, toLocation, transportType = "plane") =>
  withPlaces({ fromLocation, toLocation, transportType });

test("a time is what clocks show in that city, in winter and in summer", () => {
  assert.equal(utc("2030-01-15", "09:00", "Europe/Berlin"), "2030-01-15T08:00");
  assert.equal(utc("2030-07-15", "09:00", "Europe/Berlin"), "2030-07-15T07:00");
  assert.equal(utc("2030-07-15", "00:30", "Europe/Athens"), "2030-07-14T21:30");
  assert.equal(utc("2030-07-15", "09:00", "Atlantic/Reykjavik"), "2030-07-15T09:00");
});

test("times around a clock change are right", () => {
  // Clocks go from 02:00 to 03:00 on 31 March 2030, and from 03:00 back to 02:00 on 27 October 2030.
  assert.equal(utc("2030-03-31", "01:59", "Europe/Berlin"), "2030-03-31T00:59");
  assert.equal(utc("2030-03-31", "03:00", "Europe/Berlin"), "2030-03-31T01:00");
  assert.equal(utc("2030-10-27", "01:30", "Europe/Berlin"), "2030-10-26T23:30");
  assert.equal(utc("2030-10-27", "03:00", "Europe/Berlin"), "2030-10-27T02:00");
  // 02:30 does not exist on that night in March. It counts as half an hour after 02:00.
  assert.equal(utc("2030-03-31", "02:30", "Europe/Berlin"), "2030-03-31T01:30");
});

test("a trip leaves by the clock of the city it leaves from", () => {
  const at = { departureDate: new Date("2030-07-01"), departureTime: "12:00" };
  assert.equal(leavesAt({ ...at, ...trip("London", "Berlin") }).toISOString(), "2030-07-01T11:00:00.000Z");
  assert.equal(leavesAt({ ...at, ...trip("Berlin", "London") }).toISOString(), "2030-07-01T10:00:00.000Z");
});

test("only flights through passport control need passport numbers", () => {
  assert.equal(trip("Berlin", "Munich").needsPassport, false);
  assert.equal(trip("Berlin", "Rome").needsPassport, false);
  assert.equal(trip("Berlin", "Zurich").needsPassport, false);
  assert.equal(trip("Berlin", "London").needsPassport, true);
  assert.equal(trip("London", "Edinburgh").needsPassport, false);
  assert.equal(trip("London", "Paris", "train").needsPassport, false);
});
