import assert from "node:assert/strict";
import { test } from "node:test";
import { demoTrips, demoTripsBack } from "../scripts/demo-trips.js";
import { hasLeft, leavesAt } from "../services/tickets.js";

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

test("every demo trip on sale has a trip back that leaves after it arrives", () => {
  const vendors = { "Blauwald Lines": "one@example.test", "Lindenweg Travel": "two@example.test" };
  const now = new Date("2030-01-10T12:00:00Z");
  const back = demoTripsBack(vendors, now);
  const there = demoTrips(vendors, now).slice(0, -back.length);
  for (const trip of there.filter(({ verificationStatus }) => verificationStatus === "approved")) {
    const arrives = +leavesAt(trip) + trip.durationMinutes * 60000;
    const fits = back.filter(
      (other) =>
        other.fromLocation === trip.toLocation &&
        other.toLocation === trip.fromLocation &&
        other.transportType === trip.transportType &&
        +leavesAt(other) > arrives,
    );
    assert.ok(fits.length, trip.title);
    assert.ok(fits.some((other) => other.durationMinutes === trip.durationMinutes && other.price === trip.price));
  }
});
