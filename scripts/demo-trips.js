import { PLACES } from "../data/places.js";
import { newTicket } from "../middleware/validate.js";
import { withClasses } from "../services/classes.js";
import { withPlaces } from "../services/places.js";
import { leavesAt } from "../services/tickets.js";
import { momentOf } from "../utils/zones.js";

/**
 * Made-up trips on real routes, for a website that is a demo. Neither company exists.
 * One line is a trip: from, to, days from now, leaves, arrives (+1 is the next day, both by local clocks),
 * number, classes as [key, price, how many], name, and extras. `also` is a second place to board.
 */
const BUS = {
  company: "Blauwald Lines",
  mode: "bus",
  perks: ["Air Conditioning", "Free WiFi", "Charging Ports", "Onboard Toilet"],
  trips: [
    [
      "Berlin",
      "Hamburg",
      3,
      "08:00",
      "11:20",
      "BL 110",
      [["busStandard", 19]],
      "Morning bus to Hamburg",
      { top: true },
    ],
    ["Berlin", "Prague", 5, "07:30", "12:05", "BL 204", [["busStandard", 24]], "Day bus to Prague"],
    ["Munich", "Prague", 9, "09:15", "14:10", "BL 212", [["busComfort", 36]], "Comfort bus to Prague"],
    ["Cologne", "Amsterdam", 12, "10:00", "14:05", "BL 318", [["busStandard", 22]], "Weekend bus to Amsterdam"],
    [
      "Frankfurt am Main",
      "Paris",
      15,
      "22:15",
      "06:10+1",
      "BL 407",
      [["busComfort", 45]],
      "Night bus to Paris",
      { also: ["Frankfurt Airport, Terminal 1", "22:45"] },
    ],
    ["Vienna", "Budapest", 18, "13:00", "15:55", "BL 520", [["busStandard", 17]], "Afternoon bus to Budapest"],
    ["Hamburg", "Copenhagen", 23, "08:30", "14:20", "BL 613", [["busComfort", 39]], "Comfort bus to Copenhagen"],
    ["Hamburg", "Berlin", 30, "17:45", "21:05", "BL 111", [["busStandard", 19]], "Evening bus to Berlin"],
    // Waits for an admin, so there is something to check. So does the flight to Barcelona.
    ["Berlin", "Dresden", 34, "09:00", "11:15", "BL 130", [["busStandard", 14]], "Bus to Dresden", { waits: true }],
  ],
};
const FERRY = {
  company: "Blauwald Lines",
  mode: "ferry",
  perks: ["Meals Included", "Free WiFi", "Extra Luggage", "Pet Friendly"],
  trips: [
    [
      "Kiel",
      "Oslo",
      6,
      "14:00",
      "10:00+1",
      "MS Blauwald",
      [
        ["suite", 420, 6],
        ["cabinSea2", 210, 20],
        ["cabinInside4", 240, 16],
        ["cabinInside2", 150, 24],
      ],
      "Overnight ferry to Oslo",
      { top: true },
    ],
    ["Helsinki", "Tallinn", 10, "10:30", "12:30", "MS Silver Pine", [["recliner", 24, 30]], "Morning ferry to Tallinn"],
    ["Dover", "Calais", 14, "09:00", "11:30", "MS White Birch", [["recliner", 29, 32]], "Channel ferry to Calais"],
    [
      "Rostock",
      "Trelleborg",
      20,
      "22:45",
      "05:30+1",
      "MS Silver Pine",
      [
        ["cabinSea2", 110, 16],
        ["cabinInside4", 125, 12],
        ["recliner", 34, 16],
      ],
      "Night ferry to Sweden",
    ],
    ["Cuxhaven", "Helgoland", 27, "10:30", "13:00", "MS Little Wave", [["recliner", 38, 24]], "Day trip to Helgoland"],
  ],
};
const TRAIN = {
  company: "Lindenweg Travel",
  mode: "train",
  perks: ["Air Conditioning", "Free WiFi", "Charging Ports", "Snacks & Drinks"],
  trips: [
    [
      "Berlin",
      "Munich",
      4,
      "06:35",
      "10:55",
      "LT 501",
      [
        ["train1", 119, 2],
        ["train2", 59, 5],
      ],
      "Early train to Munich",
      { top: true, also: ["Berlin Südkreuz", "06:42"] },
    ],
    [
      "Frankfurt am Main",
      "Paris",
      7,
      "08:55",
      "12:50",
      "LT 914",
      [
        ["train1", 139, 2],
        ["train2", 79, 4],
      ],
      "Fast train to Paris",
      { top: true },
    ],
    ["Cologne", "Brussels", 11, "09:45", "11:35", "LT 822", [["train2", 34, 4]], "Morning train to Brussels"],
    [
      "London",
      "Paris",
      13,
      "10:30",
      "13:50",
      "LT 903",
      [
        ["train1", 189, 2],
        ["train2", 95, 5],
      ],
      "Tunnel train to Paris",
    ],
    [
      "Munich",
      "Vienna",
      17,
      "13:25",
      "17:30",
      "LT 660",
      [
        ["train1", 89, 1],
        ["train2", 49, 4],
      ],
      "Afternoon train to Vienna",
    ],
    ["Berlin", "Warsaw", 22, "09:50", "15:15", "LT 447", [["train2", 47, 4]], "Day train to Warsaw"],
    [
      "Zurich",
      "Milan",
      26,
      "11:05",
      "14:25",
      "LT 315",
      [
        ["train1", 78, 1],
        ["train2", 42, 4],
      ],
      "Alpine train to Milan",
    ],
    ["Hamburg", "Cologne", 33, "12:45", "16:50", "LT 212", [["train2", 45, 5]], "Midday train to Cologne"],
  ],
};
const PLANE = {
  company: "Lindenweg Travel",
  mode: "plane",
  perks: ["Air Conditioning", "Extra Luggage", "Snacks & Drinks"],
  trips: [
    [
      "Berlin",
      "Rome",
      8,
      "11:10",
      "13:20",
      "LT 1710",
      [
        ["business", 240, 3],
        ["economy", 79, 24],
      ],
      "Flight to Rome",
      { top: true },
    ],
    ["Hamburg", "London", 11, "18:05", "18:45", "LT 1322", [["economy", 85, 26]], "Evening flight to London"],
    [
      "Frankfurt am Main",
      "Athens",
      16,
      "12:15",
      "16:05",
      "LT 1804",
      [
        ["first", 690, 2],
        ["business", 340, 4],
        ["economy", 129, 25],
      ],
      "Flight to Athens",
      { top: true },
    ],
    [
      "Munich",
      "Lisbon",
      21,
      "09:20",
      "11:40",
      "LT 1655",
      [
        ["business", 310, 3],
        ["economy", 118, 26],
      ],
      "Morning flight to Lisbon",
    ],
    [
      "Düsseldorf",
      "Palma de Mallorca",
      25,
      "06:50",
      "09:15",
      "LT 1430",
      [["economy", 96, 28]],
      "Holiday flight to Mallorca",
    ],
    ["Berlin", "Stockholm", 29, "15:30", "17:10", "LT 1267", [["economy", 88, 24]], "Flight to Stockholm"],
    [
      "Berlin",
      "Barcelona",
      36,
      "07:45",
      "10:35",
      "LT 1518",
      [["economy", 104, 26]],
      "Flight to Barcelona",
      { waits: true },
    ],
  ],
};

const DAY = 24 * 3600000;
const dayAfter = (day, days) => new Date(Date.parse(day) + days * DAY).toISOString().slice(0, 10);
const STOPS = { bus: "buses", train: "trains", ferry: "ferries" };
/** How many minutes before it leaves people should be there. */
const EARLY = { bus: 10, train: 0, ferry: 60, plane: 90 };

const earlier = (time, minutes) => {
  const total = (Number(time.slice(0, 2)) * 60 + Number(time.slice(3)) - minutes + 1440) % 1440;
  return [Math.floor(total / 60), total % 60].map((part) => String(part).padStart(2, "0")).join(":");
};
const boardAt = (mode, city) => {
  const place = PLACES.find(({ name }) => name === city);
  const [stop] = mode === "plane" ? place.airports.map(([, name]) => name) : (place[STOPS[mode]] ?? []);
  return stop ?? `${city} central bus station`;
};

const tripsOf = ({ company, mode, perks, trips }, vendors, now) =>
  trips.map(([from, to, inDays, leaves, arrives, serviceNumber, classes, title, { also, top, waits } = {}]) => {
    const day = dayAfter(now.toISOString().slice(0, 10), inDays);
    const cities = withPlaces({ fromLocation: from, toLocation: to, transportType: mode });
    const [arrivesAt, nights = 0] = arrives.split("+");
    const start = leavesAt({ ...cities, departureDate: day, departureTime: leaves });
    const end = momentOf(dayAfter(day, Number(nights)), arrivesAt, cities.toZone);
    // The same checks as for a trip that a vendor sends in.
    const checked = newTicket.parse({
      title,
      fromLocation: from,
      toLocation: to,
      transportType: mode,
      classes: classes.map(([key, price, units]) => ({ key, price, units })),
      departureDate: day,
      departureTime: leaves,
      durationMinutes: (end - start) / 60000,
      serviceNumber,
      boardingPoints: [
        { place: boardAt(mode, from), time: earlier(leaves, EARLY[mode]) },
        ...(also ? [{ place: also[0], time: also[1] }] : []),
      ],
      perks,
    });
    return {
      ...withPlaces(withClasses(checked)),
      vendorName: company,
      vendorEmail: vendors[company],
      verificationStatus: waits ? "pending" : "approved",
      isAdvertised: Boolean(top),
      createdAt: now,
      updatedAt: now,
    };
  });

/** The trips as they are saved. `vendors` gives each company's email address: { "Blauwald Lines": "…" }. */
export const demoTrips = (vendors, now = new Date()) =>
  [BUS, FERRY, TRAIN, PLANE].flatMap((group) => tripsOf(group, vendors, now));
