import { getCollections } from "../config/db.js";
import { withPlaces } from "../services/places.js";

const DAY = 24 * 60 * 60 * 1000;

const later = (time, minutes) => {
  const total = (Number(time.slice(0, 2)) * 60 + Number(time.slice(3)) + minutes + 1440) % 1440;
  return `${String(Math.floor(total / 60) % 24).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
};

const detailsOf = (mode, from, time) => {
  const [durationMinutes, serviceNumber, boardingPoints] = DETAILS[mode](from, time);
  return { durationMinutes, serviceNumber, boardingPoints };
};

/** How long each way to travel takes in the samples, its number, and where people get on. */
const DETAILS = {
  bus: (from, time) => [
    360,
    "Bus 12",
    [
      { place: `${from} ZOB, bay 4`, time },
      { place: `${from} airport, bus stop`, time: later(time, 30) },
    ],
  ],
  train: (from, time) => [420, "Train 701", [{ place: `${from} Hbf, platform 3`, time }]],
  ferry: (from, time) => [1200, "MS Sample", [{ place: `${from} ferry port`, time: later(time, -90) }]],
  plane: (from, time) => [125, "BN 101", [{ place: `${from} airport, terminal 1`, time: later(time, -60) }]],
};

/** Adds made-up people and trips. Only for a new, empty test database. */
export const addSampleData = async () => {
  const now = new Date();
  const today = new Date().setUTCHours(0, 0, 0, 0);
  const stamps = { createdAt: now, updatedAt: now };
  const person = (role, name) => ({
    name,
    email: `${role}@example.test`,
    photoURL: "",
    firebaseUid: `dev-${role}`,
    role,
    isFraud: false,
    ...stamps,
  });
  const trip = ([fromLocation, toLocation, transportType, days, departureTime, classes, verificationStatus]) =>
    withPlaces({
      title: `${fromLocation} ${transportType} service`,
      fromLocation,
      toLocation,
      transportType,
      classes,
      price: Math.min(...classes.map(({ price }) => price)),
      isClosed: false,
      departureDate: new Date(today + days * DAY),
      departureTime,
      ...detailsOf(transportType, fromLocation, departureTime),
      perks: ["Free WiFi"],
      imageUrl: "",
      vendorName: "Blauwald Lines",
      vendorEmail: "vendor@example.test",
      verificationStatus,
      isAdvertised: verificationStatus === "approved",
      ...stamps,
    });

  const { users, tickets } = getCollections();
  await users.insertMany([
    person("user", "Lena Vogt"),
    person("vendor", "Blauwald Lines"),
    person("admin", "Site Admin"),
  ]);
  await tickets.insertMany(
    [
      ["Berlin", "Hamburg", "bus", 7, "07:30", [["busStandard", 18]], "approved"],
      ["Berlin", "Munich", "bus", 7, "09:00", [["busComfort", 32]], "approved"],
      [
        "Kiel",
        "Oslo",
        "ferry",
        8,
        "14:00",
        [
          ["cabinSea2", 145, 12],
          ["cabinInside2", 95, 18],
          ["recliner", 32.5, 20],
        ],
        "approved",
      ],
      [
        "Berlin",
        "Rome",
        "plane",
        9,
        "11:10",
        [
          ["business", 240, 2],
          ["economy", 75, 16],
        ],
        "approved",
      ],
      [
        "Berlin",
        "London",
        "plane",
        9,
        "21:30",
        [
          ["first", 640, 2],
          ["business", 310, 4],
          ["economy", 82, 25],
        ],
        "approved",
      ],
      [
        "Cologne",
        "Berlin",
        "train",
        10,
        "06:15",
        [
          ["train1", 62, 1],
          ["train2", 29, 3],
        ],
        "approved",
      ],
      ["Berlin", "Prague", "bus", 12, "08:00", [["busComfort", 26]], "pending"],
    ]
      .map(([from, to, mode, days, time, classes, ...rest]) => [
        from,
        to,
        mode,
        days,
        time,
        classes.map(([key, price, units = 1]) => ({ key, price, units })),
        ...rest,
      ])
      .map(trip),
  );
};
