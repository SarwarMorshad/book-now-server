import { createHmac, timingSafeEqual } from "node:crypto";
import { ObjectId } from "mongodb";
import { getCollections } from "../config/db.js";
import { HttpError } from "../utils/httpError.js";
import { withDetails } from "./bookings.js";
import { readPassports } from "./passports.js";
import { leavesAt } from "./tickets.js";

// Half a day each way: a late trip can still board, and yesterday's ticket does not work for today's bus.
const OPEN_FOR = 12 * 3600000;

// Booking ids can be guessed, so the code in a ticket's QR also carries proof that it came from us.
const proofOf = (bookingId) =>
  createHmac("sha256", process.env.JWT_SECRET).update(`ticket:${bookingId}`).digest("base64url").slice(0, 22);

export const ticketCode = ({ _id }) => `${_id}.${proofOf(_id)}`;

/** The booking a code stands for, among the vendor's own trips. A code is what the QR holds, or a booking number. */
const findBooking = async (vendor, code) => {
  const { bookings, tickets } = getCollections();
  const [, id, proof] = /^([0-9a-f]{24})\.([\w-]{22})$/.exec(code) ?? [];
  const [, ending] = /^(?:BN-?)?([0-9a-f]{8})$/i.exec(code) ?? [];
  const isOurs = id && timingSafeEqual(Buffer.from(proof), Buffer.from(proofOf(id)));
  if (!isOurs && !ending) throw new HttpError(404, "This is not a Book Now ticket.");

  const ticketIds = await tickets.distinct("_id", { vendorEmail: vendor.email });
  const which = isOurs
    ? { _id: new ObjectId(id) }
    : { $expr: { $eq: [{ $substrBytes: [{ $toString: "$_id" }, 16, 8] }, ending.toLowerCase()] } };
  const booking = await bookings.findOne({ ticketId: { $in: ticketIds }, ...which });
  if (!booking) throw new HttpError(404, "This ticket is not for one of your trips.");
  return booking;
};

/** What a vendor should do with a ticket: let people board only when it is "ready". */
const stateOf = ({ status, boardedAt }, ticket, now = new Date()) => {
  if (status === "ticketCancelled" || status === "refunded") return "cancelled";
  if (status !== "paid") return "unpaid";
  if (boardedAt) return "used";
  const sinceLeaving = now - leavesAt(ticket);
  if (sinceLeaving < -OPEN_FOR) return "early";
  return sinceLeaving > OPEN_FOR ? "over" : "ready";
};

export const checkTicket = async (vendor, code) => {
  const [booking] = await withDetails([await findBooking(vendor, code)]);
  const state = stateOf(booking, booking.ticket);
  // The only place that shows passport numbers: to the vendor, for people who will still travel.
  const passports = ["ready", "early"].includes(state) ? await readPassports(booking._id) : [];
  const passengers = booking.passengers?.map((person, i) => ({ ...person, passport: passports[i] }));
  return { booking: { ...booking, passengers }, state };
};

const REFUSED = {
  cancelled: "This ticket was cancelled.",
  unpaid: "This booking is not paid.",
  used: "This ticket was used already.",
  early: "This trip leaves more than 12 hours from now.",
  over: "This trip left more than 12 hours ago.",
};

/** Marks a ticket as used. It works once, and never together with cancelling. See cancelTicket. */
export const board = async (vendor, bookingId) => {
  const { bookings, tickets } = getCollections();
  const booking = await bookings.findOne({ _id: bookingId });
  const ticket = booking && (await tickets.findOne({ _id: booking.ticketId, vendorEmail: vendor.email }));
  if (!ticket) throw new HttpError(404, "This ticket is not for one of your trips.");
  const state = stateOf(booking, ticket);
  if (state !== "ready") throw new HttpError(409, REFUSED[state]);
  const now = new Date();
  const { matchedCount } = await bookings.updateOne(
    { _id: bookingId, status: "paid", boardedAt: null },
    { $set: { boardedAt: now, updatedAt: now } },
  );
  if (!matchedCount) throw new HttpError(409, "This ticket was used or cancelled a moment ago.");
};
