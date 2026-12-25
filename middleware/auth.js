import { ObjectId } from "mongodb";
import { getCollections } from "../config/db.js";
import { HttpError } from "../utils/httpError.js";
import { readSession, versionOf } from "../utils/session.js";

/**
 * Puts the person on `req.user`. They are read from the database on every request,
 * so a new role, a block or logging out counts at once.
 */
export const authenticate = async (req, res, next) => {
  const token = /^Bearer (\S+)$/.exec(req.get("authorization") ?? "")?.[1];
  const session = token && (await readSession(token));
  const user = session && (await getCollections().users.findOne({ _id: new ObjectId(session.userId) }));
  if (!user || versionOf(user) !== session.version) throw new HttpError(401, "Log in again to continue.");
  req.user = user;
  next();
};

export const allow =
  (...roles) =>
  (req, res, next) => {
    if (!roles.includes(req.user.role)) throw new HttpError(403, "Your account can't do this.");
    next();
  };

export const notBlocked = (req, res, next) => {
  if (req.user.isFraud) throw new HttpError(403, "Your account is blocked from selling.");
  next();
};
