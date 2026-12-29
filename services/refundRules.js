import { leavesAt } from "./tickets.js";

const HOUR = 3600000;

/**
 * What a traveller gets back when they cancel: `percent` depends on the time left. When a vendor
 * cancels it is always everything. The website explains these rules too: src/utils/refunds.js there.
 */
const RULES = [
  { percent: 90, isOpen: (left) => left > 24 * HOUR },
  { percent: 50, isOpen: (left) => left >= 6 * HOUR },
];

/** The refund for cancelling now, or null when the trip has left. */
export const refundNow = (ticket, { totalPrice, pair }, now = new Date()) => {
  const left = leavesAt(ticket) - now;
  if (left <= 0) return null;
  // The vendor cancelled the other half of their return trip, so they may not need this one.
  const percent = pair?.isFree ? 100 : (RULES.find(({ isOpen }) => isOpen(left))?.percent ?? 0);
  // totalPrice * percent is the amount in cents.
  return { percent, amount: Math.round(totalPrice * percent) / 100 };
};

/** "€12", or "€10.80". */
export const euros = (amount) => `€${Number.isInteger(amount) ? amount : amount.toFixed(2)}`;
