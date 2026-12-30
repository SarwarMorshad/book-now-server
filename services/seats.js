import { getCollections } from "../config/db.js";
import { HttpError } from "../utils/httpError.js";
import { isHeld, keepsSeats } from "./bookings.js";
import { planOf, seatNames } from "./classes.js";

/** For each trip, the names of the seats that are held or paid, and how many bookings keep them. */
export const seatUse = async (ticketIds, session, except) => {
  const bookings = await getCollections()
    .bookings.find(
      {
        _id: { $ne: except },
        $or: [
          { ticketId: { $in: ticketIds }, ...keepsSeats() },
          { "change.ticketId": { $in: ticketIds }, status: "paid" },
        ],
      },
      { projection: { ticketId: 1, selectedSeats: 1, change: 1 }, session },
    )
    .toArray();
  const uses = new Map(ticketIds.map((id) => [id.toString(), { bookings: 0, taken: new Set() }]));
  const keep = (ticketId, seats) => {
    const use = uses.get(ticketId.toString());
    if (!use) return;
    use.bookings += 1;
    for (const seat of seats) use.taken.add(seat);
  };
  for (const { ticketId, selectedSeats, change } of bookings) {
    // Someone who is changing keeps the old seats, and holds the new ones while they pay, maybe on another trip.
    const waiting = isHeld(change) ? (change.selectedSeats ?? []) : [];
    if (isHeld(change) && change.ticketId) {
      keep(ticketId, selectedSeats);
      keep(change.ticketId, waiting);
    } else keep(ticketId, [...selectedSeats, ...waiting]);
  }
  return uses;
};

/** `except` leaves one booking out, to check whether its seats are still free. */
export const seatUseOf = async (ticketId, session, except) =>
  (await seatUse([ticketId], session, except)).get(ticketId.toString());

/**
 * Adds how many places a trip has (`seats`) and how many are free (`quantity`), for each class and in all,
 * and whether anyone has booked (`isBooked`).
 */
export const withSeats = async (tickets) => {
  const uses = await seatUse(tickets.map(({ _id }) => _id));
  // Many trips in a list are alike, above all the days of a regular trip. Their seats are drawn once.
  const plans = new Map();
  const planFor = (ticket) => {
    const like = JSON.stringify([ticket.transportType, ticket.classes]);
    if (!plans.has(like)) {
      plans.set(
        like,
        planOf(ticket).map(({ sections, ...kind }) => ({ kind, names: seatNames({ sections }) })),
      );
    }
    return plans.get(like);
  };
  return tickets.map((ticket) => {
    const { taken, bookings } = uses.get(ticket._id.toString());
    const classes = planFor(ticket).map(({ kind, names }, i) => {
      const free = ticket.isClosed ? 0 : names.filter((name) => !taken.has(name)).length;
      return { ...kind, units: ticket.classes[i].units, seats: names.length, free };
    });
    const sum = (field) => classes.reduce((total, kind) => total + kind[field], 0);
    return { ...ticket, classes, seats: sum("seats"), quantity: sum("free"), isBooked: bookings > 0 };
  });
};

/** Whether a class of a trip has these seats and nobody else took them. */
export const areFree = (ticket, { taken }, { classKey, selectedSeats }) => {
  const kind = planOf(ticket).find(({ key }) => key === classKey);
  const names = new Set(kind ? seatNames(kind) : []);
  return selectedSeats.every((seat) => names.has(seat) && !taken.has(seat));
};

/** Checks the seats someone asks for and returns their class. Call it in a transaction that changed the trip. */
export const checkChoice = (ticket, { taken }, { classKey, selectedSeats }) => {
  if (ticket.isClosed) throw new HttpError(409, "The vendor has stopped selling this trip.");
  const kind = planOf(ticket).find(({ key }) => key === classKey);
  if (!kind) throw new HttpError(400, "Choose a class.");
  const names = new Set(seatNames(kind));
  if (!selectedSeats.every((seat) => names.has(seat))) throw new HttpError(400, "Choose your seats again.");
  if (selectedSeats.some((seat) => taken.has(seat))) {
    throw new HttpError(409, `Someone just took one of these ${kind.item}s. Choose again.`);
  }
  return kind;
};
