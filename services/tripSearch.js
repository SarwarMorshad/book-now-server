import { getCollections } from "../config/db.js";
import { citiesFor } from "./places.js";
import { keepFilled, oncePerRegular, withWeekdays } from "./regularTrips.js";
import { withSeats } from "./seats.js";
import { hasLeft, leavesAt, onSale, PUBLIC_FIELDS } from "./tickets.js";

const PER_PAGE = 10;
const ON_HOME = 4;
const DAY = 86400000;

/** Working out when a trip leaves is slow, so it is done once for each trip and not at every comparison. */
const byTime = (trips) =>
  trips
    .map((trip) => [+leavesAt(trip), trip])
    .sort(([a], [b]) => a - b)
    .map(([, trip]) => trip);
const SORTS = {
  soonest: () => 0,
  cheapest: (a, b) => a.price - b.price,
  dearest: (a, b) => b.price - a.price,
};
export const SORT_NAMES = Object.keys(SORTS);

const dayOf = (trip) => new Date(trip.departureDate).toISOString().slice(0, 10);
const canBook = (trip) => trip.quantity > 0;

// A departure day is stored as midnight UTC, so what leaves on it can be more than a day away from that moment.
const near = (moment, days) => new Date(+moment + days * DAY);
// A day of a regular trip that the vendor took off sale is as if it did not run.
const RUNNING = { $or: [{ regularId: { $exists: false } }, { isClosed: false }] };

/** A filter for trips that may still leave and fit `filter`. Some of them can have left in the last two days. */
const toCome = async (filter) => {
  await keepFilled();
  return { $and: [await onSale(), RUNNING, { departureDate: { $gte: near(new Date(), -2) } }, filter] };
};

/** These trips without those that left, with their seats, soonest first. */
const read = async (filter) => {
  const trips = await getCollections().tickets.find(filter, { projection: PUBLIC_FIELDS }).sort({ _id: 1 }).toArray();
  return withSeats(byTime(trips.filter((trip) => !hasLeft(trip))));
};

// Every regular trip runs at least once in this many days, unless it starts later or its days are taken off sale.
const SOON = 9;

/**
 * The trips that leave after `after` and that `fits` accepts, soonest first. Of a regular trip these are only its
 * next days, and all of its days when none of the next ones has room. Reading all days each time would be slow.
 */
const nextDays = async (filter, after, fits) => {
  const all = await toCome({ $and: [filter, { departureDate: { $gte: near(after, -2) } }] });
  const until = near(after, SOON);
  const later = { departureDate: { $gte: until } };
  const [soon, ids] = await Promise.all([
    read({ $and: [all, { $or: [{ regularId: { $exists: false } }, { departureDate: { $lt: until } }] }] }),
    getCollections().tickets.distinct("regularId", { $and: [all, later, { regularId: { $exists: true } }] }),
  ]);
  const settled = new Set(soon.filter((trip) => fits(trip) && canBook(trip)).map(({ regularId }) => String(regularId)));
  const open = ids.filter((id) => !settled.has(String(id)));
  if (!open.length) return soon;
  return byTime([...soon, ...(await read({ $and: [all, later, { regularId: { $in: open } }] }))]);
};

/** The last trips that left, for people whose search finds nothing to book. */
const lastToLeave = async (filter) => {
  const trips = await getCollections()
    .tickets.find(
      { $and: [await onSale(), filter, { departureDate: { $lte: near(new Date(), 1) } }] },
      { projection: PUBLIC_FIELDS },
    )
    .sort({ departureDate: -1, _id: 1 })
    .limit(50)
    .toArray();
  return oncePerRegular(await withSeats(byTime(trips.filter(hasLeft)).reverse())).slice(0, 5);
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
  const hasRoom = (trip) => !inClass || trip.classes.some(({ name, free }) => name === inClass && free);
  const start = new Date(Math.max(Date.now(), after ? new Date(after) : 0));
  const trips = on
    ? await read(await toCome(filter))
    : await nextDays(filter, start, (trip) => fits(trip) && hasRoom(trip));
  const all = trips.filter(fits);
  const withClass = all.filter(hasRoom);
  // Without a day, a regular trip is there once. Its page has the other days.
  const found = (on ? withClass : oncePerRegular(withClass)).sort(SORTS[sort]);
  const pages = Math.max(1, Math.ceil(found.length / PER_PAGE));
  const shown = Math.min(page, pages);
  const onPage = found.slice((shown - 1) * PER_PAGE, shown * PER_PAGE);
  return {
    trips: on ? onPage : await withWeekdays(onPage),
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
  const trips = oncePerRegular(await nextDays({}, new Date(), () => true));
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

/** The trips on the first day that has any, by the clocks of the city each leaves from. */
const firstDayOf = async (filter) => {
  const all = await toCome(filter);
  const { tickets } = getCollections();
  for (let from = near(new Date(), -2); ;) {
    const next = { $and: [all, { departureDate: { $gte: from } }] };
    const [first] = await tickets
      .find(next)
      .project({ departureDate: 1 })
      .sort({ departureDate: 1 })
      .limit(1)
      .toArray();
    if (!first) return [];
    // Somewhere else the next day can begin before this one ends here, so two days are read.
    const trips = await read({ $and: [next, { departureDate: { $lte: near(first.departureDate, 1) } }] });
    if (trips.length) return trips;
    from = near(first.departureDate, 2);
  }
};

/** What leaves a city on one day. Without a city or day it is the next departure's. */
export const timetable = async ({ from, on }) => {
  const all = await toCome({});
  // Nothing on these days has left yet. Of the days before, that has to be checked for each trip.
  const sure = near(new Date(), 2);
  const [early, names] = await Promise.all([
    getCollections()
      .tickets.find({ $and: [all, { departureDate: { $lt: sure } }] })
      .project({ fromLocation: 1, departureDate: 1, departureTime: 1, fromZone: 1 })
      .toArray(),
    getCollections().tickets.distinct("fromLocation", { $and: [all, { departureDate: { $gte: sure } }] }),
  ]);
  const cities = [
    ...new Set([...names, ...early.filter((trip) => !hasLeft(trip)).map(({ fromLocation }) => fromLocation)]),
  ].sort((a, b) => a.localeCompare(b));
  const city = cities.includes(from) ? from : ((await firstDayOf({}))[0]?.fromLocation ?? "");
  const next = on ? [] : await firstDayOf({ fromLocation: city });
  const day = on || (next.length ? dayOf(next[0]) : "");
  const trips = on ? await read({ $and: [all, { fromLocation: city, departureDate: new Date(on) }] }) : next;
  return { cities, from: city, day, trips: trips.filter((trip) => dayOf(trip) === day) };
};
