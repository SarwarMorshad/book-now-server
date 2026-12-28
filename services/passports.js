import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { getCollections } from "../config/db.js";
import { leavesAt } from "./tickets.js";

const DAY = 24 * 3600000;
const KEPT_UNPAID = 3 * DAY; // Stripe can report a payment up to three days late.
const KEPT_AFTER_TRIP = 7 * DAY;
const IV_BYTES = 12;
const TAG_BYTES = 16;

const keyFromEnv = () => {
  const secret = process.env.PASSPORT_KEY ?? "";
  if (secret.length < 32) throw new Error("PASSPORT_KEY must have at least 32 characters.");
  return createHash("sha256").update(secret).digest();
};

// The booking id is part of the lock, so numbers copied to another booking can't be opened there.
const lock = (numbers, bookingId) => {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", keyFromEnv(), iv, { authTagLength: TAG_BYTES }).setAAD(
    Buffer.from(bookingId.toString()),
  );
  const text = Buffer.concat([cipher.update(JSON.stringify(numbers), "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), text]).toString("base64");
};

const unlock = (locked, bookingId) => {
  const bytes = Buffer.from(locked, "base64");
  const decipher = createDecipheriv("aes-256-gcm", keyFromEnv(), bytes.subarray(0, IV_BYTES), {
    authTagLength: TAG_BYTES,
  })
    .setAAD(Buffer.from(bookingId.toString()))
    .setAuthTag(bytes.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
  const text = Buffer.concat([decipher.update(bytes.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]);
  return JSON.parse(text.toString("utf8"));
};

/** Keeps the numbers of a booking's passengers, in their order. The database deletes them at `deleteAt`. */
export const savePassports = ({ _id, ticketId }, numbers, session) =>
  getCollections().passports.insertOne(
    { _id, ticketId, locked: lock(numbers, _id), deleteAt: new Date(Date.now() + KEPT_UNPAID) },
    { session },
  );

/** A paid booking needs them until its trip is over. */
export const keepForTrip = (bookingId, ticket, session) =>
  getCollections().passports.updateOne(
    { _id: bookingId },
    { $set: { deleteAt: new Date(leavesAt(ticket).getTime() + KEPT_AFTER_TRIP) } },
    { session },
  );

/** Puts the numbers that waited for a change (`changeId`) in the place of the booking's own. */
export const movePassports = async (changeId, _id, ticket, session) => {
  const { passports } = getCollections();
  const waiting = await passports.findOneAndDelete({ _id: changeId }, { session });
  if (!waiting) throw new Error(`The new passports of booking ${_id} are gone.`);
  await passports.updateOne(
    { _id },
    { $set: { ticketId: ticket._id, locked: lock(unlock(waiting.locked, changeId), _id) } },
    { session, upsert: true },
  );
  await keepForTrip(_id, ticket, session);
};

/** Forgets the numbers of the passengers who were cancelled. `stays` says who is left, by their place in the list. */
export const keepPassports = async (_id, stays, session) => {
  const numbers = await readPassports(_id, session);
  if (!numbers.length) return;
  const locked = lock(numbers.filter(stays), _id);
  await getCollections().passports.updateOne({ _id }, { $set: { locked } }, { session });
};

/** The booking moved to another trip, so its numbers are needed until that one is over. */
export const followTrip = async (bookingId, ticket, session) => {
  await getCollections().passports.updateOne({ _id: bookingId }, { $set: { ticketId: ticket._id } }, { session });
  await keepForTrip(bookingId, ticket, session);
};

/** Of one booking (`_id`), or of everyone on a trip (`ticketId`). */
export const deletePassports = (filter, session) => getCollections().passports.deleteMany(filter, { session });

/** The numbers in the order of the passengers, or none. Broken ones must not stop anyone from boarding. */
export const readPassports = async (bookingId, session) => {
  const saved = await getCollections().passports.findOne({ _id: bookingId }, { session });
  if (!saved) return [];
  try {
    return unlock(saved.locked, bookingId);
  } catch (error) {
    console.error(`Passports of booking ${bookingId} can't be read:`, error.code ?? error.name);
    return [];
  }
};
