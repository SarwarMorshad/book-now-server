import { getCollections } from "../config/db.js";
import { withDetails } from "./bookings.js";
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

/** One page of a collection. `first` is a condition for what comes before everything else. */
const pageOf = async (collection, { filter, page, first = false, hide = [] }) => {
  const total = await collection.countDocuments(filter);
  const pages = Math.max(1, Math.ceil(total / PER_PAGE));
  const shown = Math.min(page, pages);
  const items = await collection
    .aggregate([
      { $match: filter },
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
};

/** Trips for the admin, those that wait to be checked first. `waiting` counts them all. */
export const ticketPage = async ({ show, text, page }) => {
  const { tickets } = getCollections();
  const filter = both(
    TICKETS[show],
    text && contains(text, ...ROUTE, " ", "$title", " ", "$vendorName", " ", "$vendorEmail"),
  );
  const [{ items, ...rest }, waiting] = await Promise.all([
    pageOf(tickets, { filter, page, first: { $eq: ["$verificationStatus", "pending"] } }),
    tickets.countDocuments(TICKETS.pending),
  ]);
  return { ...rest, tickets: await withSeats(items), waiting };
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

const WAITING_REFUND = { "refund.status": "waiting" };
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
