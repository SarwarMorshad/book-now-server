import { ObjectId } from "mongodb";
import { getCollections, inTransaction } from "../config/db.js";
import { HttpError } from "../utils/httpError.js";
import { stopChange } from "./changes.js";
import { cents } from "./ledger.js";
import { keepPassports } from "./passports.js";
import { refundFor, sendRefunds } from "./refunds.js";

/** The price of `count` seats of a booking. They all cost the same. */
const priceOf = ({ totalPrice, selectedSeats }, count) => cents((totalPrice * count) / selectedSeats.length) / 100;

/** Checks that these seats can be cancelled, and says what they cost and what comes back. */
const check = async (booking, seats, expected) => {
  const price = priceOf(booking, seats.length);
  const { refund } = await refundFor(booking, expected, price);
  if (!seats.every((seat) => booking.selectedSeats.includes(seat))) {
    throw new HttpError(409, "These are not your seats any more. Load the page again.");
  }
  return { price, refund };
};

/**
 * Cancels some seats of a paid ticket, and the others stay as they are. It is kept with the changes of the booking:
 * the price of the seats goes off, and `fee` is the part that is not given back. That way the refund comes out of the
 * right payments and the ticket gets a new code. Gives the `booking` that is left. `expected` is the refund the
 * traveller agreed to.
 */
export const cancelSeats = async (stripe, booking, seats, expected) => {
  const { bookings } = getCollections();
  await check(booking, seats, expected);
  // The change was meant for everyone, so it can't go on.
  await stopChange(stripe, booking);

  const { refund, changed } = await inTransaction(async (session) => {
    const current = await bookings.findOne({ _id: booking._id }, { session });
    const { price, refund } = await check(current, seats, expected);
    if (current.change || seats.length === current.selectedSeats.length) {
      throw new HttpError(409, "This booking was just changed somewhere else. Load the page again.");
    }
    const { selectedSeats, passengers = [], quantity, totalPrice } = current;
    const stays = (_, i) => !seats.includes(selectedSeats[i]);
    const now = new Date();
    const fee = (cents(price) - cents(refund.amount)) / 100;
    const done = {
      _id: new ObjectId(),
      cancelled: seats,
      fee,
      difference: -price,
      paidAt: now,
      before: { selectedSeats, passengers, quantity, totalPrice },
      ...(refund.amount && { back: { status: "waiting" } }),
    };
    await keepPassports(booking._id, stays, session);
    const changed = await bookings.findOneAndUpdate(
      { _id: booking._id },
      {
        $set: {
          selectedSeats: selectedSeats.filter(stays),
          passengers: passengers.filter(stays),
          quantity: quantity - seats.length,
          totalPrice: (cents(totalPrice) - cents(price)) / 100,
          updatedAt: now,
        },
        // Not in `feesPaid`: that comes back when the whole trip is cancelled, and this does not.
        $inc: { keptFees: fee },
        $push: { changes: done },
      },
      { returnDocument: "after", session },
    );
    return { refund, changed };
  });
  const { waiting } = refund.amount ? await sendRefunds(stripe, { _id: booking._id }) : { waiting: 0 };
  return { ...refund, booking: changed, isWaiting: waiting > 0 };
};
