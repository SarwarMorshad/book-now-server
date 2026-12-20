import { getCollections } from "../config/db.js";

const DAY = 24 * 60 * 60 * 1000;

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
  const trip = ([
    fromLocation,
    toLocation,
    transportType,
    days,
    departureTime,
    classes,
    verificationStatus,
    flightType = null,
  ]) => ({
    title: `${fromLocation} ${transportType} service`,
    fromLocation,
    toLocation,
    transportType,
    classes,
    flightType,
    price: Math.min(...classes.map(({ price }) => price)),
    isClosed: false,
    departureDate: new Date(today + days * DAY),
    departureTime,
    perks: ["Air Conditioning"],
    imageUrl: "",
    vendorName: "Green Line",
    vendorEmail: "vendor@example.test",
    verificationStatus,
    isAdvertised: verificationStatus === "approved",
    ...stamps,
  });

  const { users, tickets } = getCollections();
  await users.insertMany([
    person("user", "Nusrat Jahan"),
    person("vendor", "Green Line"),
    person("admin", "Site Admin"),
  ]);
  await tickets.insertMany(
    [
      ["Dhaka", "Chattogram", "bus", 7, "07:30", [["busNonAc", 18]], "approved"],
      ["Dhaka", "Rajshahi", "bus", 7, "09:00", [["busAc28", 32]], "approved"],
      [
        "Dhaka",
        "Barishal",
        "launch",
        8,
        "20:45",
        [
          ["cabinDoubleAc", 45, 12],
          ["cabinSingle", 20, 18],
          ["chairAc", 12.5, 20],
        ],
        "approved",
      ],
      [
        "Dhaka",
        "Cox's Bazar",
        "plane",
        9,
        "11:10",
        [
          ["business", 140, 2],
          ["economyDomestic", 75, 16],
        ],
        "approved",
        "domestic",
      ],
      [
        "Dhaka",
        "Dubai",
        "plane",
        9,
        "21:30",
        [
          ["first", 1400, 2],
          ["business", 900, 4],
          ["economyInternational", 420, 25],
        ],
        "approved",
        "international",
      ],
      [
        "Sylhet",
        "Dhaka",
        "train",
        10,
        "06:15",
        [
          ["train1Ac", 22, 1],
          ["train2", 9, 3],
        ],
        "approved",
      ],
      ["Dhaka", "Jashore", "bus", 12, "08:00", [["busAc40", 16]], "pending"],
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
