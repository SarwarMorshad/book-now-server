/*
 * What someone paid for a booking and what went back. The ticket is paid first (`paymentIntentId`), and later
 * changes can add payments or give money back, so one refund can come out of several payments.
 */

export const cents = (amount) => Math.round(amount * 100);
const sum = (list) => list.reduce((total, amount) => total + amount, 0);

/** What a change costs in all, in cents. Below zero that much goes back. */
export const dueFor = ({ fee, difference = 0 }) => cents(fee) + cents(difference);

const paymentsOf = ({ paymentIntentId, totalPrice, changes = [] }) => [
  // `totalPrice` is the price now. The first payment was for the price before all changes.
  { paymentIntentId, amount: cents(totalPrice) - sum(changes.map(({ difference = 0 }) => cents(difference))) },
  ...changes
    .filter((change) => dueFor(change) > 0)
    .map((change) => ({ paymentIntentId: change.paymentIntentId, amount: dueFor(change) })),
];

/** Each time money goes back, the oldest first. `what` is the id of a change, or "cancel" for the whole ticket. */
const backsOf = ({ changes = [], refund }) => [
  ...changes
    .filter((change) => dueFor(change) < 0)
    .map((change) => ({ what: change._id.toString(), amount: -dueFor(change), status: change.back.status })),
  ...(refund
    ? [{ what: "cancel", amount: cents(refund.amount) + cents(refund.fees ?? 0), status: refund.status }]
    : []),
];

/**
 * Says for each of those which `parts` come out of which payment, in cents. Always gives the same answer for the
 * same booking, so a refund that is tried again takes nothing twice.
 */
export const moneyBack = (booking) => {
  const payments = paymentsOf(booking);
  return backsOf(booking).map(({ amount, ...back }) => {
    let owed = amount;
    const parts = [];
    for (const payment of payments) {
      const part = Math.min(owed, payment.amount);
      if (part > 0) parts.push({ paymentIntentId: payment.paymentIntentId, amount: part });
      payment.amount -= part;
      owed -= part;
    }
    return { ...back, parts };
  });
};

/** A filter for the bookings with money that Stripe did not take back yet. */
export const WAITING_REFUND = {
  $or: [{ "refund.status": "waiting" }, { "changes.back.status": "waiting" }],
};
