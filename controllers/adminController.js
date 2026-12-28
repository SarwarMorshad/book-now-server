import { getCollections } from "../config/db.js";
import { listSearch } from "../middleware/validate.js";
import { bookingPage, peoplePage, ticketPage } from "../services/adminLists.js";
import { withDetails } from "../services/bookings.js";
import { cancelTrip, sendRefunds } from "../services/refunds.js";
import { withSeats } from "../services/seats.js";
import { HttpError } from "../utils/httpError.js";

const NEWEST = { createdAt: -1 };
const MAX_ON_HOME = 6;
const GONE = "This trip was cancelled or deleted.";

const changeTicket = async (_id, changes) => {
  const { matchedCount } = await getCollections().tickets.updateOne(
    // Its travellers have their money back, so it must not go on sale again.
    { _id, verificationStatus: { $ne: "cancelled" } },
    { $set: { ...changes, updatedAt: new Date() } },
  );
  if (!matchedCount) throw new HttpError(404, GONE);
};

/** Approves or rejects the trip exactly as the admin saw it, not one the vendor changed meanwhile. */
const judgeTicket = async ({ ids, body }, changes) => {
  const _id = ids.ticketId;
  const { tickets } = getCollections();
  const { matchedCount } = await tickets.updateOne(
    { _id, updatedAt: body.seen, verificationStatus: { $ne: "cancelled" } },
    { $set: { ...changes, updatedAt: new Date() } },
  );
  if (matchedCount) return;
  if (await tickets.findOne({ _id, verificationStatus: { $ne: "cancelled" } })) {
    throw new HttpError(409, "This trip was changed after you loaded it. Check it again, then decide.");
  }
  throw new HttpError(404, GONE);
};

// Websites from before the pages do not name one, and get the whole list. Remove that once the new one is live.
const wantsPage = (req) => req.query.page !== undefined;
const pageFor = async (req, find) => ({ success: true, ...(await find(listSearch.parse(req.query))) });

export const getAllTickets = async (req, res) => {
  if (wantsPage(req)) return res.json(await pageFor(req, ticketPage));
  const tickets = await getCollections().tickets.find().sort(NEWEST).toArray();
  res.json({ success: true, count: tickets.length, tickets: await withSeats(tickets) });
};

export const approveTicket = async (req, res) => {
  await judgeTicket(req, { verificationStatus: "approved" });
  res.json({ success: true, message: "Ticket approved" });
};

export const rejectTicket = async (req, res) => {
  await judgeTicket(req, { verificationStatus: "rejected", isAdvertised: false });
  res.json({ success: true, message: "Ticket rejected" });
};

/** For when the vendor can't or won't, above all after they were blocked. */
export const cancelAnyTrip = (stripe) => async (req, res) => {
  const ticket = await getCollections().tickets.findOne({ _id: req.ids.ticketId });
  if (!ticket) throw new HttpError(404, "We can't find this ticket.");
  res.json({ success: true, ...(await cancelTrip(stripe, ticket, "admin")) });
};

export const toggleAdvertisement = async (req, res) => {
  const { tickets } = getCollections();
  const ticket = await tickets.findOne({ _id: req.ids.ticketId });
  if (!ticket) throw new HttpError(404, "We can't find this ticket.");
  if (ticket.verificationStatus !== "approved") throw new HttpError(400, "Approve the ticket first.");
  const isAdvertised = !ticket.isAdvertised;
  if (isAdvertised && (await tickets.countDocuments({ isAdvertised: true })) >= MAX_ON_HOME) {
    throw new HttpError(400, `The home page can show ${MAX_ON_HOME} tickets at most.`);
  }
  await changeTicket(ticket._id, { isAdvertised });
  res.json({
    success: true,
    message: isAdvertised ? "Shown on the home page" : "Removed from the home page",
    isAdvertised,
  });
};

export const getAllUsers = async (req, res) => {
  if (wantsPage(req)) return res.json(await pageFor(req, peoplePage));
  const users = await getCollections()
    .users.find({}, { projection: { firebaseUid: 0, sessionVersion: 0 } })
    .sort(NEWEST)
    .toArray();
  res.json({ success: true, users });
};

export const updateUserRole = async (req, res) => {
  // Otherwise the last admin could lock everyone out by mistake.
  if (req.ids.userId.equals(req.user._id)) throw new HttpError(400, "You can't change your own role.");
  const { users } = getCollections();
  const { role } = req.body;
  const person = await users.findOne({ _id: req.ids.userId });
  if (!person) throw new HttpError(404, "We can't find this person.");
  if (person.isSuperAdmin) throw new HttpError(403, "The super admin can't be changed here.");
  if ([role, person.role].includes("admin") && !req.user.isSuperAdmin) {
    throw new HttpError(403, "Only the super admin can add or remove admins.");
  }
  // The role we just checked is in the filter, so a change made at the same moment can't slip through.
  const { matchedCount } = await users.updateOne(
    { _id: person._id, role: person.role, isSuperAdmin: { $ne: true } },
    { $set: { role, updatedAt: new Date() } },
  );
  if (!matchedCount) throw new HttpError(409, "Someone else just changed this person. Load the page again.");
  res.json({ success: true, message: "Role changed" });
};

const setBlocked = async (_id, blocked) => {
  const { users, tickets } = getCollections();
  const user = await users.findOne({ _id });
  if (!user) throw new HttpError(404, "We can't find this person.");
  if (blocked && user.role !== "vendor") throw new HttpError(400, "Only vendors can be blocked.");
  const updatedAt = new Date();
  await users.updateOne({ _id }, { $set: { isFraud: blocked, updatedAt } });
  await tickets.updateMany({ vendorEmail: user.email }, { $set: { isHidden: blocked, updatedAt } });
};

export const blockVendor = async (req, res) => {
  await setBlocked(req.ids.userId, true);
  res.json({ success: true, message: "Vendor blocked. Their tickets are hidden." });
};

export const unblockVendor = async (req, res) => {
  await setBlocked(req.ids.userId, false);
  res.json({ success: true, message: "Vendor unblocked. Their tickets can be seen again." });
};

export const getAllBookings = async (req, res) => {
  if (wantsPage(req)) return res.json(await pageFor(req, bookingPage));
  const list = await getCollections().bookings.find().sort(NEWEST).toArray();
  res.json({ success: true, bookings: await withDetails(list) });
};

/** Tries the refunds again that Stripe did not take the first time. */
export const sendWaitingRefunds = (stripe) => async (req, res) => {
  const { sent, waiting } = await sendRefunds(stripe);
  const message = waiting ? `${sent} sent, ${waiting} still waiting. Look at them in Stripe.` : `${sent} sent`;
  res.json({ success: true, message, sent, waiting });
};
