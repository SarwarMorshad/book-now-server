import { getCollections, inTransaction } from "../config/db.js";
import { HttpError } from "../utils/httpError.js";
import { dayAfter } from "../utils/zones.js";
import { withClasses } from "./classes.js";
import { withPlaces } from "./places.js";
import { seatUse, withSeats } from "./seats.js";
import { durationOf, hasLeft, leavesAt, sameJourney } from "./tickets.js";

/**
 * A regular trip runs on the same days every week. Each of its days is an ordinary trip in `tickets` with a
 * `regularId`, so people book, change and cancel it like any other. The days of the next weeks are made here.
 */
const DAYS_AHEAD = 56;
/** How long a day that nobody ever booked is kept after it left. */
const KEEP_DAYS = 7;

const NEWEST = { createdAt: -1 };

// What an admin approves. Everything else counts at once.
const CHECKED = [
  "fromLocation",
  "toLocation",
  "days",
  "departureTime",
  "arrivalTime",
  "arrivalDays",
  "boardingPoints",
  "fromCountry",
  "toCountry",
  "fromZone",
  "toZone",
  "needsPassport",
];
const FREE = ["title", "classes", "price", "serviceNumber", "perks", "imageUrl", "firstDay", "lastDay"];
const ON_EACH_DAY = [
  "title",
  "fromLocation",
  "toLocation",
  "transportType",
  "classes",
  "price",
  "departureTime",
  "serviceNumber",
  "boardingPoints",
  "perks",
  "imageUrl",
  "fromCountry",
  "toCountry",
  "fromZone",
  "toZone",
  "needsPassport",
  "vendorName",
  "vendorEmail",
  "isAdvertised",
];
const pick = (from, fields) => Object.fromEntries(fields.map((field) => [field, from[field]]));

const today = () => new Date().toISOString().slice(0, 10);
const lastDayToSell = () => dayAfter(today(), DAYS_AHEAD);
const dayOf = ({ departureDate }) => departureDate.toISOString().slice(0, 10);
/** Monday is 1 and Sunday is 7. */
const weekday = (day) => new Date(day).getUTCDay() || 7;

const minutesOn = (regular, day) =>
  durationOf(regular, day, regular.departureTime, regular.arrivalTime, regular.arrivalDays);

/** The days in the coming weeks on which it runs and has not left yet, after the day `after`. */
const daysToSell = (regular, after = "") => {
  if (regular.verificationStatus !== "approved") return [];
  const { days, firstDay, lastDay, departureTime, fromZone } = regular;
  // It can still be yesterday or already be tomorrow in the city it leaves from.
  return Array.from({ length: DAYS_AHEAD + 2 }, (_, i) => dayAfter(today(), i - 1)).filter(
    (day) =>
      days.includes(weekday(day)) &&
      day > after &&
      day >= firstDay &&
      (!lastDay || day <= lastDay) &&
      !hasLeft({ departureDate: day, departureTime, fromZone }),
  );
};

const tripOn = (regular, day, now) => ({
  ...pick(regular, ON_EACH_DAY),
  regularId: regular._id,
  departureDate: new Date(day),
  durationMinutes: minutesOn(regular, day),
  isClosed: false,
  verificationStatus: "approved",
  createdAt: now,
  updatedAt: now,
});

/** Its days that have not left yet, except those taken away. */
const comingDays = async (regularIds, session) => {
  const trips = await getCollections()
    .tickets.find(
      {
        regularId: { $in: regularIds },
        departureDate: { $gte: new Date(dayAfter(today(), -1)) },
        verificationStatus: { $ne: "removed" },
      },
      { session },
    )
    .sort({ departureDate: 1 })
    .toArray();
  return trips.filter((trip) => !hasLeft(trip));
};

/** The ids of these trips that any booking ever named. */
const everBooked = async (ids, session) => {
  const { bookings } = getCollections();
  const [booked, wanted] = [
    await bookings.distinct("ticketId", { ticketId: { $in: ids } }, { session }),
    await bookings.distinct("change.ticketId", { "change.ticketId": { $in: ids } }, { session }),
  ];
  return new Set([...booked, ...wanted].map(String));
};

/** Takes days away that nobody has seats on. One that an old booking names stays, so that booking can be read. */
const takeAway = async (trips, session) => {
  if (!trips.length) return;
  const { tickets } = getCollections();
  const ids = trips.map(({ _id }) => _id);
  const named = await everBooked(ids, session);
  await tickets.deleteMany({ _id: { $in: ids.filter((id) => !named.has(String(id))) } }, { session });
  await tickets.updateMany(
    { _id: { $in: ids } },
    { $set: { verificationStatus: "removed", isAdvertised: false, updatedAt: new Date() } },
    { session },
  );
};

/**
 * Makes the coming days fit the regular trip after it changed. Days people have booked keep their journey and
 * their classes, and only get the new prices. A day that a journey change replaces becomes a new trip, so nobody
 * who still looks at the old one can book another time by mistake.
 */
const arrangeDays = async (regular, session) => {
  const { tickets } = getCollections();
  const now = new Date();
  // Nobody can book seats on these days while this runs. See createBooking.
  await tickets.updateMany(
    { regularId: regular._id, departureDate: { $gte: new Date(dayAfter(today(), -1)) } },
    { $inc: { requestCount: 1 } },
    { session },
  );
  const existing = await comingDays([regular._id], session);
  const uses = await seatUse(
    existing.map(({ _id }) => _id),
    session,
  );
  const wanted = new Set(daysToSell(regular));
  const closed = new Set();
  const gone = [];
  const updates = [];
  for (const trip of existing) {
    const day = dayOf(trip);
    const fresh = tripOn(regular, day, now);
    if (trip.verificationStatus === "cancelled") wanted.delete(day);
    else if (uses.get(String(trip._id)).bookings) {
      wanted.delete(day);
      const priceOf = new Map(regular.classes.map(({ key, price }) => [key, price]));
      const classes = trip.classes.map((kind) => ({ ...kind, price: priceOf.get(kind.key) ?? kind.price }));
      const price = Math.min(...classes.map((kind) => kind.price));
      const rest = pick(fresh, ["title", "serviceNumber", "perks", "imageUrl", "updatedAt"]);
      updates.push([trip._id, { ...rest, classes, price }]);
    } else if (wanted.has(day) && sameJourney(trip, fresh)) {
      wanted.delete(day);
      updates.push([trip._id, { ...fresh, isClosed: trip.isClosed, createdAt: trip.createdAt }]);
    } else {
      if (trip.isClosed) closed.add(day);
      gone.push(trip);
    }
  }
  await takeAway(gone, session);
  const writes = [
    ...updates.map(([_id, $set]) => ({ updateOne: { filter: { _id }, update: { $set } } })),
    ...[...wanted].map((day) => ({
      insertOne: { document: { ...tripOn(regular, day, now), isClosed: closed.has(day) } },
    })),
  ];
  if (writes.length) await tickets.bulkWrite(writes, { session });
};

/** Puts the next days of one regular trip on sale, and clears old ones that nobody ever booked. */
const fill = (_id) =>
  inTransaction(async (session) => {
    const { regularTrips, tickets } = getCollections();
    const filledTo = lastDayToSell();
    // Two servers can get here at the same moment. The second one finds nothing left to do.
    const before = await regularTrips.findOneAndUpdate(
      { _id, verificationStatus: "approved", filledTo: { $lt: filledTo } },
      { $set: { filledTo } },
      { session },
    );
    if (!before) return;
    const now = new Date();
    const trips = daysToSell(before, before.filledTo).map((day) => tripOn(before, day, now));
    if (trips.length) await tickets.insertMany(trips, { session });
    const old = { regularId: _id, departureDate: { $lt: new Date(dayAfter(today(), -KEEP_DAYS)) } };
    const ids = await tickets.distinct("_id", old, { session });
    const named = await everBooked(ids, session);
    await tickets.deleteMany({ _id: { $in: ids.filter((id) => !named.has(String(id))) } }, { session });
  });

export const fillRegularTrips = async () => {
  const due = await getCollections()
    .regularTrips.find({ verificationStatus: "approved", filledTo: { $lt: lastDayToSell() } })
    .project({ _id: 1 })
    .toArray();
  await Promise.all(due.map(({ _id }) => fill(_id)));
};

let filledOn = "";
/** Called before trips are shown. The first visitor of a day puts the next day on sale; for the others it is free. */
export const keepFilled = async () => {
  if (filledOn === today()) return;
  try {
    await fillRegularTrips();
    filledOn = today();
  } catch (error) {
    // The trips that are there already can still be sold. The next visitor tries again.
    console.error("Regular trips not filled:", error.name, error.code ?? "");
  }
};

/** Checks what a vendor filled in, and adds what follows from it. */
const complete = (regular) => {
  const checked = withPlaces(withClasses(regular));
  if (checked.lastDay && checked.lastDay < checked.firstDay) {
    throw new HttpError(400, "The last day must not be before the first day.");
  }
  const start = checked.firstDay > today() ? checked.firstDay : today();
  const runs = Array.from({ length: 7 }, (_, i) => dayAfter(start, i)).find(
    (day) => checked.days.includes(weekday(day)) && (!checked.lastDay || day <= checked.lastDay),
  );
  if (!runs) throw new HttpError(400, "It runs on none of these days. Check the first and the last day.");
  const minutes = minutesOn(checked, runs);
  if (minutes < 10) throw new HttpError(400, "It must arrive at least 10 minutes after it leaves.");
  if (minutes > 4320) throw new HttpError(400, "A trip can take 3 days at most.");
  return checked;
};

export const addRegularTrip = async (vendor, fields) => {
  const now = new Date();
  const regular = {
    ...complete(fields),
    vendorName: vendor.name,
    vendorEmail: vendor.email,
    verificationStatus: "pending",
    isAdvertised: false,
    filledTo: "",
    createdAt: now,
    updatedAt: now,
  };
  await getCollections().regularTrips.insertOne(regular);
  return regular;
};

/** Saves changes to a regular trip and to its days together. `work` gets the trip and says what to change. */
const update = (filter, work) =>
  inTransaction(async (session) => {
    const { regularTrips } = getCollections();
    // A counter, so that two changes at the same moment wait for each other.
    const before = await regularTrips.findOneAndUpdate(filter, { $inc: { requestCount: 1 } }, { session });
    if (!before) throw new HttpError(404, "We can't find this regular trip.");
    const { set, dropChange = true } = work(before);
    const after = await regularTrips.findOneAndUpdate(
      { _id: before._id },
      {
        $set: { ...set, filledTo: lastDayToSell(), updatedAt: new Date() },
        ...(dropChange && { $unset: { change: "" } }),
      },
      { returnDocument: "after", session },
    );
    if ([before, after].some(({ verificationStatus }) => verificationStatus === "approved")) {
      await arrangeDays(after, session);
    }
    return after;
  });

const asText = (value) => JSON.stringify(value ?? null);

/** `isWaiting` is true when an admin has to check something before all of it counts. */
export const changeRegularTrip = async (vendor, _id, fields) => {
  const regular = await update({ _id, vendorEmail: vendor.email }, (before) => {
    if (!["pending", "approved"].includes(before.verificationStatus)) {
      throw new HttpError(409, `A ${before.verificationStatus} trip can't be changed.`);
    }
    if (fields.transportType !== before.transportType) {
      throw new HttpError(400, "To change how people travel, add a new regular trip.");
    }
    const after = complete({ ...before, ...fields });
    if (before.verificationStatus === "pending") return { set: pick(after, [...CHECKED, ...FREE]) };
    const isMoved = CHECKED.some((field) => asText(before[field]) !== asText(after[field]));
    return {
      set: { ...pick(after, FREE), ...(isMoved && { change: pick(after, CHECKED) }) },
      dropChange: !isMoved,
    };
  });
  return { regular, isWaiting: regular.verificationStatus === "pending" || Boolean(regular.change) };
};

/** Days nobody has booked go off sale. The others still run. */
export const stopRegularTrip = (vendor, _id) =>
  update({ _id, vendorEmail: vendor.email }, ({ verificationStatus }) => {
    if (verificationStatus === "stopped") throw new HttpError(409, "This trip is stopped already.");
    return { set: { verificationStatus: "stopped", isAdvertised: false } };
  });

/** The admin's yes or no, to the regular trip exactly as they saw it. */
export const judgeRegularTrip = (_id, { seen, isApproved }) =>
  update({ _id }, ({ updatedAt, verificationStatus, change }) => {
    if (seen?.getTime() !== updatedAt.getTime()) {
      throw new HttpError(409, "This trip was changed after you loaded it. Check it again, then decide.");
    }
    if (verificationStatus === "approved") {
      if (!change) throw new HttpError(409, "There is nothing to check on this trip any more.");
      return { set: isApproved ? change : {} };
    }
    if (verificationStatus === "stopped") throw new HttpError(409, "The vendor has stopped this trip.");
    return { set: { verificationStatus: isApproved ? "approved" : "rejected" } };
  });

export const showOnHome = (_id, isAdvertised) =>
  update({ _id, verificationStatus: "approved" }, () => ({ set: { isAdvertised }, dropChange: false }));

/** How many seats of each trip are paid for. */
const soldOn = async (ticketIds) => {
  const sold = await getCollections()
    .bookings.aggregate([
      { $match: { ticketId: { $in: ticketIds }, status: "paid" } },
      { $group: { _id: "$ticketId", seats: { $sum: "$quantity" } } },
    ])
    .toArray();
  return new Map(sold.map(({ _id, seats }) => [String(_id), seats]));
};

/** A vendor's regular trips with the seats sold on their coming days. Stopped ones leave once no day is left. */
export const regularTripsOf = async (vendorEmail) => {
  await keepFilled();
  const regulars = await withSeats(await getCollections().regularTrips.find({ vendorEmail }).sort(NEWEST).toArray());
  const days = await comingDays(regulars.map(({ _id }) => _id));
  const sold = await soldOn(days.map(({ _id }) => _id));
  return regulars
    .map((regular) => {
      const own = days.filter(({ regularId }) => regularId.equals(regular._id));
      return {
        ...regular,
        sold: own.reduce((sum, { _id }) => sum + (sold.get(String(_id)) ?? 0), 0),
        comingDays: own.filter(({ verificationStatus }) => verificationStatus !== "cancelled").length,
      };
    })
    .filter((regular) => regular.verificationStatus !== "stopped" || regular.comingDays);
};

/** One regular trip with its coming days. */
export const regularTripWithDays = async (filter) => {
  await keepFilled();
  const found = await getCollections().regularTrips.findOne(filter);
  if (!found) throw new HttpError(404, "We can't find this regular trip.");
  const [regular] = await withSeats([found]);
  const days = await withSeats(await comingDays([regular._id]));
  const sold = await soldOn(days.map(({ _id }) => _id));
  return { regular, days: days.map((day) => ({ ...day, sold: sold.get(String(day._id)) ?? 0 })) };
};

/** Of trips in order, only the first one of each regular trip that still has room. */
export const oncePerRegular = (trips) => {
  const chosen = new Map();
  for (const trip of trips) {
    const key = String(trip.regularId ?? trip._id);
    if (!chosen.has(key) || (!chosen.get(key).quantity && trip.quantity)) chosen.set(key, trip);
  }
  const shown = new Set(chosen.values());
  return trips.filter((trip) => shown.has(trip));
};

/** Adds the weekdays (`runsOn`) to trips that also run on other days. */
export const withWeekdays = async (trips) => {
  const ids = trips.flatMap(({ regularId }) => regularId ?? []);
  if (!ids.length) return trips;
  const found = await getCollections()
    .regularTrips.find({ _id: { $in: ids }, verificationStatus: "approved" })
    .project({ days: 1 })
    .toArray();
  const daysOf = new Map(found.map(({ _id, days }) => [String(_id), days]));
  return trips.map((trip) => ({ ...trip, runsOn: daysOf.get(String(trip.regularId)) }));
};

/**
 * The coming days of the same regular trip with free places, soonest first.
 * `free` is how many people can travel together in one class.
 */
export const otherDaysOf = async ({ regularId }) => {
  if (!regularId) return [];
  const days = (await comingDays([regularId])).filter(({ verificationStatus }) => verificationStatus === "approved");
  return (await withSeats(days))
    .filter(({ quantity }) => quantity)
    .sort((a, b) => leavesAt(a) - leavesAt(b))
    .map((day) => ({
      ...pick(day, ["_id", "departureDate", "departureTime", "fromZone"]),
      free: Math.max(...day.classes.map(({ free }) => free)),
    }));
};
