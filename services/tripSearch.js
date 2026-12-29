import { getCollections } from "../config/db.js";
import { citiesFor } from "./places.js";
import { keepFilled, oncePerRegular, withWeekdays } from "./regularTrips.js";
import { withSeats } from "./seats.js";
import { hasLeft, leavesAt, onSale, PUBLIC_FIELDS } from "./tickets.js";

const PER_PAGE = 10;
const ON_HOME = 4;
const DAY = 86400000;

const byDeparture = (a, b) => leavesAt(a) - leavesAt(b);
const SORTS = {
  soonest: byDeparture,
  cheapest: (a, b) => a.price - b.price,
  dearest: (a, b) => b.price - a.price,
};
export const SORT_NAMES = Object.keys(SORTS);

const dayOf = (trip) => new Date(trip.departureDate).toISOString().slice(0, 10);
const canBook = (trip) => trip.quantity > 0;

const find = async (filter) =>
  getCollections()
    .tickets.find({ $and: [await onSale(), filter] }, { projection: PUBLIC_FIELDS })
    .sort({ departureDate: 1, _id: 1 });

/** The trips on sale that have not left yet, soonest first. */
const coming = async (filter = {}) => {
  await keepFilled();
  // A departure day is stored as midnight UTC, so the last of its trips can leave more than a day later.
  const soon = { departureDate: { $gte: new Date(Date.now() - 2 * DAY) } };
  // A day of a regular trip that the vendor took off sale is as if it did not run.
  const running = { $or: [{ regularId: { $exists: false } }, { isClosed: false }] };
  const cursor = await find({ $and: [filter, soon, running] });
  const trips = (await cursor.toArray()).filter((trip) => !hasLeft(trip));
  return (await withSeats(trips)).sort(byDeparture);
};

/** The last trips that left, for people whose search finds nothing to book. */
const lastToLeave = async (filter) => {
  const cursor = await find({ $and: [filter, { departureDate: { $lte: new Date(Date.now() + DAY) } }] });
  const trips = (await cursor.sort({ departureDate: -1, _id: 1 }).limit(50).toArray()).filter(hasLeft);
  const latest = (await withSeats(trips)).sort((a, b) => byDeparture(b, a));
  return oncePerRegular(latest).slice(0, 5);
};

/** How many trips can still be booked and the lowest price. Null when there are none. */
const offerOf = (trips) => {
  const prices = trips.filter(canBook).map(({ price }) => price);
  return prices.length ? { count: prices.length, price: Math.min(...prices) } : null;
};

/** One page of the trips that fit, with what the page around it shows. */
export const searchTrips = async ({ from, to, on, by, inClass, sort, after, people, page }) => {
  const filter = {
    ...(from && { fromLocation: { $in: citiesFor(from) } }),
    ...(to && { toLocation: { $in: citiesFor(to) } }),
    ...(on && { departureDate: new Date(on) }),
    ...(by && { transportType: by }),
  };
  const fits = (trip) =>
    (!after || leavesAt(trip) >= new Date(after)) && (people === 1 || trip.classes.some(({ free }) => free >= people));
  const all = (await coming(filter)).filter(fits);
  const hasRoom = (trip) => trip.classes.some(({ name, free }) => name === inClass && free);
  const withClass = inClass ? all.filter(hasRoom) : all;
  // Without a day, a regular trip is there once. Its page has the other days.
  const found = (on ? withClass : oncePerRegular(withClass)).sort(SORTS[sort]);
  const pages = Math.max(1, Math.ceil(found.length / PER_PAGE));
  const shown = Math.min(page, pages);
  const trips = found.slice((shown - 1) * PER_PAGE, shown * PER_PAGE);
  return {
    trips: on ? trips : await withWeekdays(trips),
    total: found.length,
    page: shown,
    pages,
    offer: offerOf(found),
    classes: by ? [...new Set(all.flatMap(({ classes }) => classes.map(({ name }) => name)))].sort() : [],
    gone: found.length ? [] : await lastToLeave(filter),
  };
};

/** The trips an admin put on the home page, or the next to leave, and what each way to travel has to offer. */
export const homeTrips = async () => {
  const trips = oncePerRegular(await coming());
  const open = trips.filter(canBook);
  const picked = open.filter(({ isAdvertised }) => isAdvertised);
  const modes = [...new Set(open.map(({ transportType }) => transportType))];
  return {
    trips: await withWeekdays(picked.length ? picked : open.slice(0, ON_HOME)),
    offers: Object.fromEntries(
      modes.map((mode) => [mode, offerOf(open.filter(({ transportType }) => transportType === mode))]),
    ),
  };
};

/** What leaves a city on one day. Without a city or day it is the next departure's. */
export const timetable = async ({ from, on }) => {
  const trips = await coming();
  const cities = [...new Set(trips.map(({ fromLocation }) => fromLocation))].sort((a, b) => a.localeCompare(b));
  const city = cities.includes(from) ? from : (trips[0]?.fromLocation ?? "");
  const fromHere = trips.filter(({ fromLocation }) => fromLocation === city);
  const day = on || (fromHere.length ? dayOf(fromHere[0]) : "");
  return { cities, from: city, day, trips: fromHere.filter((trip) => dayOf(trip) === day) };
};
