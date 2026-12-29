import { getCollections, inTransaction } from "../config/db.js";
import { HttpError } from "../utils/httpError.js";
import { legsOf, sameOrder } from "./pairs.js";
import { keepForTrip } from "./passports.js";
import { seatUseOf } from "./seats.js";

const CURRENCY = "eur";
/** What is paid at once, in cents. For a return trip that is the price of both trips. */
const centsFor = ({ pair, totalPrice }) => Math.round((pair?.total ?? totalPrice) * 100);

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

const isFor = ({ metadata }, { _id, pair }) =>
  pair ? metadata.pairId === pair._id.toString() : metadata.bookingId === _id.toString();

/** True only when Stripe has the full amount, for this booking or the return trip it is in. */
export const paysFor = (intent, booking) =>
  Boolean(intent) && isFor(intent, booking) && isPaid(intent, centsFor(booking));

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
  // The same for both trips, whichever of them someone starts from. Stripe wants equal requests for equal keys.
  const bookingId = (booking.pair?.leg === "back" ? booking.pair.other : booking._id).toString();
  const pairId = booking.pair?._id.toString();
  const intent = await openPayment(stripe, {
    previousId: booking.paymentIntentId,
    amount: centsFor(booking),
    metadata: { bookingId, ...(pairId && { pairId }), userId: booking.userId.toString() },
    key: `booking-${pairId ?? bookingId}`,
  });
  await getCollections().bookings.updateMany(
    { ...sameOrder(booking), status: "held" },
    { $set: { paymentIntentId: intent.id } },
  );
  return intent;
};

/** Why a payment can't count for these bookings, or nothing. "done" when it was counted before. */
const problemWith = async (legs, intent, session) => {
  const { tickets } = getCollections();
  // Waits for anyone booking seats on these trips at the same moment. See createBooking.
  for (const leg of legs) {
    const change = { $inc: { requestCount: 1 } };
    leg.ticket = await tickets.findOneAndUpdate({ _id: leg.ticketId }, change, { session });
  }
  // Stripe can repeat an old message after a ticket was cancelled. That must not bring it back.
  const counted = legs.find(({ status }) => ["paid", "ticketCancelled"].includes(status));
  if (counted) return counted.paymentIntentId === intent.id ? "done" : "paid twice";
  if (legs.some(({ status }) => status === "refunded")) return "refund";
  if (legs.some(({ ticket }) => !ticket || ticket.verificationStatus === "cancelled")) return "trip cancelled";
  for (const { _id, ticketId, selectedSeats } of legs) {
    const { taken } = await seatUseOf(ticketId, session, _id);
    if (selectedSeats.some((seat) => taken.has(seat))) return "refund";
  }
};

/**
 * Marks the booking as paid and keeps a record: both or nothing, and only once. A return trip is paid as a whole. A
 * payment that came after the time ran out still counts while the seats are free. If someone else has them by then,
 * or the trip was cancelled, the money goes back.
 */
export const recordPayment = async (stripe, booking, intent) => {
  const { bookings, transactions } = getCollections();
  const outcome = await inTransaction(async (session) => {
    const first = await bookings.findOne({ _id: booking._id }, { session });
    const legs = await legsOf(first, session);
    const problem = await problemWith(legs, intent, session);
    if (problem) return problem;

    const now = new Date();
    for (const { _id, userId, ticketId, ticket, totalPrice } of legs) {
      await bookings.updateOne(
        { _id },
        { $set: { status: "paid", paymentIntentId: intent.id, paidAt: now, updatedAt: now } },
        { session },
      );
      await keepForTrip(_id, ticket, session);
      await transactions.insertOne(
        {
          bookingId: _id,
          userId,
          ticketId,
          ticketTitle: ticket.title,
          amount: totalPrice,
          paymentIntentId: intent.id,
          status: "completed",
          createdAt: now,
        },
        { session },
      );
    }
    return "done";
  });
  if (outcome === "done") return;

  await giveBack(stripe, intent.id);
  if (outcome === "paid twice") {
    throw new HttpError(409, "This booking was paid already, so we gave this second payment back.");
  }
  const now = new Date();
  await bookings.updateMany(
    { ...sameOrder(booking), status: { $in: ["held", "cancelled"] } },
    { $set: { status: "refunded", refundedAt: now, updatedAt: now } },
  );
  if (outcome === "trip cancelled") {
    const what = booking.pair ? "One of these trips" : "This trip";
    throw new HttpError(409, `${what} was cancelled. We gave your money back.`);
  }
  throw new HttpError(409, "Your time to pay ran out and someone else took these seats. We gave your money back.");
};
