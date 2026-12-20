import { rateLimit } from "express-rate-limit";

const limit = (options) =>
  rateLimit({
    windowMs: 15 * 60 * 1000,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: { success: false, message: "Too many tries. Wait a few minutes and try again." },
    ...options,
  });

// Many phones in Bangladesh share one address, so the limits by address are generous.
export const byAddress = () => limit({ limit: 1500 });
export const logins = () => limit({ limit: 300 });

/** Use after `authenticate`. */
export const byPerson = (max) => limit({ limit: max, keyGenerator: (req) => req.user._id.toString() });
