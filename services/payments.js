import { getCollections, inTransaction } from "../config/db.js";
import { HttpError } from "../utils/httpError.js";
import { keepForTrip } from "./passports.js";
import { seatUseOf } from "./seats.js";

const CURRENCY = "eur";
const centsFor = (booking) => Math.round(booking.totalPrice * 100);

/** The payment from Stripe, or null when Stripe does not know it. */
export const findIntent = async (stripe, intentId) => {
  try {
    return await stripe.paymentIntents.retrieve(intentId);
  } catch (error) {
    if (error.code === "resource_missing") return null;
    throw error;
  }
};

export const isPaid = (intent, amount) =>
  intent.status === "succeeded" && intent.currency === CURRENCY && intent.amount_received === amount;

/** True only when Stripe has the full amount, for this booking. */
export const paysFor = (intent, booking) =>
  intent?.metadata.bookingId === booking._id.toString() && isPaid(intent, centsFor(booking));

/** A payment of `amount` cents, or the one from before while it can still be used. */
export const openPayment = async (stripe, { previousId, amount, metadata, key }) => {
  const previous = previousId && (await findIntent(stripe, previousId));
  // Using the same payment again means nobody can be charged twice.
  if (previous && previous.status !== "canceled") return previous;
  return stripe.paymentIntents.create(
    { amount, currency: CURRENCY, payment_method_types: ["card"], metadata },
    // Two clicks at once get the same payment back from Stripe.
    { idempotencyKey: `${key}-${amount}-${previous?.id ?? "first"}` },
  );
};

/** Gives a whole payment back. Safe to call again. */
export const giveBack = async (stripe, intentId) => {
  try {
    await stripe.refunds.create({ payment_intent: intentId }, { idempotencyKey: `refund-${intentId}` });
  } catch (error) {
    // Stripe forgets the key after a while, and its messages can come again days later.
    if (error.code !== "charge_already_refunded") throw error;
  }
};

export const openIntent = async (stripe, booking) => {
  const bookingId = booking._id.toString();
  const intent = await openPayment(stripe, {
    previousId: booking.paymentIntentId,
    amount: centsFor(booking),
    metadata: { bookingId, userId: booking.userId.toString() },
    key: `booking-${bookingId}`,
  });
  await getCollections().bookings.updateOne(
    { _id: booking._id, status: "held" },
    { $set: { paymentIntentId: intent.id } },
  );
  return intent;
};

/**
 * Marks the booking as paid and keeps a record: both or nothing, and only once. A payment that came after the
 * time ran out still counts while the seats are free. If someone else has them by then, or
 * the trip was cancelled, the money goes back.
 */
export const recordPayment = async (stripe, booking, intent) => {
  const { bookings, tickets, transactions } = getCollections();
  const outcome = await inTransaction(async (session) => {
    // Waits for anyone booking seats on this trip at the same moment. See createBooking.
    const ticket = await tickets.findOneAndUpdate(
      { _id: booking.ticketId },
      { $inc: { requestCount: 1 } },
      { session },
    );
    const current = await bookings.findOne({ _id: booking._id }, { session });
    // Stripe can repeat an old message after the ticket was cancelled. That must not bring it back.
    if (["paid", "ticketCancelled"].includes(current.status))
      return current.paymentIntentId === intent.id ? "done" : "paid twice";
    if (current.status === "refunded") return "refund";
    const { taken } = await seatUseOf(booking.ticketId, session, booking._id);
    if (!ticket || ticket.verificationStatus === "cancelled") return "trip cancelled";
    if (current.selectedSeats.some((seat) => taken.has(seat))) return "refund";

    const now = new Date();
    await bookings.updateOne(
      { _id: booking._id },
      { $set: { status: "paid", paymentIntentId: intent.id, paidAt: now, updatedAt: now } },
      { session },
    );
    await keepForTrip(booking._id, ticket, session);
    await transactions.insertOne(
      {
        bookingId: booking._id,
        userId: booking.userId,
        ticketId: booking.ticketId,
        ticketTitle: ticket.title,
        amount: booking.totalPrice,
        paymentIntentId: intent.id,
        status: "completed",
        createdAt: now,
      },
      { session },
    );
    return "done";
  });
  if (outcome === "done") return;

  await giveBack(stripe, intent.id);
  if (outcome === "paid twice") {
    throw new HttpError(409, "This booking was paid already, so we gave this second payment back.");
  }
  const now = new Date();
  await bookings.updateOne(
    { _id: booking._id, status: { $in: ["held", "cancelled"] } },
    { $set: { status: "refunded", refundedAt: now, updatedAt: now } },
  );
  if (outcome === "trip cancelled") {
    throw new HttpError(409, "This trip was cancelled. We gave your money back.");
  }
  throw new HttpError(409, "Your time to pay ran out and someone else took these seats. We gave your money back.");
};
