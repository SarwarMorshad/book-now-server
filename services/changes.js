import { ObjectId } from "mongodb";
import { getCollections, inTransaction } from "../config/db.js";
import { HttpError } from "../utils/httpError.js";
import { HOLD_MINUTES } from "./bookings.js";
import { canChange, CHANGE_FEE } from "./changeRules.js";
import { deletePassports, movePassports, readPassports, savePassports } from "./passports.js";
import { findIntent, giveBack, isPaid, openPayment } from "./payments.js";
import { euros } from "./refundRules.js";
import { checkChoice, seatUseOf } from "./seats.js";
import { boardingFor } from "./tickets.js";

/*
 * A change waits in `booking.change` until its fee is paid. The booking stays as it was until then, and the new
 * seats are held as well as the old ones. Once paid it moves to `booking.changes`, with how things were `before`.
 */

const CHANGED_ELSEWHERE = "This booking was just changed somewhere else. Load the page again.";
const cents = ({ fee }) => Math.round(fee * 100);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const paysForChange = (intent, change) =>
  intent?.metadata.changeId === change._id.toString() && isPaid(intent, cents(change));

const checkOpen = (booking, ticket) => {
  if (booking.status !== "paid") throw new HttpError(409, "Only a paid ticket can be changed.");
  if (!ticket || !canChange(booking, ticket)) {
    throw new HttpError(409, "Tickets can be changed until 24 hours before the trip leaves.");
  }
};

/** Makes later requests for the same trip wait, so two people never get the same seat. See createBooking. */
const lockTrip = (_id, session) =>
  getCollections().tickets.findOneAndUpdate({ _id }, { $inc: { requestCount: 1 } }, { session });

const newSeats = async (booking, ticket, selectedSeats, session) => {
  if (selectedSeats.length !== booking.selectedSeats.length) {
    throw new HttpError(400, `Choose ${booking.selectedSeats.length} ${booking.item}s, as many as you have now.`);
  }
  checkChoice(ticket, await seatUseOf(ticket._id, session, booking._id), { ...booking, selectedSeats });
  return selectedSeats;
};

/** All passport numbers after the change, or null when they stay the same. People enter only the wrong ones. */
const newPassports = async (booking, ticket, passengers) => {
  if (!ticket.needsPassport || !passengers.some(({ passport }) => passport)) return null;
  const saved = await readPassports(booking._id);
  const numbers = passengers.map(({ passport }, i) => passport ?? saved[i]);
  if (numbers.some((number) => !number)) throw new HttpError(400, "Enter the passport number of each passenger.");
  return same(numbers, saved) ? null : numbers;
};

/** Ends the change that waits, if there is one. A fee that was paid meanwhile still counts, and is never taken twice. */
export const stopChange = async (stripe, booking) => {
  const { change } = booking;
  if (!change) return;
  if (change.paymentIntentId) {
    const intent = await findIntent(stripe, change.paymentIntentId);
    if (paysForChange(intent, change)) {
      await recordChange(stripe, booking._id, intent);
      throw new HttpError(409, "You have paid for your last change already. Your ticket shows it.");
    }
    await stripe.paymentIntents.cancel(change.paymentIntentId).catch(() => {});
  }
  await getCollections().bookings.updateOne({ _id: booking._id, "change._id": change._id }, { $unset: { change: "" } });
  await deletePassports({ _id: change._id });
};

/** Checks what someone wants to change and holds it while they pay. `fee` is what they were shown. */
export const startChange = async (stripe, booking, { fee, selectedSeats, boardingPoint, passengers }) => {
  const { bookings } = getCollections();
  if (fee !== CHANGE_FEE) throw new HttpError(409, `A change costs ${euros(CHANGE_FEE)}. Load the page again.`);
  await stopChange(stripe, booking);

  return inTransaction(async (session) => {
    const ticket = await lockTrip(booking.ticketId, session);
    const current = await bookings.findOne({ _id: booking._id }, { session });
    checkOpen(current, ticket);
    if (current.change) throw new HttpError(409, CHANGED_ELSEWHERE);

    const change = { _id: new ObjectId(), fee: CHANGE_FEE };
    if (selectedSeats && !same(selectedSeats, current.selectedSeats)) {
      change.selectedSeats = await newSeats(current, ticket, selectedSeats, session);
    }
    if (boardingPoint && boardingPoint !== current.boardingPoint?.place) {
      Object.assign(change, boardingFor(ticket, boardingPoint));
    }
    if (passengers) {
      if (passengers.length !== current.passengers.length)
        throw new HttpError(400, "Enter the name of each passenger.");
      const named = passengers.map(({ name }) => ({ name }));
      if (!same(named, current.passengers)) change.passengers = named;
      const numbers = await newPassports(current, ticket, passengers);
      if (numbers) {
        change.newPassports = true;
        await savePassports({ _id: change._id, ticketId: ticket._id }, numbers, session);
      }
    }
    if (Object.keys(change).length === 2) throw new HttpError(400, "You have not changed anything yet.");

    const now = new Date();
    const waiting = { ...change, createdAt: now, holdUntil: new Date(now.getTime() + HOLD_MINUTES * 60000) };
    await bookings.updateOne({ _id: booking._id }, { $set: { change: waiting } }, { session });
    return { ...current, change: waiting };
  });
};

/** What the card form needs to pay the fee of the change that waits. */
export const payForChange = async (stripe, booking) => {
  const { bookings, tickets } = getCollections();
  const { change } = booking;
  if (!change) throw new HttpError(409, "There is no change to pay for.");
  const intent = await openPayment(stripe, {
    previousId: change.paymentIntentId,
    amount: cents(change),
    // Not `bookingId`: a fee must never count as the price of a booking.
    metadata: { changeId: change._id.toString(), changedBooking: booking._id.toString() },
    key: `change-${change._id}`,
  });
  if (paysForChange(intent, change)) {
    await recordChange(stripe, booking._id, intent);
    throw new HttpError(409, "This change is already paid. Your ticket shows it.");
  }
  if (change.holdUntil <= new Date()) throw new HttpError(409, "Your time to pay ran out. Make the change again.");
  checkOpen(booking, await tickets.findOne({ _id: booking.ticketId }));
  const { matchedCount } = await bookings.updateOne(
    { _id: booking._id, "change._id": change._id },
    { $set: { "change.paymentIntentId": intent.id } },
  );
  if (!matchedCount) {
    await stripe.paymentIntents.cancel(intent.id).catch(() => {});
    throw new HttpError(409, CHANGED_ELSEWHERE);
  }
  return intent.client_secret;
};

/** Makes the change once its fee is paid: everything or nothing, and only once. Gives the fee back when it can't. */
export const recordChange = async (stripe, bookingId, intent) => {
  const { bookings } = getCollections();
  const isDone = await inTransaction(async (session) => {
    const found = await bookings.findOne({ _id: bookingId }, { session });
    const ticket = found && (await lockTrip(found.ticketId, session));
    const booking = await bookings.findOne({ _id: bookingId }, { session });
    if (booking?.changes?.some(({ paymentIntentId }) => paymentIntentId === intent.id)) return true;
    const { change } = booking ?? {};
    if (!change || !paysForChange(intent, change)) return false;
    // The fee can arrive a little after the 24 hours began. It counts, because the change was agreed before.
    const { taken } = await seatUseOf(booking.ticketId, session, bookingId);
    const isPossible =
      booking.status === "paid" &&
      !booking.boardedAt &&
      ticket &&
      ticket.verificationStatus !== "cancelled" &&
      !change.selectedSeats?.some((seat) => taken.has(seat));
    if (!isPossible) {
      await bookings.updateOne({ _id: bookingId }, { $unset: { change: "" } }, { session });
      await deletePassports({ _id: change._id }, session);
      return false;
    }

    const now = new Date();
    const { _id, fee, newPassports: hasPassports, createdAt: _, holdUntil: __, paymentIntentId: ___, ...next } = change;
    const before = Object.fromEntries(Object.keys(next).map((field) => [field, booking[field] ?? null]));
    await bookings.updateOne(
      { _id: bookingId },
      {
        $set: { ...next, updatedAt: now },
        $unset: { change: "" },
        $inc: { feesPaid: fee },
        $push: {
          changes: { _id, fee, paymentIntentId: intent.id, paidAt: now, before, ...(hasPassports && { hasPassports }) },
        },
      },
      { session },
    );
    if (hasPassports) await movePassports(_id, booking, ticket, session);
    return true;
  });
  if (isDone) return;
  await giveBack(stripe, intent.id);
  throw new HttpError(
    409,
    "We could not make this change any more, so we gave your fee back. Your ticket is as it was.",
  );
};

/** The browser says the fee is paid. We ask Stripe. */
export const confirmChange = async (stripe, booking, intentId) => {
  const intent = await findIntent(stripe, intentId);
  if (intent?.status !== "succeeded" || intent.metadata.changedBooking !== booking._id.toString()) {
    throw new HttpError(400, "Stripe has no finished payment for this change.");
  }
  await recordChange(stripe, booking._id, intent);
};
