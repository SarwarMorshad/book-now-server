import { ObjectId } from "mongodb";
import { getCollections, inTransaction } from "../config/db.js";
import { HttpError } from "../utils/httpError.js";
import { HOLD_MINUTES } from "./bookings.js";
import { canChange, feeWith } from "./changeRules.js";
import { cents, dueFor } from "./ledger.js";
import { lockOtherTrip, timesOf } from "./otherTrips.js";
import { fitsPair } from "./pairs.js";
import { deletePassports, followTrip, movePassports, readPassports, savePassports } from "./passports.js";
import { findIntent, giveBack, isPaid, openPayment } from "./payments.js";
import { sendRefunds } from "./refunds.js";
import { areFree, checkChoice, seatUseOf } from "./seats.js";
import { boardingFor, hasLeft } from "./tickets.js";

/*
 * A change waits in `booking.change` until it is paid: the `fee` for each kind of change in `feeFor`, and the price
 * `difference` of another trip or class. The booking stays as it was until then, and the new seats are held as well
 * as the old ones. Once paid it moves to `booking.changes`, with how things were `before`. One that leaves nothing to
 * pay is made at once.
 */

const CHANGED_ELSEWHERE = "This booking was just changed somewhere else. Load the page again.";
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const paysForChange = (intent, change) =>
  intent?.metadata.changeId === change._id.toString() && isPaid(intent, dueFor(change));

export const checkOpen = (booking, ticket) => {
  if (booking.status !== "paid") throw new HttpError(409, "Only a paid ticket can be changed.");
  if (!ticket || !canChange(booking, ticket)) {
    throw new HttpError(409, "Tickets can be changed until 24 hours before the trip leaves.");
  }
};

/** Makes later requests for the same trip wait, so two people never get the same seat. See createBooking. */
const lockTrip = (_id, session) =>
  getCollections().tickets.findOneAndUpdate({ _id }, { $inc: { requestCount: 1 } }, { session });

/** The seats after the change, and for another trip or class also the class and the new price. */
const newSeats = async (booking, trip, wanted, session) => {
  const { classKey = booking.classKey, selectedSeats = booking.selectedSeats } = wanted;
  const isOtherClass = classKey !== booking.classKey;
  const hasNewPrice = isOtherClass || !trip._id.equals(booking.ticketId);
  if (!hasNewPrice && same(selectedSeats, booking.selectedSeats)) return {};
  if (selectedSeats.length !== booking.selectedSeats.length) {
    throw new HttpError(400, `Choose ${booking.selectedSeats.length} ${booking.item}s, as many as you have now.`);
  }
  const use = await seatUseOf(trip._id, session, booking._id);
  const { name, price, item } = checkChoice(trip, use, { classKey, selectedSeats });
  return {
    selectedSeats,
    ...(isOtherClass && { classKey, className: name, item }),
    ...(hasNewPrice && { totalPrice: cents(price * selectedSeats.length) / 100 }),
  };
};

/** Where they board. On another trip it is the same place when it stops there too, or they must choose. */
const newBoarding = (booking, trip, wanted) => {
  const isMoving = !trip._id.equals(booking.ticketId);
  if (!isMoving && !wanted) return {};
  const { boardingPoint = null } = boardingFor(trip, wanted ?? booking.boardingPoint?.place);
  return same(boardingPoint, booking.boardingPoint ?? null) ? {} : { boardingPoint };
};

const newNames = (booking, passengers) => {
  if (!passengers) return {};
  if (passengers.length !== booking.passengers.length) throw new HttpError(400, "Enter the name of each passenger.");
  const named = passengers.map(({ name }) => ({ name }));
  return same(named, booking.passengers) ? {} : { passengers: named };
};

/** All passport numbers after the change, or null when they stay the same. People enter only the wrong ones. */
const newPassports = async (booking, trip, passengers = booking.passengers) => {
  const isMoving = !trip._id.equals(booking.ticketId);
  if (!trip.needsPassport || !(isMoving || passengers.some(({ passport }) => passport))) return null;
  const saved = await readPassports(booking._id);
  const numbers = passengers.map(({ passport }, i) => passport ?? saved[i]);
  if (numbers.some((number) => !number)) throw new HttpError(400, "Enter the passport number of each passenger.");
  return same(numbers, saved) ? null : numbers;
};

/**
 * The kinds of change someone pays the fee for. Another date or class can force them to take other seats or to
 * board somewhere else. That is free, and only what they choose themselves counts.
 */
const paidKinds = async (booking, trip, next, session) => {
  const { classKey, selectedSeats, boardingPoint } = booking;
  const hasOtherSeats = async () => {
    if (next.classKey || !next.selectedSeats) return false;
    const use = await seatUseOf(trip._id, session, booking._id);
    return selectedSeats.some(
      (seat, i) => seat !== next.selectedSeats[i] && areFree(trip, use, { classKey, selectedSeats: [seat] }),
    );
  };
  const hasOtherBoarding =
    next.boardingPoint &&
    next.boardingPoint.place !== boardingPoint?.place &&
    trip.boardingPoints.some(({ place }) => place === boardingPoint?.place);
  return [
    next.ticketId && "date",
    next.classKey && "class",
    (await hasOtherSeats()) && "seats",
    hasOtherBoarding && "boarding",
    (next.passengers || next.newPassports) && "names",
  ].filter(Boolean);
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

/**
 * Checks what someone wants to change and holds it while they pay, or makes it at once when nothing is left to
 * pay. `fee` and `difference` are what they were shown.
 */
export const startChange = async (stripe, booking, { fee, difference, ticketId, passengers, ...wanted }) => {
  const { bookings } = getCollections();
  await stopChange(stripe, booking);

  const changed = await inTransaction(async (session) => {
    const ticket = await lockTrip(booking.ticketId, session);
    const current = await bookings.findOne({ _id: booking._id }, { session });
    checkOpen(current, ticket);
    if (current.change || !current.ticketId.equals(booking.ticketId)) throw new HttpError(409, CHANGED_ELSEWHERE);
    const isMoving = ticketId && !ticketId.equals(ticket._id);
    const trip = isMoving ? await lockOtherTrip(ticket, ticketId, session) : ticket;
    if (isMoving && !(await fitsPair(current, session))(trip)) {
      throw new HttpError(409, "Your trip back must leave after your trip there arrives.");
    }

    const next = {
      ...(isMoving && { ticketId, trip: timesOf(trip) }),
      ...(await newSeats(current, trip, wanted, session)),
      ...newBoarding(current, trip, wanted.boardingPoint),
      ...newNames(current, passengers),
    };
    const numbers = await newPassports(current, trip, passengers);
    if (numbers) next.newPassports = true;
    if (!Object.keys(next).length) throw new HttpError(400, "You have not changed anything yet.");

    const { totalPrice = current.totalPrice } = next;
    const dearer = (cents(totalPrice) - cents(current.totalPrice)) / 100;
    const feeFor = await paidKinds(current, trip, next, session);
    const costs = feeWith(feeFor.length, dearer);
    if (dearer !== difference || cents(costs) !== cents(fee))
      throw new HttpError(409, "The price changed a moment ago. Load the page again.");

    const now = new Date();
    const change = {
      _id: new ObjectId(),
      fee: costs,
      feeFor,
      difference: dearer,
      ...next,
      createdAt: now,
      holdUntil: new Date(now.getTime() + HOLD_MINUTES * 60000),
    };
    if (numbers) await savePassports({ _id: change._id, ticketId: trip._id }, numbers, session);
    if (dueFor(change) <= 0) return applyChange(current, change, { ticket, trip }, null, session);
    await bookings.updateOne({ _id: booking._id }, { $set: { change } }, { session });
    return { ...current, change };
  });
  if (!changed.change && dueFor(changed.changes.at(-1)) < 0) await sendRefunds(stripe, { _id: booking._id });
  return changed;
};

/** Puts a change into the booking and keeps how things were. `trip` is the one they will be on. */
const applyChange = async (booking, change, { ticket, trip }, paymentIntentId, session) => {
  const { _id, fee, feeFor, difference = 0, newPassports: hasPassports, trip: _, ...rest } = change;
  const { createdAt: __, holdUntil: ___, paymentIntentId: ____, ...next } = rest;
  const before = Object.fromEntries(Object.keys(next).map((field) => [field, booking[field] ?? null]));
  if (next.ticketId) before.trip = timesOf(ticket);
  const now = new Date();
  const done = {
    _id,
    fee,
    ...(feeFor && { feeFor }),
    difference,
    paidAt: now,
    before,
    ...(paymentIntentId && { paymentIntentId }),
    ...(dueFor(change) < 0 && { back: { status: "waiting" } }),
    ...(hasPassports && { hasPassports }),
  };
  if (hasPassports) await movePassports(_id, booking._id, trip, session);
  else if (next.ticketId) await followTrip(booking._id, trip, session);
  return getCollections().bookings.findOneAndUpdate(
    { _id: booking._id },
    {
      $set: { ...next, updatedAt: now },
      $unset: { change: "" },
      $inc: { feesPaid: fee },
      $push: { changes: done },
    },
    { returnDocument: "after", session },
  );
};

/** What the card form needs to pay for the change that waits. */
export const payForChange = async (stripe, booking) => {
  const { bookings, tickets } = getCollections();
  const { change } = booking;
  if (!change) throw new HttpError(409, "There is no change to pay for.");
  const intent = await openPayment(stripe, {
    previousId: change.paymentIntentId,
    amount: dueFor(change),
    // Not `bookingId`: this must never count as the price of a booking.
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

/** Makes the change once it is paid: everything or nothing, and only once. Gives the money back when it can't. */
export const recordChange = async (stripe, bookingId, intent) => {
  const { bookings } = getCollections();
  const isDone = await inTransaction(async (session) => {
    const found = await bookings.findOne({ _id: bookingId }, { session });
    const ticket = found && (await lockTrip(found.ticketId, session));
    const newTrip = found?.change?.ticketId && (await lockTrip(found.change.ticketId, session));
    const booking = await bookings.findOne({ _id: bookingId }, { session });
    if (booking?.changes?.some(({ paymentIntentId }) => paymentIntentId === intent.id)) return true;
    const { change } = booking ?? {};
    if (!change || !paysForChange(intent, change)) return false;
    // It can be paid a little after the 24 hours began. It counts, because the change was agreed before.
    const trip = change.ticketId ? newTrip : ticket;
    const isOn = (one) => one && one.verificationStatus !== "cancelled";
    const isPossible =
      booking.status === "paid" &&
      !booking.boardedAt &&
      isOn(ticket) &&
      isOn(trip) &&
      !(change.ticketId && hasLeft(trip)) &&
      (!change.selectedSeats ||
        areFree(trip, await seatUseOf(trip._id, session, bookingId), { classKey: booking.classKey, ...change }));
    if (!isPossible) {
      await bookings.updateOne({ _id: bookingId }, { $unset: { change: "" } }, { session });
      await deletePassports({ _id: change._id }, session);
      return false;
    }
    await applyChange(booking, change, { ticket, trip }, intent.id, session);
    return true;
  });
  if (isDone) return;
  await giveBack(stripe, intent.id);
  throw new HttpError(
    409,
    "We could not make this change any more, so we gave your money back. Your ticket is as it was.",
  );
};

/** The browser says it is paid. We ask Stripe. */
export const confirmChange = async (stripe, booking, intentId) => {
  const intent = await findIntent(stripe, intentId);
  if (intent?.status !== "succeeded" || intent.metadata.changedBooking !== booking._id.toString()) {
    throw new HttpError(400, "Stripe has no finished payment for this change.");
  }
  await recordChange(stripe, booking._id, intent);
};
