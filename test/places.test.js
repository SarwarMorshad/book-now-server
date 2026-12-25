import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { PLACES } from "../data/places.js";
import { startServer } from "./setup.js";

let s;
before(async () => {
  s = await startServer();
});
after(() => s.stop());

const find = (name) => PLACES.find((place) => place.name === name);

test("every place has a name of its own, a country and a real time zone", () => {
  assert.ok(PLACES.length > 300);
  assert.equal(new Set(PLACES.map(({ name }) => name)).size, PLACES.length);
  for (const { name, country, code, zone } of PLACES) {
    assert.ok(name && country, name);
    assert.match(code, /^[A-Z]{2}$/, name);
    assert.doesNotThrow(() => new Intl.DateTimeFormat("en", { timeZone: zone }), name);
  }
});

test("cities are known by their English name, and by their own", () => {
  assert.equal(find("Munich").local, "München");
  assert.equal(find("Cologne").local, "Köln");
  assert.equal(find("Venice").country, "Italy");
  assert.ok(find("Milan").other.includes("Mailand"));
});

test("stations, airports and ports belong to their city", () => {
  assert.deepEqual(find("Munich").trains, ["München Hbf"]);
  assert.ok(find("London").airports.some(([code]) => code === "LHR"));
  assert.ok(find("Dover").ferries);
  assert.equal(find("Helgoland").trains, undefined);
});

test("popular places are in the list, each with its own rank", () => {
  const ranks = PLACES.flatMap(({ popular }) => popular ?? []).sort((a, b) => a - b);
  assert.deepEqual(ranks, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
});

test("anyone can get the list, and browsers may keep it", async () => {
  const { status, body, headers } = await s.call("GET", "/places");
  assert.equal(status, 200);
  assert.equal(body.places.length, PLACES.length);
  if (headers) assert.match(headers.get("cache-control"), /public/);
});
