import { PLACES } from "../data/places.js";
import { HttpError } from "../utils/httpError.js";

const LETTERS = { ß: "ss", ł: "l", ø: "o", đ: "d", æ: "ae", œ: "oe", ı: "i" };
/** "Málaga" and "malaga" are the same to someone who types. The website does it the same way. */
const fold = (text) =>
  text
    .toLowerCase()
    .replace(/[^\0-\x7f]/g, (letter) => LETTERS[letter] ?? letter)
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
const folded = PLACES.map(({ name, country }) => ({ name, city: fold(name), country: fold(country) }));

/** The cities someone means: by name, a part of it, or a country. */
export const citiesFor = (text) => {
  const wanted = fold(text);
  return folded.filter(({ city, country }) => city.includes(wanted) || country === wanted).map(({ name }) => name);
};

const byName = new Map(PLACES.map((place) => [place.name, place]));

// Countries without passport control between them, which includes four outside the EU.
const SCHENGEN = new Set(
  "AT BE BG CH CZ DE DK EE ES FI FR GR HR HU IS IT LI LT LU LV MT NL NO PL PT RO SE SI SK".split(" "),
);
const openBorder = (a, b) => a === b || (SCHENGEN.has(a) && SCHENGEN.has(b));

/** Checks both cities of a trip against our list, and sets what follows from them. */
export const withPlaces = (ticket) => {
  const [from, to] = [byName.get(ticket.fromLocation), byName.get(ticket.toLocation)];
  if (!from || !to) throw new HttpError(400, "Choose both cities from the list.");
  if (from === to) throw new HttpError(400, "Choose two different cities.");
  return {
    ...ticket,
    fromCountry: from.country,
    toCountry: to.country,
    fromZone: from.zone,
    toZone: to.zone,
    needsPassport: ticket.transportType === "plane" && !openBorder(from.code, to.code),
  };
};
