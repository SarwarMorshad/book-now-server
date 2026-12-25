import { HttpError } from "../utils/httpError.js";

/**
 * The travel classes a vendor can sell, best class first.
 *
 * `row` draws one row: "x" is a seat and "_" is the aisle. `lastRow` is for a bench at the back.
 * The vendor says how many of `unit` there are (coaches, rows or cabins), up to `most`.
 * `rows` is how many rows one unit has. `section` is how many rows of a long cabin are shown at once.
 * `mark` starts the seat names of a class, so a name is never used twice on one trip.
 */
const coach = { unit: "coach", most: 6, rows: 12 };
const row = { unit: "row", most: 40, rows: 1, section: 15 };
// Cabins stand four across, two on each side of the corridor.
const cabins = { unit: "cabin", most: 60, row: "xx_xx", section: 15, item: "cabin" };

export const CLASSES = {
  bus: {
    busComfort: { name: "Comfort", row: "x_xx", lastRow: "xxxx", rows: 9 },
    busStandard: { name: "Standard", row: "xx_xx", lastRow: "xxxxx", rows: 12 },
  },
  train: {
    train1: { name: "1st class", row: "x_xx", ...coach },
    train2: { name: "2nd class", row: "xx_xx", ...coach },
  },
  ferry: {
    suite: { name: "Suite", mark: "S", sleeps: 2, ...cabins },
    cabinSea4: { name: "Sea view cabin for 4", mark: "A", sleeps: 4, ...cabins },
    cabinSea2: { name: "Sea view cabin for 2", mark: "B", sleeps: 2, ...cabins },
    cabinInside4: { name: "Inside cabin for 4", mark: "C", sleeps: 4, ...cabins },
    cabinInside2: { name: "Inside cabin for 2", mark: "D", sleeps: 2, ...cabins },
    recliner: { name: "Reclining seat", mark: "R", ...row, row: "x_xxx_x" },
  },
  plane: {
    first: { name: "First class", ...row, row: "x_x", most: 6 },
    business: { name: "Business", ...row, row: "xx_xx", most: 15 },
    economy: { name: "Economy", ...row, row: "xxx_xxx" },
  },
};

const seatsIn = (pattern) => pattern.replaceAll("_", "").length;
const letter = (index) => String.fromCharCode(65 + index);

/** How many seats or cabins a class has when the vendor offers `units` of it. */
const sizeOf = ({ unit, row: pattern, lastRow = pattern, rows }, units) =>
  unit === "cabin" ? units : units * (seatsIn(pattern) * (rows - 1) + seatsIn(lastRow));

/** What the vendor's form needs to know about every class. */
export const classGuide = () =>
  Object.fromEntries(
    Object.entries(CLASSES).map(([mode, classes]) => [
      mode,
      Object.entries(classes).map(([key, kind]) => ({
        key,
        name: kind.name,
        unit: kind.unit,
        most: kind.most,
        item: kind.item ?? "seat",
        perUnit: sizeOf(kind, 1),
        layout: kind.item
          ? undefined
          : kind.row
              .split("_")
              .map((part) => part.length)
              .join(" + "),
      })),
    ]),
  );

/** Fills a row pattern with seat names. The aisle becomes null. */
const fill = (pattern, nameOf) => {
  let position = 0;
  return [...pattern].map((place) => (place === "x" ? nameOf(position++) : null));
};

const chunks = (list, size) =>
  Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));

const DRAW = {
  bus: ({ row: pattern, lastRow = pattern, rows }) => [
    {
      rows: Array.from({ length: rows }, (_, r) =>
        fill(r === rows - 1 ? lastRow : pattern, (i) => `${letter(r)}${i + 1}`),
      ),
    },
  ],
  // Coaches are lettered through the whole train, so `before` counts the coaches of better classes.
  train: ({ row: pattern, rows }, units, before) =>
    Array.from({ length: units }, (_, c) => ({
      name: `Coach ${letter(before + c)}`,
      rows: Array.from({ length: rows }, (_, r) =>
        fill(pattern, (i) => `${letter(before + c)}${r * seatsIn(pattern) + i + 1}`),
      ),
    })),
  ferry: ({ row: pattern, mark, section, unit }, units) => {
    const across = seatsIn(pattern);
    const last = unit === "cabin" ? units : units * across;
    const rows = Array.from({ length: Math.ceil(last / across) }, (_, r) =>
      fill(pattern, (i) => (r * across + i < last ? `${mark}${r * across + i + 1}` : null)),
    );
    return chunks(rows, section).map((part, i) => ({
      name: `${mark}${i * section * across + 1} to ${mark}${Math.min((i + 1) * section * across, last)}`,
      rows: part,
    }));
  },
  // Rows are numbered from the nose, through every class.
  plane: ({ row: pattern, section }, units, before) => {
    const rows = Array.from({ length: units }, (_, r) => fill(pattern, (i) => `${before + r + 1}${letter(i)}`));
    return chunks(rows, section).map((part, i) => {
      const start = before + i * section + 1;
      return { name: `Rows ${start} to ${start + part.length - 1}`, rows: part };
    });
  },
};

/** Draws every class of a trip: its sections, and the name of every seat in them. */
export const planOf = ({ transportType, classes = [] }) => {
  let before = 0;
  return classes.map(({ key, price, units }) => {
    const kind = CLASSES[transportType][key];
    const sections = DRAW[transportType](kind, units, before);
    before += units;
    return { key, name: kind.name, price, item: kind.item ?? "seat", sleeps: kind.sleeps, sections };
  });
};

export const seatNames = ({ sections }) => sections.flatMap(({ rows }) => rows.flat()).filter(Boolean);

/** Checks the classes of a trip and puts them in order. Also sets its lowest price. */
export const withClasses = (ticket) => {
  const { transportType, classes } = ticket;
  const kinds = CLASSES[transportType];
  if (new Set(classes.map(({ key }) => key)).size !== classes.length) {
    throw new HttpError(400, "Add each class once.");
  }
  if (transportType === "bus" && classes.length !== 1) throw new HttpError(400, "Choose one type of bus.");
  const checked = classes.map(({ key, price, units }) => {
    const kind = Object.hasOwn(kinds, key) && kinds[key];
    if (!kind) throw new HttpError(400, "Choose classes that fit how people travel.");
    if (kind.unit && units > kind.most) {
      throw new HttpError(
        400,
        `${kind.name} can have at most ${kind.most} ${kind.unit}${kind.unit === "coach" ? "es" : "s"}.`,
      );
    }
    return { key, price, units: kind.unit ? units : 1 };
  });
  const order = Object.keys(kinds);
  checked.sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key));
  return { ...ticket, classes: checked, price: Math.min(...checked.map(({ price }) => price)) };
};

/** True when two versions of a trip have exactly the same seats. */
export const sameSeats = (a, b) =>
  a.transportType === b.transportType &&
  JSON.stringify(a.classes?.map(({ key, units }) => [key, units])) ===
    JSON.stringify(b.classes?.map(({ key, units }) => [key, units]));
