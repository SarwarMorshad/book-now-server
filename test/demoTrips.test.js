import assert from "node:assert/strict";
import { test } from "node:test";
import { demoTrips } from "../scripts/demo-trips.js";
import { hasLeft } from "../services/tickets.js";

test("the demo trips are complete, lie ahead and belong to a vendor, in summer and in winter", () => {
  const vendors = { "Blauwald Lines": "one@example.test", "Lindenweg Travel": "two@example.test" };
  for (const now of [new Date("2030-01-10T12:00:00Z"), new Date("2030-07-10T12:00:00Z")]) {
    const trips = demoTrips(vendors, now);
    assert.deepEqual([...new Set(trips.map((trip) => trip.transportType))], ["bus", "ferry", "train", "plane"]);
    for (const trip of trips) {
      assert.ok(trip.vendorEmail && trip.boardingPoints.length && !hasLeft(trip), trip.title);
    }
    // Local times stay the same all year, so journeys may not get longer or shorter.
    const flight = trips.find(({ toLocation }) => toLocation === "Athens");
    assert.equal(flight.durationMinutes, 170);
  }
});
