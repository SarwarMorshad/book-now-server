import { getCollections } from "../config/db.js";
import { findIntent, openIntent, paysFor, recordPayment } from "../services/payments.js";
import { hasLeft, onSale } from "../services/tickets.js";
import { HttpError } from "../utils/httpError.js";

const findOwnBooking = async ({ body, user }) => {
  const booking = await getCollections().bookings.findOne({ _id: body.bookingId, userId: user._id });
  if (!booking) throw new HttpError(404, "We can't find this booking.");
  return booking;
};

export const createPaymentIntent = (stripe) => async (req, res) => {
  const booking = await findOwnBooking(req);
  if (booking.status === "paid") throw new HttpError(409, "This booking is already paid.");
  if (booking.status !== "accepted") throw new HttpError(409, "The vendor has not accepted this booking.");

  const intent = await openIntent(stripe, booking);
  // The card was charged earlier, but the browser closed before telling us.
  if (paysFor(intent, booking)) {
    await recordPayment(booking, intent);
    throw new HttpError(409, "This booking is already paid. Your ticket is in My bookings.");
  }
  const ticket = await getCollections().tickets.findOne({ ...(await onSale()), _id: booking.ticketId });
  if (!ticket) throw new HttpError(409, "This trip is no longer on sale, so you can't pay for it.");
  if (hasLeft(ticket)) throw new HttpError(409, "This trip has left, so you can't pay for it.");
  res.json({ success: true, clientSecret: intent.client_secret });
};

/** The browser says a payment is done. We believe Stripe, not the browser. */
export const confirmPayment = (stripe) => async (req, res) => {
  const booking = await findOwnBooking(req);
  const { paymentIntentId } = req.body;
  if (booking.status !== "paid" || booking.paymentIntentId !== paymentIntentId) {
    const intent = await findIntent(stripe, paymentIntentId);
    if (!paysFor(intent, booking)) throw new HttpError(400, "Stripe has no finished payment for this booking.");
    await recordPayment(booking, intent);
  }
  res.json({ success: true, message: "Payment recorded" });
};

export const getUserTransactions = async (req, res) => {
  const { transactions, tickets, bookings } = getCollections();
  const list = await transactions.find({ userId: req.user._id }).sort({ createdAt: -1 }).toArray();
  // Older records were saved without the name of the ticket.
  for (const item of list.filter(({ ticketTitle }) => !ticketTitle || ticketTitle === "Unknown Ticket")) {
    const booking = await bookings.findOne({ _id: item.bookingId });
    const ticket = booking && (await tickets.findOne({ _id: booking.ticketId }));
    item.ticketTitle = ticket?.title ?? "N/A";
  }
  res.json({ success: true, transactions: list });
};
