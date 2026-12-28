import { leavesAt } from "./tickets.js";

const DAY = 24 * 3600000;

/** What changing a booking costs in euros, however many things change at once. The website explains it too. */
export const CHANGE_FEE = 3;

/**
 * Tickets can be changed until a day before the trip. Any later, and someone could move a trip that
 * is about to leave and then cancel it for more money than the refund rules allow.
 */
export const canChange = ({ status, boardedAt }, ticket, now = new Date()) =>
  status === "paid" && !boardedAt && ticket.verificationStatus !== "cancelled" && leavesAt(ticket) - now > DAY;
