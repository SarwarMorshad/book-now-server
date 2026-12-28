import { getCollections } from "../config/db.js";
import { withDetails } from "../services/bookings.js";
import { confirmChange, payForChange, startChange, stopChange } from "../services/changes.js";
import { hasLeft } from "../services/tickets.js";
import { HttpError } from "../utils/httpError.js";

const ownBooking = async ({ ids, user }) => {
  const booking = await getCollections().bookings.findOne({ _id: ids.bookingId, userId: user._id });
  if (!booking) throw new HttpError(404, "We can't find this booking.");
  return booking;
};

export const start = (stripe) => async (req, res) => {
  const changed = await startChange(stripe, await ownBooking(req), req.body);
  const [booking] = await withDetails([changed], { forTraveller: true });
  res.status(201).json({ success: true, booking });
};

export const pay = (stripe) => async (req, res) => {
  res.json({ success: true, clientSecret: await payForChange(stripe, await ownBooking(req)) });
};

export const confirm = (stripe) => async (req, res) => {
  await confirmChange(stripe, await ownBooking(req), req.body.paymentIntentId);
  res.json({ success: true, message: "Booking changed" });
};

export const stop = (stripe) => async (req, res) => {
  await stopChange(stripe, await ownBooking(req));
  res.json({ success: true, message: "Nothing was changed" });
};

/** Free, and possible until the trip leaves: the vendor must be able to call people. */
export const changePhone = async (req, res) => {
  const { bookings, tickets } = getCollections();
  const booking = await ownBooking(req);
  const ticket = await tickets.findOne({ _id: booking.ticketId });
  if (booking.status !== "paid" || booking.boardedAt || !ticket || hasLeft(ticket)) {
    throw new HttpError(409, "The phone number can be changed on a paid ticket, until the trip leaves.");
  }
  await bookings.updateOne({ _id: booking._id }, { $set: { phone: req.body.phone, updatedAt: new Date() } });
  res.json({ success: true, message: "Phone number changed" });
};
