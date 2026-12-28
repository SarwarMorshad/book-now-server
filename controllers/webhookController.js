import { ObjectId } from "mongodb";
import { getCollections } from "../config/db.js";
import { recordChange } from "../services/changes.js";
import { paysFor, recordPayment } from "../services/payments.js";
import { HttpError } from "../utils/httpError.js";

const eventFrom = (stripe, req) => {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  // Not a 4xx or a 200: Stripe keeps trying for days, so no payment is missed while this is being set up.
  if (!secret) throw new HttpError(503, "Payment messages are not set up yet.");
  try {
    return stripe.webhooks.constructEvent(req.body, req.get("stripe-signature"), secret);
  } catch {
    throw new HttpError(400, "This message is not from Stripe.");
  }
};

/**
 * Stripe tells us about each finished payment itself, so a ticket is recorded even when the browser closed.
 * Stripe can send a message twice, late, or while the browser confirms the same payment. Any answer but 2xx
 * makes it try again.
 */
export const stripeWebhook = (stripe) => async (req, res) => {
  const event = eventFrom(stripe, req);
  if (event.type === "payment_intent.succeeded") {
    const intent = event.data.object;
    const { bookingId, changedBooking } = intent.metadata ?? {};
    const id = bookingId ?? changedBooking;
    const booking = ObjectId.isValid(id) && (await getCollections().bookings.findOne({ _id: new ObjectId(id) }));
    if (booking && (changedBooking || paysFor(intent, booking))) {
      try {
        if (changedBooking) await recordChange(stripe, booking._id, intent);
        else await recordPayment(stripe, booking, intent);
      } catch (error) {
        // The money went back to the traveller. That is dealt with, so Stripe need not try again.
        if (error.status !== 409) throw error;
      }
    } else {
      console.warn("Stripe webhook: no booking matches payment", intent.id);
    }
  }
  res.json({ received: true });
};
