import { getCollections, inTransaction } from "../config/db.js";
import { HttpError } from "../utils/httpError.js";

const CURRENCY = "usd";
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

/** True only when Stripe has the full amount, for this booking. */
export const paysFor = (intent, booking) =>
  intent?.status === "succeeded" &&
  intent.metadata.bookingId === booking._id.toString() &&
  intent.currency === CURRENCY &&
  intent.amount_received === centsFor(booking);

export const openIntent = async (stripe, booking) => {
  const previous = booking.paymentIntentId && (await findIntent(stripe, booking.paymentIntentId));
  // Using the same payment again means one booking can never be charged twice.
  if (previous && previous.status !== "canceled") return previous;

  const amount = centsFor(booking);
  const bookingId = booking._id.toString();
  const intent = await stripe.paymentIntents.create(
    {
      amount,
      currency: CURRENCY,
      payment_method_types: ["card"],
      metadata: { bookingId, userId: booking.userId.toString() },
    },
    // Two clicks at once get the same payment back from Stripe.
    { idempotencyKey: `booking-${bookingId}-${amount}-${previous?.id ?? "first"}` },
  );
  await getCollections().bookings.updateOne(
    { _id: booking._id, status: "accepted" },
    { $set: { paymentIntentId: intent.id } },
  );
  return intent;
};

/** Marks the booking as paid, takes the seats and keeps a record: all three or nothing, and only once. */
export const recordPayment = async (booking, intent) => {
  const { bookings, tickets, transactions } = getCollections();
  await inTransaction(async (session) => {
    const now = new Date();
    const { matchedCount } = await bookings.updateOne(
      { _id: booking._id, status: "accepted" },
      { $set: { status: "paid", paymentIntentId: intent.id, paidAt: now, updatedAt: now } },
      { session },
    );
    if (!matchedCount) {
      const current = await bookings.findOne({ _id: booking._id }, { session });
      if (current?.status === "paid" && current.paymentIntentId === intent.id) return;
      throw new HttpError(409, "This booking can't be paid now.");
    }
    const ticket = await tickets.findOneAndUpdate(
      { _id: booking.ticketId },
      { $inc: { quantity: -booking.quantity } },
      { session },
    );
    await transactions.insertOne(
      {
        bookingId: booking._id,
        userId: booking.userId,
        ticketId: booking.ticketId,
        ticketTitle: ticket?.title ?? "Unknown Ticket",
        amount: booking.totalPrice,
        paymentIntentId: intent.id,
        status: "completed",
        createdAt: now,
      },
      { session },
    );
  });
};
