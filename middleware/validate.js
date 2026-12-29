import { ObjectId } from "mongodb";
import { z } from "zod";
import { CLASSES } from "../services/classes.js";
import { SORT_NAMES } from "../services/tripSearch.js";
import { HttpError } from "../utils/httpError.js";

const TRANSPORT = Object.keys(CLASSES);

const text = (name, max = 120) =>
  z.string(`Enter the ${name}.`).trim().min(1, `Enter the ${name}.`).max(max, `The ${name} is too long.`);
const picture = z.union(
  [z.literal(""), z.url({ protocol: /^https?$/ }).max(2048)],
  "This picture address does not work.",
);
const clock = z.string("Choose the time.").regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Choose the time.");
const id = z
  .string("This address is not complete.")
  .regex(/^[0-9a-f]{24}$/i, "We can't find this.")
  .transform((value) => new ObjectId(value));

// What someone looks for comes from the address bar, so anything odd is left out instead of refused.
const typed = z.string().trim().max(100).catch("");
const day = z.iso.date().catch("");
const page = z.coerce.number().int().min(1).max(100000).catch(1);

export const tripSearch = z.object({
  from: typed,
  to: typed,
  on: day,
  by: z.enum(TRANSPORT).or(z.literal("")).catch(""),
  inClass: typed,
  sort: z.enum(SORT_NAMES).catch("soonest"),
  // For the trip back: only trips that leave after this moment and have room for this many people.
  after: z.iso.datetime().catch(""),
  people: z.coerce.number().int().min(1).max(10).catch(1),
  page,
});
export const timetableSearch = z.object({ from: typed, on: day });
export const listSearch = z.object({ show: typed, text: typed, page });

export const login = z.object({ idToken: z.string("Log in again to continue.").min(1).max(5000) });

export const profile = z.object({ name: text("name", 80), photoURL: picture.default("") });

export const role = z.object({ role: z.enum(["user", "vendor", "admin"], "Choose a role.") });

/** When the admin's copy of a trip was last changed. Null for old trips that never had a time. */
export const ticketSeen = z.object({
  seen: z.iso
    .datetime("Load the page again, then check the trip.")
    .transform((value) => new Date(value))
    .nullable(),
});

const passenger = z.object({
  name: text("name of each passenger", 80),
  passport: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9]{6,12}$/, "Enter each passport number as it is printed.")
    .optional(),
});

const seats = z
  .array(z.string().max(8), "Choose your seats again.")
  .min(1, "Choose at least 1 seat.")
  .max(10, "You can book 10 seats at most.")
  .refine((names) => new Set(names).size === names.length, "Choose each seat once.");
// One for each seat or cabin, in the same order.
const passengers = z.array(passenger, "Enter the name of each passenger.").max(10);
const boardingPoint = z.string().trim().max(60);
const phone = z
  .string("Enter a phone number.")
  .trim()
  .regex(/^\+?\d[\d -]{6,18}$/, "Enter a phone number we can call.");

const leg = z.object({
  ticketId: id,
  classKey: z.string("Choose a class.").max(40),
  selectedSeats: seats,
  // Needed when the trip has boarding points. Checked against them in createBooking.
  boardingPoint: boardingPoint.optional(),
});
/** `back` makes it a return trip, for the same people. */
export const booking = leg
  .extend({ passengers, phone, back: leg.optional() })
  .refine(({ passengers, selectedSeats }) => passengers.length === selectedSeats.length, {
    message: "Enter the name of each passenger.",
  })
  .refine(({ back, selectedSeats }) => !back || back.selectedSeats.length === selectedSeats.length, {
    message: "Choose as many seats for the trip back as for the trip there.",
  });

export const phoneChange = z.object({ phone });
/** For the trips a booking can move to. */
export const otherTripSearch = z.object({ classKey: typed, page });
/**
 * What someone wants to change, and the `fee` and price `difference` they were shown. Anything left out stays as
 * it is. `ticketId` is another trip.
 */
export const bookingChange = z.object({
  fee: z.number("Check the fee and try again."),
  difference: z.number("Check the price and try again.").default(0),
  ticketId: id.optional(),
  classKey: z.string("Choose a class.").max(40).optional(),
  selectedSeats: seats.optional(),
  passengers: passengers.optional(),
  boardingPoint: boardingPoint.optional(),
});

/** `seats` are the ones to cancel. Without them it is the whole ticket. */
export const ticketReturn = z.object({
  refund: z.number("Check the refund and try again.").min(0),
  seats: seats.optional(),
});

export const ticketCheck = z.object({ code: text("booking number") });

export const paymentStart = z.object({ bookingId: id });
const paymentIntentId = z.string("The payment is missing.").regex(/^pi_\w+$/, "The payment is missing.");
export const paymentDone = z.object({ bookingId: id, paymentIntentId });
export const changePaid = z.object({ paymentIntentId });

// Only these fields can come from a vendor. Anything else in the request is dropped.
const ticket = z.object({
  title: text("ticket name"),
  fromLocation: text("city it leaves from"),
  toLocation: text("city it goes to"),
  transportType: z.enum(TRANSPORT, "Choose how people travel."),
  classes: z
    .array(
      z.object({
        key: z.string("Choose a class.").max(40),
        price: z
          .number("Enter the price.")
          .min(1, "The price must be at least €1.")
          .max(100000, "This price is too high."),
        units: z.int("Enter how many there are.").min(1, "Enter 1 or more.").default(1),
      }),
      "Add at least one class.",
    )
    .min(1, "Add at least one class."),
  isClosed: z.boolean(),
  departureDate: z.coerce.date("Choose the date."),
  departureTime: clock,
  durationMinutes: z
    .int("Enter when it arrives.")
    .min(10, "It must arrive at least 10 minutes after it leaves.")
    .max(4320, "A trip can take 3 days at most."),
  // A coach, train or flight number, or the name of a ferry.
  serviceNumber: z.string().trim().max(40, "The number is too long."),
  boardingPoints: z
    .array(z.object({ place: text("place to board", 60), time: clock }), "Add the boarding points again.")
    .max(8, "Add 8 boarding points at most.")
    .refine((points) => new Set(points.map(({ place }) => place)).size === points.length, "Name each place once."),
  perks: z.array(z.string().trim().min(1).max(60)).max(30),
  imageUrl: picture,
});
export const newTicket = ticket.extend({
  perks: ticket.shape.perks.default([]),
  imageUrl: picture.default(""),
  isClosed: z.boolean().default(false),
  serviceNumber: ticket.shape.serviceNumber.default(""),
  boardingPoints: ticket.shape.boardingPoints.default([]),
});
export const ticketChanges = ticket.partial();

/** A trip that runs every week. It arrives by the clock, so summer and winter time need no thought. */
export const regularTrip = newTicket.omit({ departureDate: true, durationMinutes: true, isClosed: true }).extend({
  // Monday is 1 and Sunday is 7.
  days: z
    .array(z.int().min(1).max(7), "Choose the days it runs.")
    .min(1, "Choose at least one day.")
    .max(7)
    .refine((days) => new Set(days).size === days.length, "Choose each day once.")
    .transform((days) => days.toSorted()),
  firstDay: z.iso.date("Choose the first day."),
  lastDay: z.iso.date("Choose the last day.").or(z.literal("")).default(""),
  arrivalTime: clock,
  arrivalDays: z.int("Choose the day it arrives.").min(0).max(3).default(0),
});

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
