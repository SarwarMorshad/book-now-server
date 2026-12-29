import { ObjectId } from "mongodb";
import { getCollections, inTransaction } from "../config/db.js";
import { HttpError } from "../utils/httpError.js";
import { keepsSeats } from "./bookings.js";
import { deletePassports } from "./passports.js";
import { moneyBack, WAITING_REFUND } from "./ledger.js";
import { euros, refundNow } from "./refundRules.js";
import { hasLeft } from "./tickets.js";

const AT_ONCE = 5;

/**
 * Gives `amount` cents of one payment back. Safe to call again: it first asks Stripe what was already given back
 * for `what`, see ledger.js.
 */
const giveBackPart = async (stripe, bookingId, what, { paymentIntentId, amount }) => {
  const refunds = await stripe.refunds.list({ payment_intent: paymentIntentId, limit: 100 });
  // Refunds from before tickets could change their price do not say what they are for.
  // One payment can be for both trips of a return trip, and each trip gives back its own part.
  const id = bookingId.toString();
  const data = refunds.data.filter(
    ({ metadata }) => (metadata?.for ?? "cancel") === what && (metadata?.bookingId ?? id) === id,
  );
  const failed = data.filter(({ status }) => ["failed", "canceled"].includes(status));
  const given = data.filter((refund) => !failed.includes(refund)).reduce((sum, { amount }) => sum + amount, 0);
  const owed = amount - given;
  if (owed > 0) {
    const refund = await stripe.refunds.create(
      { payment_intent: paymentIntentId, amount: owed, metadata: { bookingId: id, for: what } },
      // Two tries at the same moment give one refund. After a failed one, Stripe must see a new request.
      { idempotencyKey: `${what}-${id}-${paymentIntentId}-${owed}-${failed.length}` },
    );
    if (["failed", "canceled"].includes(refund.status)) throw new Error("Stripe could not make the refund.");
  }
};

/** Sends what waits for one booking: for a change that made it cheaper, and for the ticket when it was cancelled. */
const sendRefund = async (stripe, booking) => {
  const { _id } = booking;
  const { bookings } = getCollections();
  for (const { what, parts, status } of moneyBack(booking)) {
    if (status !== "waiting") continue;
    for (const part of parts) await giveBackPart(stripe, _id, what, part);
    const sentAt = new Date();
    if (what === "cancel") {
      await bookings.updateOne({ _id }, { $set: { "refund.status": "sent", "refund.sentAt": sentAt } });
    } else {
      await bookings.updateOne(
        { _id, "changes._id": new ObjectId(what) },
        { $set: { "changes.$.back": { status: "sent", sentAt } } },
      );
    }
  }
};

/** Sends the waiting refunds that match. One that fails stays waiting, and does not stop the others. */
export const sendRefunds = async (stripe, filter = {}) => {
  const waiting = await getCollections()
    .bookings.find({ $and: [filter, WAITING_REFUND] })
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
 * Checks that a ticket can be cancelled now, and gives its trip and the `refund` for the whole price or a part of it.
 * `expected` is the refund the traveller agreed to.
 */
export const refundFor = async (booking, expected, totalPrice = booking.totalPrice) => {
  if (booking.status !== "paid") throw new HttpError(409, "Only a paid ticket can be cancelled.");
  if (booking.boardedAt) throw new HttpError(409, "This ticket was used to board, so it can't be cancelled.");
  const ticket = await getCollections().tickets.findOne({ _id: booking.ticketId });
  const refund = ticket && refundNow(ticket, { ...booking, totalPrice });
  if (!refund) throw new HttpError(409, "This trip has left, so the ticket can't be cancelled.");
  if (refund.amount < expected) {
    throw new HttpError(409, `You would now get ${euros(refund.amount)} back. Check it and try again.`);
  }
  return { ticket, refund };
};

/**
 * Cancels a paid ticket. The seats go back on sale first and the money follows, so nobody can have both.
 * `expected` is the refund the traveller agreed to.
 */
export const cancelTicket = async (stripe, booking, expected) => {
  const { bookings } = getCollections();
  const { ticket, refund } = await refundFor(booking, expected);
  // Free means free: what they paid for changes to this trip comes back too.
  if (booking.pair?.isFree && booking.feesPaid) refund.fees = booking.feesPaid;
  const now = new Date();
  await inTransaction(async (session) => {
    const { matchedCount } = await bookings.updateOne(
      // The refund is a part of this price. A change made meanwhile could have made it another one.
      {
        _id: booking._id,
        status: "paid",
        boardedAt: null,
        totalPrice: booking.totalPrice,
        ticketId: ticket._id,
        "pair.isFree": booking.pair?.isFree ?? null,
      },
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
    if (!matchedCount)
      throw new HttpError(409, "This ticket was changed, used or cancelled a moment ago. Load the page again.");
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
  // Nobody has seats on a day that a change of its regular trip took away.
  if (ticket.verificationStatus === "removed") throw new HttpError(404, "We can't find this trip.");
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
      // Changes that wait on this trip, and those of people who want to move to it.
      const onIt = { $or: [{ ticketId }, { "change.ticketId": ticketId }], status: "paid", change: { $exists: true } };
      const changing = await bookings.find(onIt, { session }).toArray();
      const pairs = held.flatMap(({ pair }) => pair?._id ?? []);
      await bookings.updateMany(
        { $or: [{ _id: { $in: held.map(({ _id }) => _id) } }, { "pair._id": { $in: pairs }, status: "held" }] },
        { $set: { ...cancelled, status: "cancelled" } },
        { session },
      );
      // Whoever loses one half of a return trip can give the other half back for free.
      const halves = await bookings.distinct("pair._id", { ticketId, status: "paid" }, { session });
      await bookings.updateMany(
        { "pair._id": { $in: halves }, ticketId: { $ne: ticketId }, status: "paid" },
        { $set: { "pair.isFree": true } },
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
      await bookings.updateMany({ "change.ticketId": ticketId }, { $unset: { change: "" } }, { session });
      const waiting = changing.map(({ change }) => change._id);
      await deletePassports({ $or: [{ ticketId }, { _id: { $in: waiting } }] }, session);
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
