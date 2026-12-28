import { leavesAt } from "./tickets.js";

export const DAY = 24 * 3600000;

/** What each kind of change costs in euros (see paidKinds in changes.js). The website explains it too. */
export const CHANGE_FEE = 3;
const LEAST = 0.5; // Stripe takes no smaller payment.

/**
 * The fee for a number of kinds of change, when the price changes by `difference` too. It is lower when only a few
 * cents would be left to pay.
 */
export const feeWith = (kinds, difference) => {
  const fee = kinds * CHANGE_FEE;
  const due = fee + difference;
  return due > 0 && due < LEAST ? -difference : fee;
};

/**
 * Tickets can be changed until a day before the trip. Any later, and someone could move a trip that
 * is about to leave and then cancel it for more money than the refund rules allow.
 */
export const canChange = ({ status, boardedAt }, ticket, now = new Date()) =>
  status === "paid" && !boardedAt && ticket.verificationStatus !== "cancelled" && leavesAt(ticket) - now > DAY;
