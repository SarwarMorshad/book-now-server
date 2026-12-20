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
    price,
    quantity,
    verificationStatus,
  ]) => ({
    title: `${fromLocation} ${transportType} service`,
    fromLocation,
    toLocation,
    transportType,
    price,
    quantity,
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
      ["Dhaka", "Chattogram", "bus", 7, "07:30", 18, 40, "approved"],
      ["Dhaka", "Barishal", "launch", 8, "20:45", 12.5, 160, "approved"],
      ["Dhaka", "Cox's Bazar", "plane", 9, "11:10", 75, 60, "approved"],
      ["Sylhet", "Dhaka", "train", 10, "06:15", 9, 200, "approved"],
      ["Dhaka", "Jashore", "bus", 12, "08:00", 10, 40, "pending"],
    ].map(trip),
  );
};
