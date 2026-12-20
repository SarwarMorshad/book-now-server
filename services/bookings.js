import { getCollections } from "../config/db.js";
import { PUBLIC_FIELDS } from "./tickets.js";

const byId = (list) => new Map(list.map((item) => [item._id.toString(), item]));

/** Adds the ticket and the traveller to each booking. Travellers do not get the vendor's email. */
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
  return bookings.map((booking) => ({
    ...booking,
    ticket: ticketOf.get(booking.ticketId.toString()) ?? null,
    user: userOf.get(booking.userId.toString()) ?? null,
  }));
};
