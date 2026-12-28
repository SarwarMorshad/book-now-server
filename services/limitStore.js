import { createHmac } from "node:crypto";
import { getCollections } from "../config/db.js";

/**
 * Counts tries in the database, so that every running copy of the server shares one count.
 * MongoDB deletes each count by itself after its time.
 */
export class LimitStore {
  constructor(name) {
    this.name = name;
  }

  init({ windowMs }) {
    this.windowMs = windowMs;
  }

  /** Internet addresses are personal, so only a scrambled form is saved. */
  idFor(key) {
    return createHmac("sha256", process.env.JWT_SECRET).update(`${this.name}:${key}`).digest("base64url");
  }

  async increment(key) {
    const now = new Date();
    const isOver = { $lte: [{ $ifNull: ["$resetAt", now] }, now] };
    const count = () =>
      getCollections().limits.findOneAndUpdate(
        { _id: this.idFor(key) },
        [
          {
            $set: {
              count: { $cond: [isOver, 1, { $add: ["$count", 1] }] },
              resetAt: { $cond: [isOver, new Date(now.getTime() + this.windowMs), "$resetAt"] },
            },
          },
        ],
        { upsert: true, returnDocument: "after", timeoutMS: 3000 },
      );
    // Two first tries at the same moment can both want to create the count. The second then finds it.
    const saved = await count().catch((error) => {
      if (error.code !== 11000) throw error;
      return count();
    });
    return { totalHits: saved.count, resetTime: saved.resetAt };
  }

  async decrement(key) {
    await getCollections().limits.updateOne({ _id: this.idFor(key), count: { $gt: 0 } }, { $inc: { count: -1 } });
  }

  async resetKey(key) {
    await getCollections().limits.deleteOne({ _id: this.idFor(key) });
  }
}
