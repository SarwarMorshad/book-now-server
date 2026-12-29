import { getCollections } from "../config/db.js";
import { withDetails } from "./bookings.js";
import { WAITING_REFUND } from "./ledger.js";
import { HttpError } from "../utils/httpError.js";
import { withSeats } from "./seats.js";

const PER_PAGE = 20;
const NEWEST = { createdAt: -1, _id: -1 };

/** Finds typed text anywhere in these fields put together. It is plain text, never a search pattern. */
const contains = (text, ...parts) => ({
  $expr: {
    $regexMatch: {
      input: { $concat: parts.map((part) => (part.startsWith("$") ? { $ifNull: [part, ""] } : part)) },
      regex: { $literal: text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") },
      options: "i",
    },
  },
});
const ROUTE = ["$fromLocation", " to ", "$toLocation"];

/**
 * One page of a collection, mixed with another one if there is an `also` ({ collection, filter }).
 * `first` is a condition for what comes before everything else.
 */
const pageOf = async (collection, { filter, page, first = false, hide = [], also }) => {
  const counts = [collection.countDocuments(filter), also?.collection.countDocuments(also.filter) ?? 0];
  const total = (await Promise.all(counts)).reduce((sum, count) => sum + count);
  const pages = Math.max(1, Math.ceil(total / PER_PAGE));
  const shown = Math.min(page, pages);
  const items = await collection
    .aggregate([
      { $match: filter },
      ...(also ? [{ $unionWith: { coll: also.collection.collectionName, pipeline: [{ $match: also.filter }] } }] : []),
      { $set: { isFirst: first } },
      { $sort: { isFirst: -1, ...NEWEST } },
      { $skip: (shown - 1) * PER_PAGE },
      { $limit: PER_PAGE },
      { $unset: ["isFirst", ...hide] },
    ])
    .toArray();
  return { items, total, page: shown, pages };
};

const both = (...filters) => ({ $and: [{}, ...filters.filter(Boolean)] });

const TICKETS = {
  pending: { verificationStatus: "pending" },
  approved: { verificationStatus: "approved" },
  rejected: { verificationStatus: "rejected" },
  cancelled: { verificationStatus: "cancelled" },
  home: { isAdvertised: true },
  regular: { $expr: false },
};
const WAITING_REGULAR = { $or: [{ verificationStatus: "pending" }, { change: { $exists: true } }] };
const REGULAR = { ...TICKETS, pending: WAITING_REGULAR, regular: {} };
/** Trips that run once. A regular trip is one line in the list, not one for each day. */
const RUNS_ONCE = { regularId: { $exists: false } };

const MAX_ON_HOME = 6;
export const checkRoomOnHome = async () => {
  const { tickets, regularTrips } = getCollections();
  const [single, regular] = await Promise.all([
    tickets.countDocuments({ ...TICKETS.home, ...RUNS_ONCE }),
    regularTrips.countDocuments(TICKETS.home),
  ]);
  if (single + regular >= MAX_ON_HOME) {
    throw new HttpError(400, `The home page can show ${MAX_ON_HOME} tickets at most.`);
  }
};

/** Trips and regular trips for the admin, those that wait to be checked first. `waiting` counts them all. */
export const ticketPage = async ({ show, text, page }) => {
  const { tickets, regularTrips } = getCollections();
  const words = text && contains(text, ...ROUTE, " ", "$title", " ", "$vendorName", " ", "$vendorEmail");
  const filter = both(RUNS_ONCE, TICKETS[show], words);
  // Stopped by their vendors, so there is nothing to do with them.
  const also = {
    collection: regularTrips,
    filter: both({ verificationStatus: { $ne: "stopped" } }, REGULAR[show], words),
  };
  const isWaiting = { $or: [{ $eq: ["$verificationStatus", "pending"] }, { $ne: [{ $type: "$change" }, "missing"] }] };
  const [{ items, ...rest }, single, regular] = await Promise.all([
    pageOf(tickets, { filter, page, first: isWaiting, also }),
    tickets.countDocuments({ ...TICKETS.pending, ...RUNS_ONCE }),
    regularTrips.countDocuments(WAITING_REGULAR),
  ]);
  return { ...rest, tickets: await withSeats(items), waiting: single + regular };
};

const PEOPLE = {
  user: { role: "user" },
  vendor: { role: "vendor" },
  admin: { role: "admin" },
  blocked: { isFraud: true },
};

export const peoplePage = async ({ show, text, page }) => {
  const filter = both(PEOPLE[show], text && contains(text, "$name", " ", "$email"));
  const { items, ...rest } = await pageOf(getCollections().users, {
    filter,
    page,
    hide: ["firebaseUid", "sessionVersion"],
  });
  return { ...rest, users: items };
};

/** Seats whose time to pay ran out are still stored as held. */
const bookingFilter = (show) =>
  ({
    held: { status: "held", holdUntil: { $gt: new Date() } },
    paid: { status: "paid" },
    refunded: { status: { $in: ["ticketCancelled", "refunded"] } },
    waiting: WAITING_REFUND,
    unpaid: { $or: [{ status: "cancelled" }, { status: "held", holdUntil: { $lte: new Date() } }] },
  })[show];

/** Bookings with this number, or of these people, trips or vendors. */
const bookingsWith = async (text) => {
  const { users, tickets } = getCollections();
  const [people, trips] = await Promise.all([
    users.distinct("_id", contains(text, "$name", " ", "$email")),
    tickets.distinct("_id", contains(text, ...ROUTE, " ", "$vendorName")),
  ]);
  // "BN-1A2B3C4D" is the end of the id, as people see it.
  const typed = text.replace(/^BN-?/i, "").toLowerCase();
  const number = { $substrCP: [{ $toString: "$_id" }, 16, 8] };
  return {
    $or: [
      { userId: { $in: people } },
      { ticketId: { $in: trips } },
      { $expr: { $gte: [{ $indexOfCP: [number, { $literal: typed }] }, 0] } },
    ],
  };
};

/** Bookings for the admin. `waitingRefunds` counts the refunds that Stripe did not take yet. */
export const bookingPage = async ({ show, text, page }) => {
  const { bookings } = getCollections();
  const filter = both(bookingFilter(show), text && (await bookingsWith(text)));
  const [{ items, ...rest }, waitingRefunds] = await Promise.all([
    pageOf(bookings, { filter, page }),
    bookings.countDocuments(WAITING_REFUND),
  ]);
  return { ...rest, bookings: await withDetails(items), waitingRefunds };
};
