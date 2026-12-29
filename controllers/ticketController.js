import { getCollections, inTransaction } from "../config/db.js";
import { classGuide, planOf, sameSeats, withClasses } from "../services/classes.js";
import { withPlaces } from "../services/places.js";
import { otherDaysOf } from "../services/regularTrips.js";
import { cancelTrip } from "../services/refunds.js";
import { seatUseOf, withSeats } from "../services/seats.js";
import { PUBLIC_FIELDS, onSale, sameJourney } from "../services/tickets.js";
import { homeTrips, searchTrips, timetable } from "../services/tripSearch.js";
import { timetableSearch, tripSearch } from "../middleware/validate.js";
import { HttpError } from "../utils/httpError.js";

const NEWEST = { createdAt: -1 };
const SORTS = { "price-low": { price: 1 }, "price-high": { price: -1 }, date: { departureDate: 1 } };

const listOnSale = async ({ filter = {}, sort = NEWEST, limit = 0 } = {}) =>
  withSeats(
    await getCollections()
      .tickets.find({ ...(await onSale()), ...filter }, { projection: PUBLIC_FIELDS })
      .sort(sort)
      .limit(limit)
      .toArray(),
  );

/** Matches what was typed as plain text, so it cannot be a search pattern of its own. */
const contains = (value) => ({ $regex: value.slice(0, 100).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" });

/** One page of trips for a search. */
export const search = async (req, res) => {
  res.json({ success: true, ...(await searchTrips(tripSearch.parse(req.query))) });
};

export const getHomeTrips = async (req, res) => res.json({ success: true, ...(await homeTrips()) });

export const getTimetable = async (req, res) => {
  res.json({ success: true, ...(await timetable(timetableSearch.parse(req.query))) });
};

/** Every trip at once. Only for websites from before `search`; remove once the new one is live. */
export const getAllTickets = async (req, res) => {
  const { from, to, transportType, sort } = req.query;
  const filter = {};
  if (typeof from === "string" && from) filter.fromLocation = contains(from);
  if (typeof to === "string" && to) filter.toLocation = contains(to);
  if (typeof transportType === "string" && transportType) filter.transportType = transportType;
  const tickets = await listOnSale({ filter, sort: Object.hasOwn(SORTS, sort ?? "") ? SORTS[sort] : NEWEST });
  res.json({ success: true, count: tickets.length, tickets });
};

export const getLatestTickets = async (req, res) =>
  res.json({ success: true, tickets: await listOnSale({ limit: 8 }) });

export const getAdvertisedTickets = async (req, res) =>
  res.json({ success: true, tickets: await listOnSale({ filter: { isAdvertised: true }, limit: 6 }) });

export const getTicketById = async (req, res) => {
  const [ticket] = await listOnSale({ filter: { _id: req.ids.ticketId }, limit: 1 });
  if (!ticket) throw new HttpError(404, "This trip is not on sale.");
  res.json({ success: true, ticket });
};

/** The seat plan, for anyone. People choose seats before they log in. */
export const getSeatPlan = async (req, res) => {
  const ticket = await getCollections().tickets.findOne({ ...(await onSale()), _id: req.ids.ticketId });
  if (!ticket) throw new HttpError(404, "This trip is not on sale.");
  const { taken } = await seatUseOf(ticket._id);
  res.json({ success: true, classes: planOf(ticket), taken: [...taken] });
};

/** The days of a regular trip that can be booked. Empty for a trip that runs once. */
export const getOtherDays = async (req, res) => {
  const ticket = await getCollections().tickets.findOne({ ...(await onSale()), _id: req.ids.ticketId });
  if (!ticket) throw new HttpError(404, "This trip is not on sale.");
  res.json({ success: true, days: await otherDaysOf(ticket) });
};

// Vendor

export const getClassGuide = (req, res) => res.json({ success: true, classes: classGuide() });

const findOwnTicket = async ({ ids, user }) => {
  const ticket = await getCollections().tickets.findOne({ _id: ids.ticketId, vendorEmail: user.email });
  if (!ticket || ticket.verificationStatus === "removed") throw new HttpError(404, "We can't find this ticket.");
  if (ticket.verificationStatus === "rejected") throw new HttpError(400, "A rejected ticket can't be changed.");
  if (ticket.verificationStatus === "cancelled") throw new HttpError(409, "A cancelled trip can't be changed.");
  return ticket;
};

/** Trips that run once. The days of regular trips are in regularTripController. */
export const getVendorTickets = async (req, res) => {
  const own = { vendorEmail: req.user.email, regularId: { $exists: false } };
  const tickets = await getCollections().tickets.find(own).sort(NEWEST).toArray();
  res.json({ success: true, count: tickets.length, tickets: await withSeats(tickets) });
};

export const addTicket = async (req, res) => {
  const now = new Date();
  const ticket = {
    ...withPlaces(withClasses(req.body)),
    vendorName: req.user.name,
    vendorEmail: req.user.email,
    verificationStatus: "pending",
    isAdvertised: false,
    createdAt: now,
    updatedAt: now,
  };
  await getCollections().tickets.insertOne(ticket);
  res.status(201).json({ success: true, message: "Sent. An admin will check it soon.", ticket });
};

export const updateTicket = async (req, res) => {
  const { _id, regularId } = await findOwnTicket(req);
  if (regularId && Object.keys(req.body).some((field) => field !== "isClosed")) {
    throw new HttpError(400, "Change the regular trip instead of one of its days.");
  }
  const { tickets } = getCollections();
  const { ticket, recheck } = await inTransaction(async (session) => {
    // Nobody can request seats while this runs. See createBooking.
    const stillOn = { _id, verificationStatus: { $nin: ["cancelled", "removed"] } };
    const before = await tickets.findOneAndUpdate(stillOn, { $inc: { requestCount: 1 } }, { session });
    if (!before) throw new HttpError(404, "We can't find this ticket.");
    const after = withPlaces(withClasses({ ...before, ...req.body }));
    const moved = !sameJourney(before, after);
    if ((moved || !sameSeats(before, after)) && (await seatUseOf(_id, session)).bookings) {
      throw new HttpError(
        409,
        moved
          ? "People have booked seats, so you can't change the route, the times or where people board."
          : "People have booked seats, so you can't change the classes or the number of seats.",
      );
    }
    // An admin approved the old journey, not this one.
    const recheck = moved && before.verificationStatus === "approved";
    const { classes, price, fromCountry, toCountry, fromZone, toZone, needsPassport } = after;
    const worked = { classes, price, fromCountry, toCountry, fromZone, toZone, needsPassport };
    const changes = { ...req.body, ...worked, updatedAt: new Date() };
    if (recheck) Object.assign(changes, { verificationStatus: "pending", isAdvertised: false });
    return {
      ticket: await tickets.findOneAndUpdate({ _id }, { $set: changes }, { returnDocument: "after", session }),
      recheck,
    };
  });
  const message = recheck ? "Saved. An admin will check the trip before it goes back on sale." : "Changes saved";
  res.json({ success: true, message, ticket });
};

/** For a trip people have booked. Everyone who paid gets all of their money back. */
export const cancelVendorTrip = (stripe) => async (req, res) => {
  const ticket = await getCollections().tickets.findOne({ _id: req.ids.ticketId, vendorEmail: req.user.email });
  if (!ticket) throw new HttpError(404, "We can't find this ticket.");
  res.json({ success: true, ...(await cancelTrip(stripe, ticket, "vendor")) });
};

export const deleteTicket = async (req, res) => {
  const { _id, regularId } = await findOwnTicket(req);
  if (regularId) throw new HttpError(400, "Take this day off sale instead.");
  const { tickets } = getCollections();
  await inTransaction(async (session) => {
    // Nobody can book seats while this runs. See createBooking.
    await tickets.updateOne({ _id }, { $inc: { requestCount: 1 } }, { session });
    if ((await seatUseOf(_id, session)).bookings) {
      throw new HttpError(409, "People have booked seats, so you can't delete this trip. You can stop selling it.");
    }
    await tickets.deleteOne({ _id }, { session });
  });
  res.json({ success: true, message: "Ticket deleted" });
};
