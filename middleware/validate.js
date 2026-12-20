import { ObjectId } from "mongodb";
import { z } from "zod";
import { MOST_SEATS } from "../services/seats.js";
import { HttpError } from "../utils/httpError.js";

const TRANSPORT = Object.keys(MOST_SEATS);

const text = (name, max = 120) =>
  z.string(`Enter the ${name}.`).trim().min(1, `Enter the ${name}.`).max(max, `The ${name} is too long.`);
const picture = z.union(
  [z.literal(""), z.url({ protocol: /^https?$/ }).max(2048)],
  "This picture address does not work.",
);
const id = z
  .string("This address is not complete.")
  .regex(/^[0-9a-f]{24}$/i, "We can't find this.")
  .transform((value) => new ObjectId(value));

export const login = z.object({ idToken: z.string("Log in again to continue.").min(1).max(5000) });

export const profile = z.object({ name: text("name", 80), photoURL: picture.default("") });

export const role = z.object({ role: z.enum(["user", "vendor", "admin"], "Choose a role.") });

export const booking = z.object({
  ticketId: id,
  quantity: z.int("Choose how many seats.").min(1, "Choose at least 1 seat.").max(10, "You can book 10 seats at most."),
  selectedSeats: z
    .array(
      z
        .int()
        .min(1)
        .max(Math.max(...Object.values(MOST_SEATS))),
      "Choose your seats again.",
    )
    .refine((seats) => new Set(seats).size === seats.length, "Choose each seat once.")
    .default([]),
});

export const paymentStart = z.object({ bookingId: id });
export const paymentDone = z.object({
  bookingId: id,
  paymentIntentId: z.string("The payment is missing.").regex(/^pi_\w+$/, "The payment is missing."),
});

// Only these fields can come from a vendor. Anything else in the request is dropped.
const ticket = z.object({
  title: text("ticket name"),
  fromLocation: text("city it leaves from"),
  toLocation: text("city it goes to"),
  transportType: z.enum(TRANSPORT, "Choose how people travel."),
  price: z.number("Enter the price.").min(1, "The price must be at least $1.").max(100000, "This price is too high."),
  quantity: z.int("Enter the number of seats.").min(0, "Use 0 or more seats."),
  departureDate: z.coerce.date("Choose the date."),
  departureTime: z.string("Choose the time.").regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Choose the time."),
  perks: z.array(z.string().trim().min(1).max(60)).max(30),
  imageUrl: picture,
});
export const newTicket = ticket.extend({ perks: ticket.shape.perks.default([]), imageUrl: picture.default("") });
export const ticketChanges = ticket.partial();

/** Replaces `req.body` with the checked version, or answers with the first problem. */
export const body = (schema) => (req, res, next) => {
  const { data, error } = schema.safeParse(req.body ?? {});
  if (error) throw new HttpError(400, error.issues[0].message);
  req.body = data;
  next();
};

/** For router.param: turns an id in the address into an ObjectId on `req.ids`. */
export const idParam = (req, res, next, value, name) => {
  const { data, error } = id.safeParse(value);
  if (error) throw new HttpError(404, "We can't find this.");
  req.ids = { ...req.ids, [name]: data };
  next();
};
