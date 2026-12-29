import { getCollections } from "../config/db.js";
import { ticketCode } from "./boarding.js";
import { canChange, CHANGE_FEE } from "./changeRules.js";
import { refundNow } from "./refundRules.js";
import { leavesAt, PUBLIC_FIELDS } from "./tickets.js";

/** How long someone has to pay before their seats go back on sale. */
export const HOLD_MINUTES = 15;
// Seats stay kept a little longer than people are told, so a payment already under way still finds them.
const GRACE = 2 * 60000;

export const holdEnds = (ticket, now = new Date()) =>
  new Date(Math.min(now.getTime() + HOLD_MINUTES * 60000, leavesAt(ticket).getTime()));

/** True while the seats of a change (`booking.change`) are held. */
export const isHeld = (change) => change?.holdUntil > new Date(Date.now() - GRACE);

/** A filter for the bookings that keep their seats: paid, or held and not run out. */
export const keepsSeats = () => ({
  $or: [{ status: "paid" }, { status: "held", holdUntil: { $gt: new Date(Date.now() - GRACE) } }],
});

/** A held booking whose time ran out reads as expired. Held ones tell how many seconds are left. */
const shownStatus = ({ status, holdUntil }, now) => {
  if (status !== "held") return { status };
  const secondsLeft = Math.floor((holdUntil - now) / 1000);
  return secondsLeft > 0 ? { status, secondsLeft } : { status: "expired" };
};

/** The change that waits for its fee, while there is time to pay. */
const shownChange = (change, now) => {
  const secondsLeft = Math.floor((change?.holdUntil - now) / 1000);
  return secondsLeft > 0 ? { ...change, secondsLeft } : undefined;
};

const byId = (list) => new Map(list.map((item) => [item._id.toString(), item]));

/** Adds the ticket and the traveller to each booking. Travellers do not get the vendor's email, but
 * they do get the code for the QR on a paid ticket, and what cancelling it now would give back (`refundNow`,
 * null once the ticket is used or the trip has left). `changeFee` is what each kind of change costs, null when it is
 * too late for one, and `change` is the one they are paying for. */
export const withDetails = async (bookings, { forTraveller = false } = {}) => {
  const { tickets, users } = getCollections();
  const [ticketList, userList] = await Promise.all([
    tickets
      .find({ _id: { $in: bookings.map((b) => b.ticketId) } }, { projection: forTraveller ? PUBLIC_FIELDS : {} })
      .toArray(),
    users
      .find({ _id: { $in: bookings.map((b) => b.userId) } }, { projection: { name: 1, email: 1, photoURL: 1 } })
      .toArray(),
  ]);
  const ticketOf = byId(ticketList);
  const userOf = byId(userList);
  const now = new Date();
  return bookings.map((booking) => {
    const ticket = ticketOf.get(booking.ticketId.toString()) ?? null;
    return {
      ...booking,
      change: forTraveller ? shownChange(booking.change, now) : undefined,
      // A vendor need not know what else someone booked.
      pair: forTraveller ? booking.pair : undefined,
      ...shownStatus(booking, now),
      ...(forTraveller &&
        booking.status === "paid" && {
          ticketCode: ticketCode(booking),
          refundNow: ticket && !booking.boardedAt ? refundNow(ticket, booking, now) : null,
          changeFee: ticket && canChange(booking, ticket, now) ? CHANGE_FEE : null,
        }),
      ticket,
      user: userOf.get(booking.userId.toString()) ?? null,
    };
  });
};
