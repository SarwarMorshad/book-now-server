import { getCollections } from "../config/db.js";

/** A filter for tickets anyone may see and book: approved, and not from a blocked vendor. */
export const onSale = async () => {
  const blocked = await getCollections().users.distinct("email", { isFraud: true });
  return { verificationStatus: "approved", isHidden: { $ne: true }, vendorEmail: { $nin: blocked } };
};

/** When a trip leaves. Its time is Bangladesh time. */
export const leavesAt = ({ departureDate, departureTime }) => {
  const day = new Date(departureDate).toISOString().slice(0, 10);
  return new Date(`${day}T${departureTime}:00+06:00`);
};

export const hasLeft = (ticket) => leavesAt(ticket) <= new Date();

/** The public does not need these, the vendor's email address above all. */
export const PUBLIC_FIELDS = { vendorEmail: 0, isHidden: 0, requestCount: 0 };
