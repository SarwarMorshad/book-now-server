import { pingDB, trySaving } from "../config/db.js";

/** For an uptime service: 200 when the server can reach its database and save in it, 503 when it can't. */
export const health = async (req, res) => {
  res.set("Cache-Control", "no-store");
  // Only the kind of error goes in the log: its message can hold the database's address.
  const fail = (message, error) => {
    console.error("Health check:", message, error.codeName ?? error.name);
    res.status(503).json({ success: false, message });
  };
  try {
    await pingDB();
  } catch (error) {
    return fail("The database does not answer.", error);
  }
  try {
    await trySaving();
  } catch (error) {
    return fail("The database can't save anything.", error);
  }
  res.json({ success: true, message: "All good." });
};
