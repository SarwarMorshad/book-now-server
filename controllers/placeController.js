import { PLACES } from "../data/places.js";

/** Every city people can travel between. It changes only with a new version of the server, so browsers may keep it. */
export const getPlaces = (req, res) => {
  res.set("Cache-Control", "public, max-age=3600, stale-while-revalidate=86400");
  res.json({ success: true, places: PLACES });
};
