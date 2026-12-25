import { PLACES } from "../data/places.js";
import { HttpError } from "../utils/httpError.js";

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
