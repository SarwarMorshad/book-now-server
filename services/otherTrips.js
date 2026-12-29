import { getCollections } from "../config/db.js";
import { HttpError } from "../utils/httpError.js";
import { DAY } from "./changeRules.js";
import { withSeats } from "./seats.js";
import { leavesAt, onSale, PUBLIC_FIELDS } from "./tickets.js";

const PER_PAGE = 6;

/** A filter for the trips a ticket can be moved to: the same company and way to travel, between the same cities. */
const sameRoute = async ({ fromLocation, toLocation, transportType, vendorEmail }) => ({
  $and: [await onSale(), { fromLocation, toLocation, transportType, vendorEmail }],
});
const isEarlyEnough = (trip) => leavesAt(trip) - Date.now() > DAY;

/** What people need to know about a trip after a booking has moved away from it. */
export const timesOf = ({ departureDate, departureTime, durationMinutes, fromZone, toZone }) => ({
  departureDate,
  departureTime,
  durationMinutes,
  fromZone,
  toZone,
});

/** The other trips with this class that `fits` says yes to, soonest first. `hasMore` says whether another page follows. */
export const otherTrips = async (ticket, { classKey, page, fits }) => {
  const found = await getCollections()
    .tickets.find(
      {
        ...(await sameRoute(ticket)),
        _id: { $ne: ticket._id },
        "classes.key": classKey,
        isClosed: { $ne: true },
        // A departure day is stored as midnight UTC, so the exact time is checked below.
        departureDate: { $gte: new Date(Date.now() - DAY) },
      },
      { projection: PUBLIC_FIELDS },
    )
    .toArray();
  const trips = found.filter((trip) => isEarlyEnough(trip) && fits(trip)).sort((a, b) => leavesAt(a) - leavesAt(b));
  const end = page * PER_PAGE;
  return { trips: await withSeats(trips.slice(end - PER_PAGE, end)), hasMore: trips.length > end };
};

/** The trip someone wants to move to. Later requests for it wait, as in lockTrip. */
export const lockOtherTrip = async (ticket, _id, session) => {
  const trip = await getCollections().tickets.findOneAndUpdate(
    { ...(await sameRoute(ticket)), _id },
    { $inc: { requestCount: 1 } },
    { session },
  );
  if (!trip || !isEarlyEnough(trip)) throw new HttpError(409, "You can't move to this trip any more. Choose another.");
  return trip;
};
