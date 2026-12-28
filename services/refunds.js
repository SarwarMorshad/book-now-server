import { getCollections, inTransaction } from "../config/db.js";
import { HttpError } from "../utils/httpError.js";
import { keepsSeats } from "./bookings.js";
import { deletePassports } from "./passports.js";
import { euros, refundNow } from "./refundRules.js";
import { hasLeft } from "./tickets.js";

const AT_ONCE = 5;

const cents = (amount) => Math.round(amount * 100);

/** Gives `amount` euros of one payment back. Safe to call again: it first asks Stripe what was already given back. */
const giveBackPart = async (stripe, bookingId, intentId, amount) => {
  const { data } = await stripe.refunds.list({ payment_intent: intentId, limit: 100 });
  const failed = data.filter(({ status }) => ["failed", "canceled"].includes(status));
  const given = data.filter((refund) => !failed.includes(refund)).reduce((sum, { amount }) => sum + amount, 0);
  const owed = cents(amount) - given;
  if (owed > 0) {
    const refund = await stripe.refunds.create(
      { payment_intent: intentId, amount: owed, metadata: { bookingId: bookingId.toString() } },
      // Two tries at the same moment give one refund. After a failed one, Stripe must see a new request.
      { idempotencyKey: `cancel-${intentId}-${owed}-${failed.length}` },
    );
    if (["failed", "canceled"].includes(refund.status)) throw new Error("Stripe could not make the refund.");
  }
};

/** Sends one waiting refund: of the ticket, and of the fees for changes when the whole trip was cancelled. */
const sendRefund = async (stripe, booking) => {
  const { _id, paymentIntentId, refund, changes = [] } = booking;
  await giveBackPart(stripe, _id, paymentIntentId, refund.amount);
  if (refund.fees) {
    for (const change of changes) await giveBackPart(stripe, _id, change.paymentIntentId, change.fee);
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

/** Closes card forms that are still open. One that was just paid is given back when Stripe tells us. */
const closePayments = (stripe, intentIds) =>
  Promise.allSettled(intentIds.filter(Boolean).map((id) => stripe.paymentIntents.cancel(id)));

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
    throw new HttpError(409, `You would now get ${euros(refund.amount)} back. Check it and try again.`);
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
        $unset: { change: "" },
      },
      { session },
    );
    if (!matchedCount) throw new HttpError(409, "This ticket was used or cancelled a moment ago.");
    await deletePassports({ _id: { $in: [booking._id, booking.change?._id ?? booking._id] } }, session);
  });
  await closePayments(stripe, [booking.change?.paymentIntentId]);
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
      const changing = await bookings
        .find({ ticketId, status: "paid", change: { $exists: true } }, { session })
        .toArray();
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
              refund: { percent: 100, amount: "$totalPrice", fees: { $ifNull: ["$feesPaid", 0] }, status: "waiting" },
            },
          },
          { $unset: "change" },
        ],
        { session },
      );
      await deletePassports({ ticketId }, session);
      return [...held, ...changing.map(({ change }) => change)].map(({ paymentIntentId }) => paymentIntentId);
    });
    await closePayments(stripe, unpaid);
  }
  const { sent, waiting } = await sendRefunds(stripe, { ticketId });
  const message = waiting
    ? `Trip cancelled. ${sent} refunded, ${waiting} still waiting to be sent.`
    : sent
      ? "Trip cancelled. Everyone who paid gets their money back."
      : "Trip cancelled";
  return { message, sent, waiting };
};
