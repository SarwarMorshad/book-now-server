import { ObjectId } from "mongodb";
import { getCollections, inTransaction } from "../config/db.js";
import { board, checkTicket } from "../services/boarding.js";
import { HOLD_MINUTES, holdEnds, withDetails } from "../services/bookings.js";
import { cancelSeats } from "../services/cancelSeats.js";
import { checkOrder, pairUp, sameOrder } from "../services/pairs.js";
import { savePassports } from "../services/passports.js";
import { findIntent, paysFor, recordPayment } from "../services/payments.js";
import { euros } from "../services/refundRules.js";
import { cancelTicket } from "../services/refunds.js";
import { checkChoice, seatUseOf } from "../services/seats.js";
import { boardingFor, hasLeft, onSale } from "../services/tickets.js";
import { HttpError } from "../utils/httpError.js";

const NEWEST = { createdAt: -1 };

/** Passport numbers are needed on flights through passport control, and not kept for any other trip. */
const passportsFor = (ticket, passengers) => {
  if (!ticket.needsPassport) return null;
  if (passengers.some(({ passport }) => !passport)) {
    throw new HttpError(400, "Enter the passport number of each passenger.");
  }
  return passengers.map(({ passport }) => passport);
};

/** Holds the seats of one trip. Gives the booking and its trip. */
const holdSeats = async (forSale, { user, leg, passengers, phone, now }, session) => {
  const { ticketId, classKey, selectedSeats, boardingPoint } = leg;
  const { tickets, bookings } = getCollections();
  // Changing the trip first makes requests for the same trip wait for each other, so two people can
  // never both get the last seat. It must be a real change: a counter always is, a time may not be.
  const ticket = await tickets.findOneAndUpdate(
    { ...forSale, _id: ticketId },
    { $inc: { requestCount: 1 } },
    { session },
  );
  if (!ticket) throw new HttpError(404, "This trip is not on sale.");
  if (hasLeft(ticket)) throw new HttpError(409, "This trip has left.");
  // One unpaid booking per trip, so nobody can keep a whole bus from being sold.
  const waiting = { userId: user._id, ticketId, status: "held", holdUntil: { $gt: now } };
  if (await bookings.findOne(waiting, { session })) {
    throw new HttpError(409, "You have seats on this trip waiting for payment. Pay for them or let them go first.");
  }
  const { name, price, item } = checkChoice(ticket, await seatUseOf(ticketId, session), leg);
  const booking = {
    _id: new ObjectId(),
    userId: user._id,
    ticketId,
    classKey,
    // Kept with the booking, so it reads the same whatever happens to the trip later.
    className: name,
    item,
    quantity: selectedSeats.length,
    totalPrice: price * selectedSeats.length,
    selectedSeats,
    passengers: passengers.map((passenger) => ({ name: passenger.name })),
    phone,
    ...boardingFor(ticket, boardingPoint),
    status: "held",
    holdUntil: holdEnds(ticket, now),
    createdAt: now,
    updatedAt: now,
  };
  return { ticket, booking, passports: passportsFor(ticket, passengers) };
};

/** Holds the seats for a short time, for a return trip on both trips or on none. They are sold once paid for. */
export const createBooking = async (req, res) => {
  const { passengers, phone, back, ...there } = req.body;
  const forSale = await onSale();
  const now = new Date();

  const held = await inTransaction(async (session) => {
    const legs = [];
    for (const leg of back ? [there, back] : [there]) {
      legs.push(await holdSeats(forSale, { user: req.user, leg, passengers, phone, now }, session));
    }
    const list = legs.map(({ booking }) => booking);
    if (back) {
      checkOrder(...legs.map(({ ticket }) => ticket));
      pairUp(...list);
      // They are paid for together, so the time runs out for both at once.
      const holdUntil = new Date(Math.min(...list.map((booking) => booking.holdUntil)));
      for (const booking of list) booking.holdUntil = holdUntil;
    }
    await getCollections().bookings.insertMany(list, { session });
    for (const { booking, passports } of legs) if (passports) await savePassports(booking, passports, session);
    return list;
  });
  const [booking, bookingBack] = await withDetails(held, { forTraveller: true });
  res.status(201).json({
    success: true,
    message: `Pay within ${HOLD_MINUTES} minutes to keep these seats.`,
    booking,
    ...(bookingBack && { back: bookingBack }),
  });
};

export const getUserBookings = async (req, res) => {
  const list = await getCollections().bookings.find({ userId: req.user._id }).sort(NEWEST).toArray();
  res.json({ success: true, bookings: await withDetails(list, { forTraveller: true }) });
};

/** For the traveller who made it, the vendor who sells it, and admins. Nobody else learns that it exists. */
export const getBookingById = async (req, res) => {
  const found = await getCollections().bookings.findOne({ _id: req.ids.bookingId });
  const { user } = req;
  const own = found?.userId.equals(user._id);
  const [booking] = found ? await withDetails([found], { forTraveller: own && user.role !== "admin" }) : [];
  const sells = user.role === "vendor" && booking?.ticket?.vendorEmail === user.email;
  if (!booking || !(own || sells || user.role === "admin")) throw new HttpError(404, "We can't find this booking.");
  res.json({ success: true, booking });
};

/** Lets held seats go before the time runs out, for a return trip on both trips. A payment that went through meanwhile still counts. */
export const cancelBooking = (stripe) => async (req, res) => {
  const { bookings } = getCollections();
  const booking = await bookings.findOne({ _id: req.ids.bookingId, userId: req.user._id });
  if (!booking) throw new HttpError(404, "We can't find this booking.");
  if (booking.status !== "held") throw new HttpError(409, "Only seats waiting for payment can be let go.");

  if (booking.paymentIntentId) {
    const intent = await findIntent(stripe, booking.paymentIntentId);
    if (paysFor(intent, booking)) {
      await recordPayment(stripe, booking, intent);
      throw new HttpError(409, "You have paid for these seats already. Your ticket is in My bookings.");
    }
    // Stops the card form from taking money for seats that are let go.
    await stripe.paymentIntents.cancel(booking.paymentIntentId).catch(() => {});
  }
  const now = new Date();
  const { matchedCount } = await inTransaction((session) =>
    bookings.updateMany(
      { ...sameOrder(booking), status: "held" },
      { $set: { status: "cancelled", cancelledAt: now, updatedAt: now } },
      { session },
    ),
  );
  if (!matchedCount) throw new HttpError(409, "Only seats waiting for payment can be let go.");
  res.json({ success: true, message: "Seats let go" });
};

/**
 * Cancels a paid ticket, or only some of its `seats`, and gives back what the rules allow. `refund` is the amount the
 * traveller was shown.
 */
export const cancelPaidTicket = (stripe) => async (req, res) => {
  const booking = await getCollections().bookings.findOne({ _id: req.ids.bookingId, userId: req.user._id });
  if (!booking) throw new HttpError(404, "We can't find this booking.");
  const { refund, seats } = req.body;
  // Seats that are not in the booking any more never count as "all of them": cancelSeats turns them down.
  const isAll = !seats || booking.selectedSeats.every((seat) => seats.includes(seat));
  const done = isAll ? await cancelTicket(stripe, booking, refund) : await cancelSeats(stripe, booking, seats, refund);
  const { isWaiting, booking: left } = done;
  const amount = done.amount + (done.fees ?? 0);
  const [details] = left ? await withDetails([left], { forTraveller: true }) : [];
  const what = isAll ? "Ticket cancelled" : "Seats cancelled";
  const message = isWaiting
    ? `${what}. We could not send your ${euros(amount)} yet, but it is on our list.`
    : amount
      ? `${what}. ${euros(amount)} is on its way to your card.`
      : what;
  res.json({ success: true, message, refund: { amount, isWaiting }, ...(details && { booking: details }) });
};

/** Who a ticket is for and whether they may board. Changes nothing, so looking twice does no harm. */
export const checkVendorTicket = async (req, res) => {
  res.json({ success: true, ...(await checkTicket(req.user, req.body.code)) });
};

export const boardPassengers = async (req, res) => {
  await board(req.user, req.ids.bookingId);
  res.json({ success: true, message: "Checked in" });
};

/** Vendors call people whose trip was cancelled. For a ticket someone gave back, they only need the money. */
const forVendor = ({ passengers, phone, user, changes, ...booking }) =>
  booking.cancelledBy === "traveller" ? booking : { ...booking, phone, user, passengers, changes };

/** The bookings people paid for on a vendor's trips: those that stand, and those that were cancelled later. */
export const getVendorBookings = async (req, res) => {
  const { tickets, bookings } = getCollections();
  const ticketIds = await tickets.distinct("_id", { vendorEmail: req.user.email });
  const list = await bookings
    .find({ ticketId: { $in: ticketIds }, status: { $in: ["paid", "ticketCancelled"] } })
    .sort({ paidAt: -1 })
    .toArray();
  const all = await withDetails(list);
  res.json({
    success: true,
    bookings: all.filter(({ status }) => status === "paid"),
    cancelled: all.filter(({ status }) => status !== "paid").map(forVendor),
  });
};
