import { pingDB } from "../config/db.js";

/** For an uptime service: 200 when the server can reach its database, 503 when it can't. */
export const health = async (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    await pingDB();
  } catch (error) {
    // Only the kind of error: its message can hold the database's address.
    console.error("Health check: the database did not answer:", error.name);
    return res.status(503).json({ success: false, message: "The database does not answer." });
  }
  res.json({ success: true, message: "All good." });
};
