import { getCollections, inTransaction } from "../config/db.js";
import { checkOffer, seatUseOf, withFreeSeats } from "../services/seats.js";
import { PUBLIC_FIELDS, onSale } from "../services/tickets.js";
import { HttpError } from "../utils/httpError.js";

const NEWEST = { createdAt: -1 };
const SORTS = { "price-low": { price: 1 }, "price-high": { price: -1 }, date: { departureDate: 1 } };

const listOnSale = async ({ filter = {}, sort = NEWEST, limit = 0 } = {}) =>
  withFreeSeats(
    await getCollections()
      .tickets.find({ ...(await onSale()), ...filter }, { projection: PUBLIC_FIELDS })
      .sort(sort)
      .limit(limit)
      .toArray(),
  );

/** Matches what was typed as plain text, so it cannot be a search pattern of its own. */
const contains = (value) => ({ $regex: value.slice(0, 100).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" });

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

// Vendor

const findOwnTicket = async ({ ids, user }) => {
  const ticket = await getCollections().tickets.findOne({ _id: ids.ticketId, vendorEmail: user.email });
  if (!ticket) throw new HttpError(404, "We can't find this ticket.");
  if (ticket.verificationStatus === "rejected") throw new HttpError(400, "A rejected ticket can't be changed.");
  return ticket;
};

export const getVendorTickets = async (req, res) => {
  const tickets = await getCollections().tickets.find({ vendorEmail: req.user.email }).sort(NEWEST).toArray();
  res.json({ success: true, count: tickets.length, tickets });
};

export const addTicket = async (req, res) => {
  if (req.body.quantity < 1) throw new HttpError(400, "Enter the number of seats.");
  checkOffer(req.body);
  const now = new Date();
  const ticket = {
    ...req.body,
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

/** Keeps the promises made to people who already have seats on this trip. */
const checkChanges = (before, after, use) => {
  if (after.transportType !== before.transportType && use.held + use.sold) {
    throw new HttpError(409, "People have booked seats, so you can't change how they travel.");
  }
  if (after.quantity !== before.quantity || after.transportType !== before.transportType) checkOffer(after, use);
};

export const updateTicket = async (req, res) => {
  const { _id } = await findOwnTicket(req);
  const changes = { ...req.body, updatedAt: new Date() };
  const ticket = await inTransaction(async (session) => {
    const before = await getCollections().tickets.findOneAndUpdate({ _id }, { $set: changes }, { session });
    if (!before) throw new HttpError(404, "We can't find this ticket.");
    // An error here also undoes the change above.
    checkChanges(before, { ...before, ...changes }, await seatUseOf(_id, session));
    return { ...before, ...changes };
  });
  res.json({ success: true, message: "Changes saved", ticket });
};

export const deleteTicket = async (req, res) => {
  const ticket = await findOwnTicket(req);
  await getCollections().tickets.deleteOne({ _id: ticket._id });
  res.json({ success: true, message: "Ticket deleted" });
};
