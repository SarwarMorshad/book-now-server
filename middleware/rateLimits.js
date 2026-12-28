import { rateLimit } from "express-rate-limit";
import { LimitStore } from "../services/limitStore.js";

const limit = (options) =>
  rateLimit({
    windowMs: 15 * 60 * 1000,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: { success: false, message: "Too many tries. Wait a few minutes and try again." },
    ...options,
  });

/** One count for all copies of the server. When it can't be saved, people can still go on. */
const shared = (name, options) => limit({ store: new LimitStore(name), passOnStoreError: true, ...options });

// Many phones can share one address, so the limits by address are generous. This one is for every request, so
// each copy of the server counts for itself, which costs no time.
export const byAddress = () => limit({ limit: 1500 });
export const logins = () => shared("login", { limit: 300 });

/** Use after `authenticate`. `name` keeps the count of one kind of request apart from the others. */
export const byPerson = (name, max) => shared(name, { limit: max, keyGenerator: (req) => req.user._id.toString() });
