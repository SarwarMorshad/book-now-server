const formats = new Map();

/** What a clock shows in a time zone: "2026-12-25 13:45". Making a format is slow, so each is kept. */
const clockIn = (zone, moment) => {
  if (!formats.has(zone)) {
    const options = { dateStyle: "short", timeStyle: "short", timeZone: zone };
    formats.set(zone, new Intl.DateTimeFormat("sv-SE", options));
  }
  return formats.get(zone).format(moment);
};

const aheadOf = (zone, moment) => Date.parse(`${clockIn(zone, moment).replace(" ", "T")}Z`) - moment;

/** The moment a clock in a time zone shows this day and time, in summer and in winter. */
export const momentOf = (day, time, zone) => {
  const asUtc = Date.parse(`${day}T${time}:00Z`);
  // The first try can fall on the other side of a clock change, so it is done once more from there.
  const near = asUtc - aheadOf(zone, asUtc);
  return new Date(asUtc - aheadOf(zone, near));
};
