import { getCollections } from "../config/db.js";
import { dueFor, moneyBack } from "../services/ledger.js";
import { legsOf } from "../services/pairs.js";
import { findIntent, openIntent, paysFor, recordPayment } from "../services/payments.js";
import { hasLeft } from "../services/tickets.js";
import { HttpError } from "../utils/httpError.js";

const findOwnBooking = async ({ body, user }) => {
  const booking = await getCollections().bookings.findOne({ _id: body.bookingId, userId: user._id });
  if (!booking) throw new HttpError(404, "We can't find this booking.");
  return booking;
};

const CANT_PAY = {
  paid: "This booking is already paid.",
  cancelled: "You let these seats go. Choose your seats again.",
  ticketCancelled: "This ticket was cancelled. Choose your seats again.",
  refunded: "This payment was refunded. Choose your seats again.",
};

export const createPaymentIntent = (stripe) => async (req, res) => {
  const booking = await findOwnBooking(req);
  if (booking.status !== "held") {
    throw new HttpError(409, CANT_PAY[booking.status] ?? "These seats can't be paid for. Choose your seats again.");
  }
  const intent = await openIntent(stripe, booking);
  // The card was charged earlier, but the browser closed before telling us.
  if (paysFor(intent, booking)) {
    await recordPayment(stripe, booking, intent);
    throw new HttpError(409, "This booking is already paid. Your ticket is in My bookings.");
  }
  if (booking.holdUntil <= new Date()) throw new HttpError(409, "Your time to pay ran out. Choose your seats again.");
  for (const { ticketId } of await legsOf(booking)) {
    const ticket = await getCollections().tickets.findOne({ _id: ticketId });
    if (ticket?.verificationStatus === "cancelled") throw new HttpError(409, "This trip was cancelled.");
    if (!ticket || hasLeft(ticket)) throw new HttpError(409, "This trip has left, so you can't pay for it.");
  }
  res.json({ success: true, clientSecret: intent.client_secret });
};

/** The browser says a payment is done. We believe Stripe, not the browser. */
export const confirmPayment = (stripe) => async (req, res) => {
  const booking = await findOwnBooking(req);
  const { paymentIntentId } = req.body;
  if (booking.status !== "paid" || booking.paymentIntentId !== paymentIntentId) {
    const intent = await findIntent(stripe, paymentIntentId);
    if (!paysFor(intent, booking)) throw new HttpError(400, "Stripe has no finished payment for this booking.");
    await recordPayment(stripe, booking, intent);
  }
  res.json({ success: true, message: "Payment recorded" });
};

/** A payment for a ticket, and those for its changes. A change that made it cheaper paid nothing and gave back. */
const withChanges = (item, booking) => {
  const { refund = null, changes = [] } = booking;
  const backs = moneyBack(booking);
  const cancelled = backs.find(({ what }) => what === "cancel")?.parts ?? [];
  const refundOf = (paymentIntentId) => {
    const part = cancelled.find((back) => back.paymentIntentId === paymentIntentId);
    return part ? { ...refund, amount: part.amount / 100 } : null;
  };
  const rows = changes
    .filter((change) => dueFor(change))
    .map((change) => {
      const due = dueFor(change);
      const parts = backs.find(({ what }) => what === change._id.toString())?.parts;
      const paymentIntentId = change.paymentIntentId ?? parts?.[0]?.paymentIntentId;
      return {
        _id: change._id,
        isChange: true,
        isCancelled: Boolean(change.cancelled),
        bookingId: item.bookingId,
        ticketTitle: item.ticketTitle,
        amount: Math.max(due, 0) / 100,
        paymentIntentId,
        createdAt: change.paidAt,
        refund: due < 0 ? { ...change.back, amount: -due / 100 } : refundOf(paymentIntentId),
      };
    });
  const own = refundOf(booking.paymentIntentId);
  return [{ ...item, refund: own ?? (refund && { ...refund, amount: 0 }) }, ...rows];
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
  const booked = await bookings
    .find(
      { _id: { $in: list.map(({ bookingId }) => bookingId) } },
      { projection: { refund: 1, changes: 1, totalPrice: 1, paymentIntentId: 1 } },
    )
    .toArray();
  const bookingOf = new Map(booked.map((booking) => [booking._id.toString(), booking]));
  const all = list.flatMap((item) => withChanges(item, bookingOf.get(item.bookingId?.toString()) ?? {}));
  res.json({ success: true, transactions: all.sort((a, b) => b.createdAt - a.createdAt) });
};
