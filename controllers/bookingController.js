import { getCollections } from "../config/db.js";
import { withDetails } from "../services/bookings.js";
import { onSale } from "../services/tickets.js";
import { HttpError } from "../utils/httpError.js";

const NEWEST = { createdAt: -1 };

const takenSeats = (ticketId) =>
  getCollections().bookings.distinct("selectedSeats", { ticketId, status: { $ne: "rejected" } });

/** Buses have numbered seats. For anything else only the number of seats counts. */
const checkSeats = async (ticket, { quantity, selectedSeats }) => {
  if (ticket.transportType !== "bus") return [];
  if (selectedSeats.length !== quantity) throw new HttpError(400, "Choose your seats on the map.");
  const taken = new Set((await takenSeats(ticket._id)).map(Number));
  const clash = selectedSeats.filter((seat) => taken.has(seat));
  if (clash.length) throw new HttpError(409, `Already taken: ${clash.join(", ")}. Choose other seats.`);
  return selectedSeats;
};

export const createBooking = async (req, res) => {
  const { ticketId, quantity } = req.body;
  const { tickets, bookings } = getCollections();
  const ticket = await tickets.findOne({ ...(await onSale()), _id: ticketId });
  if (!ticket) throw new HttpError(404, "This trip is not on sale.");
  if (ticket.quantity < quantity) throw new HttpError(409, "There are not enough seats left.");

  const now = new Date();
  const booking = {
    userId: req.user._id,
    ticketId,
    quantity,
    totalPrice: ticket.price * quantity,
    selectedSeats: await checkSeats(ticket, req.body),
    status: "pending",
    createdAt: now,
    updatedAt: now,
  };
  await bookings.insertOne(booking);
  const [details] = await withDetails([booking], { forTraveller: true });
  res.status(201).json({ success: true, message: "Request sent to the vendor.", booking: details });
};

export const getBookedSeats = async (req, res) =>
  res.json({ success: true, bookedSeats: await takenSeats(req.ids.ticketId) });

export const getUserBookings = async (req, res) => {
  const list = await getCollections().bookings.find({ userId: req.user._id }).sort(NEWEST).toArray();
  res.json({ success: true, bookings: await withDetails(list, { forTraveller: true }) });
};

/** For the traveller who made it, the vendor who sells it, and admins. Nobody else learns that it exists. */
export const getBookingById = async (req, res) => {
  const found = await getCollections().bookings.findOne({ _id: req.ids.bookingId });
  const { user } = req;
  const own = found?.userId.equals(user._id);
  const [booking] = found ? await withDetails([found], { forTraveller: own && user.role !== "admin" }) : [];
  const sells = user.role === "vendor" && booking?.ticket?.vendorEmail === user.email;
  if (!booking || !(own || sells || user.role === "admin")) throw new HttpError(404, "We can't find this booking.");
  res.json({ success: true, booking });
};

export const cancelBooking = async (req, res) => {
  const { bookings } = getCollections();
  const own = { _id: req.ids.bookingId, userId: req.user._id };
  const { deletedCount } = await bookings.deleteOne({ ...own, status: "pending" });
  if (!deletedCount) {
    if (await bookings.findOne(own)) {
      throw new HttpError(409, "The vendor has answered already, so this can't be cancelled.");
    }
    throw new HttpError(404, "We can't find this booking.");
  }
  res.json({ success: true, message: "Request cancelled" });
};

// Vendor

export const getVendorBookings = async (req, res) => {
  const { tickets, bookings } = getCollections();
  const ticketIds = await tickets.distinct("_id", { vendorEmail: req.user.email });
  const list = await bookings
    .find({ ticketId: { $in: ticketIds } })
    .sort(NEWEST)
    .toArray();
  res.json({ success: true, bookings: await withDetails(list) });
};

const answer = (status, message) => async (req, res) => {
  const { tickets, bookings } = getCollections();
  const _id = req.ids.bookingId;
  const booking = await bookings.findOne({ _id });
  const ticket = booking && (await tickets.findOne({ _id: booking.ticketId, vendorEmail: req.user.email }));
  if (!ticket) throw new HttpError(404, "We can't find this request.");

  const answered = await bookings.findOneAndUpdate(
    { _id, status: "pending" },
    { $set: { status, updatedAt: new Date() } },
    { returnDocument: "after" },
  );
  if (!answered) throw new HttpError(409, "This request is already answered or cancelled.");
  const [details] = await withDetails([answered]);
  res.json({ success: true, message, booking: details });
};

export const acceptBooking = answer("accepted", "Request accepted");
export const rejectBooking = answer("rejected", "Request declined");
