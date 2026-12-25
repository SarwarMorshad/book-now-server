import { getCollections, inTransaction } from "../config/db.js";
import { HttpError } from "../utils/httpError.js";
import { keepsSeats } from "./bookings.js";
import { deletePassports } from "./passports.js";
import { dollars, refundNow } from "./refundRules.js";
import { hasLeft } from "./tickets.js";

const AT_ONCE = 5;

const cents = (amount) => Math.round(amount * 100);

/** Sends one waiting refund. Safe to call again: it first asks Stripe what was already given back. */
const sendRefund = async (stripe, booking) => {
  const { data } = await stripe.refunds.list({ payment_intent: booking.paymentIntentId, limit: 100 });
  const failed = data.filter(({ status }) => ["failed", "canceled"].includes(status));
  const given = data.filter((refund) => !failed.includes(refund)).reduce((sum, { amount }) => sum + amount, 0);
  const owed = cents(booking.refund.amount) - given;
  if (owed > 0) {
    const refund = await stripe.refunds.create(
      { payment_intent: booking.paymentIntentId, amount: owed, metadata: { bookingId: booking._id.toString() } },
      // Two tries at the same moment give one refund. After a failed one, Stripe must see a new request.
      { idempotencyKey: `cancel-${booking._id}-${owed}-${failed.length}` },
    );
    if (["failed", "canceled"].includes(refund.status)) throw new Error("Stripe could not make the refund.");
  }
  await getCollections().bookings.updateOne(
    { _id: booking._id, "refund.status": "waiting" },
    { $set: { "refund.status": "sent", "refund.sentAt": new Date() } },
  );
};

/** Sends the waiting refunds that match. One that fails stays waiting, and does not stop the others. */
export const sendRefunds = async (stripe, filter = {}) => {
  const waiting = await getCollections()
    .bookings.find({ ...filter, status: "ticketCancelled", "refund.status": "waiting" })
    .toArray();
  let sent = 0;
  for (let i = 0; i < waiting.length; i += AT_ONCE) {
    const group = waiting.slice(i, i + AT_ONCE);
    const results = await Promise.allSettled(group.map((booking) => sendRefund(stripe, booking)));
    results.forEach(({ status, reason }, at) => {
      if (status === "fulfilled") sent += 1;
      else console.error(`Refund for booking ${group[at]._id} is waiting:`, reason.name, reason.code ?? "");
    });
  }
  return { sent, waiting: waiting.length - sent };
};

/**
 * Cancels a paid ticket. The seats go back on sale first and the money follows, so nobody can have both.
 * `expected` is the refund the traveller agreed to.
 */
export const cancelTicket = async (stripe, booking, expected) => {
  const { bookings, tickets } = getCollections();
  if (booking.status !== "paid") throw new HttpError(409, "Only a paid ticket can be cancelled.");
  if (booking.boardedAt) throw new HttpError(409, "This ticket was used to board, so it can't be cancelled.");
  const ticket = await tickets.findOne({ _id: booking.ticketId });
  const refund = ticket && refundNow(ticket, booking);
  if (!refund) throw new HttpError(409, "This trip has left, so the ticket can't be cancelled.");
  if (refund.amount < expected) {
    throw new HttpError(409, `You would now get ${dollars(refund.amount)} back. Check it and try again.`);
  }
  const now = new Date();
  await inTransaction(async (session) => {
    const { matchedCount } = await bookings.updateOne(
      { _id: booking._id, status: "paid", boardedAt: null },
      {
        $set: {
          status: "ticketCancelled",
          cancelledBy: "traveller",
          cancelledAt: now,
          updatedAt: now,
          refund: { ...refund, status: refund.amount ? "waiting" : "none" },
        },
      },
      { session },
    );
    if (!matchedCount) throw new HttpError(409, "This ticket was used or cancelled a moment ago.");
    await deletePassports({ _id: booking._id }, session);
  });
  const { waiting } = refund.amount ? await sendRefunds(stripe, { _id: booking._id }) : { waiting: 0 };
  return { ...refund, isWaiting: waiting > 0 };
};

/** Takes a trip off sale for good and gives everyone who paid all of their money back. `by` is "vendor" or "admin". */
export const cancelTrip = async (stripe, ticket, by) => {
  const { bookings, tickets } = getCollections();
  const ticketId = ticket._id;
  // A trip that is cancelled already only gets its waiting refunds sent again.
  if (ticket.verificationStatus !== "cancelled") {
    if (hasLeft(ticket)) throw new HttpError(409, "This trip has left, so it can't be cancelled.");
    const now = new Date();
    const cancelled = { cancelledBy: by, cancelledAt: now, updatedAt: now };
    const unpaid = await inTransaction(async (session) => {
      // Nobody can book or pay for seats while this runs. See createBooking and recordPayment.
      await tickets.updateOne(
        { _id: ticketId },
        {
          $set: { verificationStatus: "cancelled", isAdvertised: false, cancelledAt: now, updatedAt: now },
          $inc: { requestCount: 1 },
        },
        { session },
      );
      const held = await bookings.find({ ticketId, ...keepsSeats(), status: "held" }, { session }).toArray();
      await bookings.updateMany(
        { _id: { $in: held.map(({ _id }) => _id) } },
        { $set: { ...cancelled, status: "cancelled" } },
        { session },
      );
      await bookings.updateMany(
        { ticketId, status: "paid" },
        [
          {
            $set: {
              ...cancelled,
              status: "ticketCancelled",
              refund: { percent: 100, amount: "$totalPrice", status: "waiting" },
            },
          },
        ],
        { session },
      );
      await deletePassports({ ticketId }, session);
      return held;
    });
    // Stops card forms that are still open. One that was just paid is given back by recordPayment.
    await Promise.allSettled(
      unpaid.filter((b) => b.paymentIntentId).map((b) => stripe.paymentIntents.cancel(b.paymentIntentId)),
    );
  }
  const { sent, waiting } = await sendRefunds(stripe, { ticketId });
  const message = waiting
    ? `Trip cancelled. ${sent} refunded, ${waiting} still waiting to be sent.`
    : sent
      ? "Trip cancelled. Everyone who paid gets their money back."
      : "Trip cancelled";
  return { message, sent, waiting };
};
