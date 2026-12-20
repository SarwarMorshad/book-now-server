import { getCollections } from "../config/db.js";

/** A filter for tickets anyone may see and book: approved, and not from a blocked vendor. */
export const onSale = async () => {
  const blocked = await getCollections().users.distinct("email", { isFraud: true });
  return { verificationStatus: "approved", isHidden: { $ne: true }, vendorEmail: { $nin: blocked } };
};

/** The public does not need the vendor's email address. */
export const PUBLIC_FIELDS = { vendorEmail: 0, isHidden: 0 };
