import { ObjectId } from "mongodb";
import { getCollections } from "../config/db.js";
import { HttpError } from "../utils/httpError.js";
import { leavesAt } from "./tickets.js";

/*
 * A return trip is two bookings that are held, paid for and let go together. After that each one is a ticket of its
 * own. Both have a `pair`: its `_id`, which `leg` this one is, the `other` booking, the `total` that was paid
 * for both, and `isFree` once the other trip was cancelled for them, so this one can be given back for free.
 */

/** Ties two new bookings together. */
export const pairUp = (there, back) => {
  const pair = { _id: new ObjectId(), total: there.totalPrice + back.totalPrice };
  there.pair = { ...pair, leg: "there", other: back._id };
  back.pair = { ...pair, leg: "back", other: there._id };
};

/** The booking, or both of a return trip with the trip there first. */
export const legsOf = async (booking, session) => {
  if (!booking.pair) return [booking];
  const legs = await getCollections().bookings.find({ "pair._id": booking.pair._id }, { session }).toArray();
  return legs.sort((a) => (a.pair.leg === "there" ? -1 : 1));
};

/** A filter for the booking, and for a return trip both. */
export const sameOrder = ({ _id, pair }) => (pair ? { "pair._id": pair._id } : { _id });

/** Whether someone can take `there` first and then `back`. */
export const isInOrder = (there, back) => leavesAt(back) - leavesAt(there) >= (there.durationMinutes ?? 0) * 60000;

/** For someone who moves to another date: tells whether a trip still fits with the other half of the return trip. */
export const fitsPair = async ({ pair }, session) => {
  const { bookings, tickets } = getCollections();
  const other = pair && (await bookings.findOne({ _id: pair.other, status: "paid" }, { session }));
  const trip = other && (await tickets.findOne({ _id: other.ticketId }, { session }));
  if (!trip) return () => true;
  return (wanted) => (pair.leg === "there" ? isInOrder(wanted, trip) : isInOrder(trip, wanted));
};

export const checkOrder = (there, back) => {
  if (!isInOrder(there, back)) throw new HttpError(409, "Your trip back must leave after your trip there arrives.");
};
