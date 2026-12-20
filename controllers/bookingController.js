import { getCollections, inTransaction } from "../config/db.js";
import { withDetails } from "../services/bookings.js";
import { checkChoice, seatCount, seatUseOf } from "../services/seats.js";
import { hasLeft, onSale } from "../services/tickets.js";
import { HttpError } from "../utils/httpError.js";

const NEWEST = { createdAt: -1 };

export const createBooking = async (req, res) => {
  const { ticketId, quantity, selectedSeats } = req.body;
  const { tickets, bookings } = getCollections();
  const now = new Date();
  const forSale = { ...(await onSale()), _id: ticketId };

  const booking = await inTransaction(async (session) => {
    // Changing the trip first makes requests for the same trip wait for each other, so two people can
    // never both get the last seat. It must be a real change: a counter always is, a time may not be.
    const ticket = await tickets.findOneAndUpdate(forSale, { $inc: { requestCount: 1 } }, { session });
    if (!ticket) throw new HttpError(404, "This trip is not on sale.");
    if (hasLeft(ticket)) throw new HttpError(409, "This trip has left.");
    checkChoice(ticket, await seatUseOf(ticketId, session), req.body);

    const request = {
      userId: req.user._id,
      ticketId,
      quantity,
      totalPrice: ticket.price * quantity,
      selectedSeats,
      status: "pending",
      createdAt: now,
      updatedAt: now,
    };
    await bookings.insertOne(request, { session });
    return request;
  });
  const [details] = await withDetails([booking], { forTraveller: true });
  res.status(201).json({ success: true, message: "Request sent to the vendor.", booking: details });
};

/** What the seat plan needs: how many seats to draw, and which are taken. */
export const getBookedSeats = async (req, res) => {
  const { ticketId } = req.ids;
  const ticket = await getCollections().tickets.findOne({ _id: ticketId });
  if (!ticket) throw new HttpError(404, "This trip is not on sale.");
  const use = await seatUseOf(ticketId);
  res.json({ success: true, seatCount: seatCount(ticket, use), bookedSeats: use.taken });
};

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
  if (status === "accepted" && hasLeft(ticket)) throw new HttpError(409, "This trip has left.");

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
