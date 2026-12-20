import { getCollections } from "../config/db.js";
import { HttpError } from "../utils/httpError.js";

/** The most seats one trip can have. A bus always shows all 40 on its plan. */
export const MOST_SEATS = { bus: 40, train: 900, launch: 600, plane: 240 };

const HOLDING = ["pending", "accepted"];

/**
 * How each trip's seats are used: `held` for requests that are not paid yet, `sold` for paid ones,
 * and the seat numbers `taken` by either. A trip's `quantity` goes down when a booking is paid,
 * so the seats someone can still ask for are `quantity - held`.
 */
export const seatUse = async (ticketIds, session) => {
  const bookings = await getCollections()
    .bookings.find(
      { ticketId: { $in: ticketIds }, status: { $in: [...HOLDING, "paid"] } },
      { projection: { ticketId: 1, quantity: 1, status: 1, selectedSeats: 1 }, session },
    )
    .toArray();
  const uses = new Map(ticketIds.map((id) => [id.toString(), { held: 0, sold: 0, taken: [] }]));
  for (const { ticketId, quantity, status, selectedSeats = [] } of bookings) {
    const use = uses.get(ticketId.toString());
    use[HOLDING.includes(status) ? "held" : "sold"] += quantity;
    use.taken.push(...selectedSeats.map(Number));
  }
  return uses;
};

export const seatUseOf = async (ticketId, session) => (await seatUse([ticketId], session)).get(ticketId.toString());

/** How many numbered seats the plan of a trip shows. */
export const seatCount = ({ transportType, quantity }, { sold, taken }) =>
  transportType === "bus" ? MOST_SEATS.bus : Math.max(quantity + sold, ...taken);

/** Shows the public how many seats are free, not how many are unpaid. */
export const withFreeSeats = async (tickets) => {
  const uses = await seatUse(tickets.map(({ _id }) => _id));
  return tickets.map((ticket) => ({
    ...ticket,
    quantity: Math.max(0, ticket.quantity - uses.get(ticket._id.toString()).held),
  }));
};

/** Checks the seats someone asks for. Call it in a transaction that has already written to the trip. */
export const checkChoice = (ticket, use, { quantity, selectedSeats }) => {
  if (selectedSeats.length !== quantity) throw new HttpError(400, "Choose your seats on the seat plan.");
  if (Math.max(...selectedSeats) > seatCount(ticket, use)) throw new HttpError(400, "Choose your seats again.");
  const clash = selectedSeats.filter((seat) => use.taken.includes(seat));
  if (clash.length) {
    throw new HttpError(409, "Someone just took one of these seats. Choose again.");
  }
  if (ticket.quantity - use.held < quantity) throw new HttpError(409, "There are not enough seats left.");
};

/** Checks the number of seats a vendor offers. `use` is left out for a new trip. */
export const checkOffer = ({ transportType, quantity }, { held, sold } = { held: 0, sold: 0 }) => {
  const most = MOST_SEATS[transportType];
  if (quantity + sold > most) {
    const already = sold ? `, and ${sold} of them are sold` : "";
    throw new HttpError(400, `A ${transportType} can have at most ${most} seats${already}.`);
  }
  if (quantity < held) {
    throw new HttpError(409, `Travellers have asked for ${held} of these seats, so you can't offer fewer.`);
  }
};
