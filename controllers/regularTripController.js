import { getCollections } from "../config/db.js";
import {
  addRegularTrip,
  changeRegularTrip,
  judgeRegularTrip,
  regularTripsOf,
  regularTripWithDays,
  showOnHome,
  stopRegularTrip,
} from "../services/regularTrips.js";
import { checkRoomOnHome } from "../services/adminLists.js";
import { HttpError } from "../utils/httpError.js";

// Vendor

export const getOwn = async (req, res) => {
  res.json({ success: true, regularTrips: await regularTripsOf(req.user.email) });
};

export const getOne = async (req, res) => {
  const { regularId: _id } = req.ids;
  res.json({ success: true, ...(await regularTripWithDays({ _id, vendorEmail: req.user.email })) });
};

export const add = async (req, res) => {
  const regular = await addRegularTrip(req.user, req.body);
  res.status(201).json({ success: true, message: "Sent. An admin will check it soon.", regular });
};

export const change = async (req, res) => {
  const { regular, isWaiting } = await changeRegularTrip(req.user, req.ids.regularId, req.body);
  const message = isWaiting ? "Saved. An admin will check what needs checking." : "Changes saved";
  res.json({ success: true, message, regular });
};

export const stop = async (req, res) => {
  await stopRegularTrip(req.user, req.ids.regularId);
  res.json({ success: true, message: "Trip stopped. Days people have booked still run." });
};

// Admin

export const getAny = async (req, res) => {
  res.json({ success: true, ...(await regularTripWithDays({ _id: req.ids.regularId })) });
};

export const approve = async (req, res) => {
  await judgeRegularTrip(req.ids.regularId, { seen: req.body.seen, isApproved: true });
  res.json({ success: true, message: "Regular trip approved" });
};

export const reject = async (req, res) => {
  await judgeRegularTrip(req.ids.regularId, { seen: req.body.seen, isApproved: false });
  res.json({ success: true, message: "Rejected" });
};

export const toggleAdvertisement = async (req, res) => {
  const { regularId: _id } = req.ids;
  const regular = await getCollections().regularTrips.findOne({ _id });
  if (!regular) throw new HttpError(404, "We can't find this regular trip.");
  if (regular.verificationStatus !== "approved") throw new HttpError(400, "Approve the trip first.");
  const isAdvertised = !regular.isAdvertised;
  if (isAdvertised) await checkRoomOnHome();
  await showOnHome(_id, isAdvertised);
  res.json({
    success: true,
    message: isAdvertised ? "Shown on the home page" : "Removed from the home page",
    isAdvertised,
  });
};
