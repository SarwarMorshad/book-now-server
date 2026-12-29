import { getCollections } from "../config/db.js";
import { HttpError } from "../utils/httpError.js";
import { dayAfter, momentOf } from "../utils/zones.js";

/** A filter for tickets anyone may see and book: approved, and not from a blocked vendor. */
export const onSale = async () => {
  const blocked = await getCollections().users.distinct("email", { isFraud: true });
  return { verificationStatus: "approved", isHidden: { $ne: true }, vendorEmail: { $nin: blocked } };
};

/** When a trip leaves. Its time is what clocks show in the city it leaves from. */
export const leavesAt = ({ departureDate, departureTime, fromZone }) =>
  momentOf(new Date(departureDate).toISOString().slice(0, 10), departureTime, fromZone);

/** How many minutes a trip takes that arrives at a time some `nights` later, each by the clocks of its own city. */
export const durationOf = ({ fromZone, toZone }, day, leaves, arrives, nights = 0) =>
  (momentOf(dayAfter(day, nights), arrives, toZone) - momentOf(day, leaves, fromZone)) / 60000;

export const hasLeft = (ticket) => leavesAt(ticket) <= new Date();

/** The boarding point someone chose, when the trip has any. Kept whole, so the ticket reads the same later. */
export const boardingFor = (ticket, place) => {
  const points = ticket.boardingPoints ?? [];
  if (!points.length) return {};
  const point = points.find((item) => item.place === place);
  if (!point) throw new HttpError(400, "Choose where you will board.");
  return { boardingPoint: point };
};

// What an admin approves and a traveller pays for.
const JOURNEY = [
  "fromLocation",
  "toLocation",
  "transportType",
  "departureDate",
  "departureTime",
  "durationMinutes",
  "boardingPoints",
];
// Older trips have no boarding points at all, which is the same as an empty list.
const asText = (value) => JSON.stringify(Array.isArray(value) && !value.length ? null : (value ?? null));

export const sameJourney = (a, b) => JOURNEY.every((field) => asText(a[field]) === asText(b[field]));

/** The public does not need these, the vendor's email address above all. */
export const PUBLIC_FIELDS = { vendorEmail: 0, isHidden: 0, requestCount: 0 };
