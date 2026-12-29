import { PLACES } from "../data/places.js";
import { newTicket, regularTrip } from "../middleware/validate.js";
import { withClasses } from "../services/classes.js";
import { withPlaces } from "../services/places.js";
import { durationOf } from "../services/tickets.js";
import { dayAfter } from "../utils/zones.js";

/**
 * Made-up trips on real routes, for a website that is a demo. Neither company exists.
 * One line is a trip: from, to, days from now, leaves, arrives (+1 is the next day, both by local clocks),
 * number, classes as [key, price, how many], name, and extras. `also` is a second place to board. `back` is a trip
 * in the other direction, just as long and with the same classes: days later, leaves, number, name and, when it is
 * not the first one of the city, where to board.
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
      { top: true, back: [3, "17:45", "BL 111", "Evening bus to Berlin"] },
    ],
    [
      "Berlin",
      "Prague",
      5,
      "07:30",
      "12:05",
      "BL 204",
      [["busStandard", 24]],
      "Day bus to Prague",
      { back: [3, "15:30", "BL 205", "Afternoon bus to Berlin"] },
    ],
    [
      "Munich",
      "Prague",
      9,
      "09:15",
      "14:10",
      "BL 212",
      [["busComfort", 36]],
      "Comfort bus to Prague",
      { back: [3, "14:45", "BL 213", "Comfort bus to Munich"] },
    ],
    [
      "Cologne",
      "Amsterdam",
      12,
      "10:00",
      "14:05",
      "BL 318",
      [["busStandard", 22]],
      "Weekend bus to Amsterdam",
      { back: [4, "15:00", "BL 319", "Sunday bus to Cologne"] },
    ],
    [
      "Frankfurt am Main",
      "Paris",
      15,
      "22:15",
      "06:10+1",
      "BL 407",
      [["busComfort", 45]],
      "Night bus to Paris",
      { also: ["Frankfurt Airport, Terminal 1", "22:45"], back: [4, "22:00", "BL 408", "Night bus to Frankfurt"] },
    ],
    [
      "Vienna",
      "Budapest",
      18,
      "13:00",
      "15:55",
      "BL 520",
      [["busStandard", 17]],
      "Afternoon bus to Budapest",
      { back: [3, "16:30", "BL 521", "Afternoon bus to Vienna"] },
    ],
    [
      "Hamburg",
      "Copenhagen",
      23,
      "08:30",
      "14:20",
      "BL 613",
      [["busComfort", 39]],
      "Comfort bus to Copenhagen",
      { back: [4, "09:00", "BL 614", "Comfort bus to Hamburg"] },
    ],
    [
      "Hamburg",
      "Berlin",
      30,
      "17:45",
      "21:05",
      "BL 111",
      [["busStandard", 19]],
      "Evening bus to Berlin",
      { back: [3, "08:00", "BL 110", "Morning bus to Hamburg"] },
    ],
    [
      "Berlin",
      "Leipzig",
      9,
      "09:00",
      "11:30",
      "BL 310",
      [["busStandard", 15]],
      "Morning bus to Leipzig",
      { back: [2, "18:00", "BL 311", "Evening bus to Berlin"] },
    ],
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
      { top: true, back: [3, "14:00", "MS Blauwald", "Overnight ferry to Kiel", "Oslo ferry terminal"] },
    ],
    [
      "Helsinki",
      "Tallinn",
      10,
      "10:30",
      "12:30",
      "MS Silver Pine",
      [["recliner", 24, 30]],
      "Morning ferry to Tallinn",
      { back: [2, "16:30", "MS Silver Pine", "Afternoon ferry to Helsinki"] },
    ],
    [
      "Dover",
      "Calais",
      14,
      "09:00",
      "11:30",
      "MS White Birch",
      [["recliner", 29, 32]],
      "Channel ferry to Calais",
      { back: [3, "17:00", "MS White Birch", "Channel ferry to Dover"] },
    ],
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
      { back: [4, "22:30", "MS Silver Pine", "Night ferry to Rostock"] },
    ],
    [
      "Cuxhaven",
      "Helgoland",
      27,
      "10:30",
      "13:00",
      "MS Little Wave",
      [["recliner", 38, 24]],
      "Day trip to Helgoland",
      { back: [0, "16:00", "MS Little Wave", "Afternoon ferry to Cuxhaven"] },
    ],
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
      { top: true, also: ["Berlin Südkreuz", "06:42"], back: [3, "17:05", "LT 502", "Evening train to Berlin"] },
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
      { top: true, back: [3, "15:10", "LT 915", "Fast train to Frankfurt", "Paris Gare de l'Est"] },
    ],
    [
      "Cologne",
      "Brussels",
      11,
      "09:45",
      "11:35",
      "LT 822",
      [["train2", 34, 4]],
      "Morning train to Brussels",
      { back: [2, "17:20", "LT 823", "Evening train to Cologne"] },
    ],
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
      { back: [3, "14:15", "LT 904", "Tunnel train to London"] },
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
      { back: [3, "10:30", "LT 661", "Morning train to Munich"] },
    ],
    [
      "Berlin",
      "Warsaw",
      22,
      "09:50",
      "15:15",
      "LT 447",
      [["train2", 47, 4]],
      "Day train to Warsaw",
      { back: [4, "12:45", "LT 448", "Day train to Berlin"] },
    ],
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
      { back: [3, "15:10", "LT 316", "Alpine train to Zurich"] },
    ],
    [
      "Hamburg",
      "Cologne",
      33,
      "12:45",
      "16:50",
      "LT 212",
      [["train2", 45, 5]],
      "Midday train to Cologne",
      { back: [3, "10:10", "LT 213", "Morning train to Hamburg"] },
    ],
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
      { top: true, back: [4, "19:15", "LT 1711", "Evening flight to Berlin", "Rome Fiumicino Airport"] },
    ],
    [
      "Hamburg",
      "London",
      11,
      "18:05",
      "18:45",
      "LT 1322",
      [["economy", 85, 26]],
      "Evening flight to London",
      { back: [3, "19:30", "LT 1323", "Evening flight to Hamburg"] },
    ],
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
      { top: true, back: [7, "17:05", "LT 1805", "Flight to Frankfurt"] },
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
      { back: [5, "12:35", "LT 1656", "Midday flight to Munich"] },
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
      { back: [7, "10:05", "LT 1431", "Holiday flight to Düsseldorf"] },
    ],
    [
      "Berlin",
      "Stockholm",
      29,
      "15:30",
      "17:10",
      "LT 1267",
      [["economy", 88, 24]],
      "Flight to Stockholm",
      { back: [4, "18:00", "LT 1268", "Flight to Berlin"] },
    ],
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

const minutesOf = (cities, day, leaves, arrives) => {
  const [arrivesAt, nights = 0] = arrives.split("+");
  return durationOf(cities, day, leaves, arrivesAt, Number(nights));
};

const tripsOf = ({ company, mode, perks, trips }, vendors, now) =>
  trips.map(
    ([from, to, inDays, leaves, arrives, serviceNumber, classes, title, { also, top, waits, minutes, board } = {}]) => {
      const day = dayAfter(now.toISOString().slice(0, 10), inDays);
      const cities = withPlaces({ fromLocation: from, toLocation: to, transportType: mode });
      // The same checks as for a trip that a vendor sends in.
      const checked = newTicket.parse({
        title,
        fromLocation: from,
        toLocation: to,
        transportType: mode,
        classes: classes.map(([key, price, units]) => ({ key, price, units })),
        departureDate: day,
        departureTime: leaves,
        durationMinutes: minutes ?? minutesOf(cities, day, leaves, arrives),
        serviceNumber,
        boardingPoints: [
          { place: board ?? boardAt(mode, from), time: earlier(leaves, EARLY[mode]) },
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
    },
  );

const GROUPS = [BUS, FERRY, TRAIN, PLANE];

/** Only the trips back, to add to a website that has the trips there already. */
export const demoTripsBack = (vendors, now = new Date()) =>
  GROUPS.flatMap((group) => {
    const there = group.trips.filter(([, , , , , , , , extras]) => extras?.back);
    const lengths = tripsOf({ ...group, trips: there }, vendors, now).map(({ durationMinutes }) => durationMinutes);
    const back = there.map(([from, to, inDays, , , , classes, , extras], i) => {
      const [later, leaves, number, title, board] = extras.back;
      return [to, from, inDays + later, leaves, null, number, classes, title, { minutes: lengths[i], board }];
    });
    return tripsOf({ ...group, trips: back }, vendors, now);
  });

const WORKDAYS = [1, 2, 3, 4, 5];
const EVERY_DAY = [...WORKDAYS, 6, 7];

/** Trips that run every week. `fillRegularTrips` puts their days on sale. */
export const demoRegularTrips = (vendorName, vendorEmail, now = new Date()) =>
  [
    ["Berlin", "Hamburg", WORKDAYS, "08:00", "11:15", "BL 110", [["busStandard", 19, 1]], "Morning coach"],
    ["Hamburg", "Berlin", WORKDAYS, "17:30", "20:45", "BL 111", [["busStandard", 19, 1]], "Evening coach"],
    ["Munich", "Salzburg", EVERY_DAY, "09:15", "11:30", "BL 204", [["busComfort", 16, 1]], "Alpine coach"],
    [
      "Cologne",
      "Brussels",
      [5, 6, 7],
      "10:00",
      "13:10",
      "BL 330",
      [["busStandard", 17, 1]],
      "Weekend coach",
      "pending",
    ],
  ].map(([from, to, days, leaves, arrives, serviceNumber, classes, title, verificationStatus = "approved"]) => {
    const checked = regularTrip.parse({
      title,
      fromLocation: from,
      toLocation: to,
      transportType: "bus",
      classes: classes.map(([key, price, units]) => ({ key, price, units })),
      days,
      firstDay: now.toISOString().slice(0, 10),
      departureTime: leaves,
      arrivalTime: arrives,
      serviceNumber,
      boardingPoints: [{ place: boardAt("bus", from), time: earlier(leaves, EARLY.bus) }],
      perks: ["Free WiFi", "Charging Ports"],
    });
    return {
      ...withPlaces(withClasses(checked)),
      vendorName,
      vendorEmail,
      verificationStatus,
      isAdvertised: false,
      filledTo: "",
      createdAt: now,
      updatedAt: now,
    };
  });

/** The trips as they are saved. `vendors` gives each company's email address: { "Blauwald Lines": "…" }. */
export const demoTrips = (vendors, now = new Date()) => [
  ...GROUPS.flatMap((group) => tripsOf(group, vendors, now)),
  ...demoTripsBack(vendors, now),
];
