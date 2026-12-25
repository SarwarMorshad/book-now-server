// Makes data/places.js, the cities people can travel between. Run it only to change that list:
//   node scripts/build-places.js <folder with the four files below>
// - cities15000.txt (unzipped) and admin1CodesASCII.txt: https://download.geonames.org/export/dump/
// - stations.csv: https://github.com/trainline-eu/stations
// - airports.csv: https://ourairports.com/data/
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

/** How many cities of each country, the largest first. */
const CITIES = {
  DE: 62,
  FR: 26,
  GB: 24,
  IT: 22,
  ES: 20,
  PL: 14,
  NL: 12,
  BE: 8,
  CH: 8,
  AT: 7,
  CZ: 6,
  SE: 7,
  NO: 5,
  DK: 5,
  FI: 5,
  PT: 5,
  IE: 4,
  GR: 5,
  HU: 5,
  RO: 7,
  BG: 4,
  HR: 4,
  SK: 3,
  SI: 2,
  RS: 3,
  BA: 2,
  AL: 1,
  MK: 1,
  ME: 1,
  XK: 1,
  UA: 0,
  MD: 1,
  LT: 3,
  LV: 1,
  EE: 2,
  LU: 1,
  MT: 0,
  CY: 2,
  IS: 1,
  TR: 1,
};
/** Smaller places people travel to, and ferry towns. */
const ALSO = {
  DE: [
    "Konstanz",
    "Cuxhaven",
    "Flensburg",
    "Stralsund",
    "Weimar",
    "Bamberg",
    "Bayreuth",
    "Passau",
    "Garmisch-Partenkirchen",
    "Emden",
    "Wilhelmshaven",
    "Lindau",
  ],
  FR: ["Calais", "Cannes", "Avignon", "Cherbourg", "Ajaccio", "Bastia", "Dunkerque", "Colmar", "La Rochelle"],
  GB: ["Dover", "Oxford", "Cambridge", "York", "Bath", "Brighton", "Harwich", "Inverness", "Portsmouth"],
  IT: ["Pisa", "Siena", "Ancona", "Civitavecchia", "Olbia", "Rimini", "Como", "Venice"],
  ES: ["Algeciras", "Donostia / San Sebastián", "Girona", "Toledo", "Santiago de Compostela", "Ibiza"],
  AT: ["Bregenz", "Villach"],
  CH: ["Lugano"],
  BE: ["Oostende"],
  UA: ["Kyiv", "Lviv"],
  CY: ["Larnaca"],
  MT: ["Valletta"],
  LU: ["Luxembourg"],
  NO: ["Kristiansand"],
  SE: ["Trelleborg", "Visby"],
  GR: ["Piraeus", "Chania", "Corfu"],
  HR: ["Dubrovnik", "Zadar"],
  CZ: ["Karlovy Vary"],
  PT: ["Faro", "Funchal"],
  FI: ["Rovaniemi"],
  PL: ["Zakopane", "Sopot"],
};
const POPULAR = "Berlin,Munich,Hamburg,Cologne,Frankfurt am Main,Paris,Amsterdam,Vienna,Prague,London".split(",");
/** Too small for the GeoNames file. Kept by hand, with GeoNames positions. */
const BY_HAND = [
  ["Helgoland", "Schleswig-Holstein", "DE", "Europe/Berlin", 54.18, 7.89, 1300],
  ["Hook of Holland", "South Holland", "NL", "Europe/Amsterdam", 51.98, 4.13, 11000],
  ["Interlaken", "Bern", "CH", "Europe/Zurich", 46.69, 7.86, 5700],
  ["Hirtshals", "North Denmark", "DK", "Europe/Copenhagen", 57.59, 9.96, 5500],
];
/** Suburbs, and places without a use here. */
const SKIP = [
  "Birkirkara",
  "Sollentuna",
  "Vantaa",
  "Espoo",
  "Amadora",
  "Southend-on-Sea",
  "Saint-Quentin-en-Yvelines",
  "San Pawl il-Bahar",
  "Bergisch Gladbach",
  "Recklinghausen",
];
/** The English name, where the sources do not have it. */
const ENGLISH = {
  Köln: "Cologne",
  "Gasteiz / Vitoria": "Vitoria-Gasteiz",
  "Donostia / San Sebastián": "San Sebastián",
  "Kingston upon Hull": "Hull",
  "Newcastle upon Tyne": "Newcastle",
  "Almere Stad": "Almere",
  "Reggio nell'Emilia": "Reggio Emilia",
  Århus: "Aarhus",
  Palma: "Palma de Mallorca",
  "Sankt Gallen": "St. Gallen",
  Zürich: "Zurich",
  Gent: "Ghent",
  Brugge: "Bruges",
  Luzern: "Lucerne",
  Sevilla: "Seville",
  Iaşi: "Iași",
  Constanţa: "Constanța",
  Timişoara: "Timișoara",
  Braşov: "Brașov",
  Pátra: "Patras",
  Lárisa: "Larissa",
  Chaniá: "Chania",
};
const NO_TRAIN = [
  "Helgoland",
  "Ibiza",
  "Corfu",
  "Funchal",
  "Visby",
  "Las Palmas de Gran Canaria",
  "Dubrovnik",
  "Chania",
  "Reykjavík",
  "Valletta",
  "Larnaca",
  "Nicosia",
  "Limassol",
];
/** Cities with several big stations, where the source marks only one. */
const TRAINS = {
  Paris: ["Paris Gare du Nord", "Paris Gare de l'Est", "Paris Gare de Lyon", "Paris Montparnasse"],
  London: ["London St Pancras", "London King's Cross", "London Euston", "London Paddington", "London Victoria"],
  "Frankfurt am Main": ["Frankfurt (Main) Hbf"],
  "Hook of Holland": ["Hoek van Holland Haven"],
  Interlaken: ["Interlaken Ost", "Interlaken West"],
  Hirtshals: ["Hirtshals"],
  Madrid: ["Madrid Puerta de Atocha", "Madrid Chamartín"],
  Dover: ["Dover Priory"],
  Harwich: ["Harwich International"],
  Brussels: ["Bruxelles-Midi"],
  Edinburgh: ["Edinburgh Waverley"],
  Glasgow: ["Glasgow Central"],
  Manchester: ["Manchester Piccadilly"],
  Liverpool: ["Liverpool Lime Street"],
  Belfast: ["Belfast Grand Central"],
  Hull: ["Hull Paragon"],
  Dublin: ["Dublin Connolly", "Dublin Heuston"],
  Arnhem: ["Arnhem Centraal"],
  Almere: ["Almere Centrum"],
  Ostrava: ["Ostrava hl.n."],
  Szczecin: ["Szczecin Główny"],
  Gdynia: ["Gdynia Główna"],
  Bern: ["Bern"],
  "Saint-Étienne": ["Saint-Étienne Châteaucreux"],
  "Reggio Emilia": ["Reggio Emilia"],
  "Reggio Calabria": ["Reggio Calabria Centrale"],
  "Vitoria-Gasteiz": ["Vitoria-Gasteiz"],
  "Klagenfurt am Wörthersee": ["Klagenfurt Hbf"],
  "Cluj-Napoca": ["Cluj-Napoca"],
  Larissa: ["Larissa"],
  Oulu: ["Oulu"],
};
/** Airports whose name does not show which city they serve. */
const AIRPORTS = { BGY: "Milan", KEF: "Reykjavík", BVA: "Paris", NYO: "Stockholm", MLA: "Valletta" };
/** Not in the three sources. Kept by hand. */
const BUS = {
  Berlin: "Berlin ZOB",
  Munich: "München ZOB",
  Hamburg: "Hamburg ZOB",
  Hannover: "Hannover ZOB",
  Bremen: "Bremen ZOB",
  London: "Victoria Coach Station",
  Paris: "Paris Bercy Seine",
  Vienna: "Vienna International Busterminal",
  Prague: "Praha Florenc",
  Budapest: "Budapest Népliget",
  Milan: "Milano Lampugnano",
  Barcelona: "Barcelona Nord",
  Madrid: "Madrid Estación Sur",
};
const FERRY = {
  Cuxhaven: "Cuxhaven ferry port",
  Helgoland: "Helgoland harbour",
  Kiel: "Kiel ferry port",
  Rostock: "Rostock Überseehafen",
  Lübeck: "Travemünde Skandinavienkai",
  Calais: "Port of Calais",
  Dover: "Port of Dover",
  Dunkirk: "Port of Dunkirk",
  Trelleborg: "Port of Trelleborg",
  Civitavecchia: "Port of Civitavecchia",
  Olbia: "Port of Olbia",
  Ancona: "Port of Ancona",
  Piraeus: "Port of Piraeus",
  "Hook of Holland": "Hook of Holland ferry port",
  Harwich: "Harwich International Port",
  Helsinki: "Helsinki West Harbour",
  Tallinn: "Tallinn Old City Harbour",
  Split: "Port of Split",
  Hirtshals: "Port of Hirtshals",
};

const folder = process.argv[2];
const lines = (name) => readFileSync(path.join(folder, name), "utf8").split(/\r?\n/).filter(Boolean);
const plain = (text) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
const km = (a, b) => {
  const rad = Math.PI / 180;
  const h =
    Math.sin(((b[0] - a[0]) * rad) / 2) ** 2 +
    Math.cos(a[0] * rad) * Math.cos(b[0] * rad) * Math.sin(((b[1] - a[1]) * rad) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
};
/** One line of a file with quotes around some values. */
const quoted = (line) =>
  [...line.matchAll(/(?:^|,)(?:"((?:[^"]|"")*)"|([^,]*))/g)].map(([, a, b]) => a?.replaceAll('""', '"') ?? b);

const states = new Map(lines("admin1CodesASCII.txt").map((line) => line.split("\t").slice(0, 2)));
const countries = new Intl.DisplayNames("en", { type: "region" });

const everywhere = lines("cities15000.txt")
  .map((line) => line.split("\t"))
  .filter((c) => /^PPL(A\d?|C|G)?$/.test(c[7]) && c[8] in CITIES && !SKIP.includes(c[2]))
  .map((c) => ({
    name: c[1],
    ascii: c[2],
    alternate: c[3].split(","),
    at: [+c[4], +c[5]],
    code: c[8],
    state: states.get(`${c[8]}.${c[10]}`),
    people: +c[14],
    zone: c[17],
  }))
  .sort((a, b) => b.people - a.people);

const chosen = [];
for (const [code, most] of Object.entries(CITIES)) {
  const here = everywhere.filter((city) => city.code === code);
  const picked = [];
  for (const city of here) {
    // Parts of a big city, such as the boroughs of London, are not places of their own.
    if (picked.length < most && !picked.some((big) => km(big.at, city.at) < (big.people > 2e6 ? 25 : 7)))
      picked.push(city);
  }
  for (const name of ALSO[code] ?? []) {
    const city = here.find(
      (one) =>
        one.name === name ||
        one.ascii === plain(name) ||
        plain(one.name) === plain(name) ||
        one.alternate.includes(name),
    );
    if (!city) console.warn("not found:", code, name);
    else if (!picked.includes(city)) picked.push(city);
  }
  chosen.push(...picked);
}
for (const [name, state, code, zone, lat, lon, people] of BY_HAND)
  chosen.push({ name, state, code, zone, at: [lat, lon], people });

const [head, ...rows] = lines("stations.csv").map((line) => line.split(";"));
const stations = rows
  .map((row) => Object.fromEntries(head.map((key, i) => [key, row[i]])))
  .filter((s) => s.country in CITIES && s.latitude && s.is_suggestable === "t")
  .map((s) => ({ ...s, at: [+s.latitude, +s.longitude] }));
const children = Map.groupBy(stations, (s) => s.parent_station_id);
const LANGUAGES = ["en", "de", "fr", "es", "it", "nl", "cs", "pl", "da", "sv"].map((language) => `info:${language}`);

const airports = lines("airports.csv")
  .slice(1)
  .map(quoted)
  .filter(
    (a) =>
      a[11] === "yes" &&
      a[13] &&
      /large|medium/.test(a[2]) &&
      (a[8] in CITIES || a[13] === "BSL") &&
      !["ECN", "CAT", "FCN", "DOL"].includes(a[13]),
  )
  .map((a) => ({ name: a[3], at: [+a[4], +a[5]], code: a[8], iata: a[13], large: a[2] === "large_airport" }));

const places = chosen
  .map((city) => {
    const names = new Set([city.name, city.ascii].filter(Boolean).map(plain));
    const near = stations.filter((s) => s.country === city.code && km(s.at, city.at) < 15);
    const known = near
      .filter((s) => [s.name, ...LANGUAGES.map((key) => s[key])].some((n) => n && names.has(plain(n))))
      .sort((a, b) => (children.get(b.id)?.length ?? 0) - (children.get(a.id)?.length ?? 0));
    // Some stations are only listed with more words: "Trondheim S".
    const starts = near
      .filter((s) => s.is_airport !== "t" && [...names].some((n) => plain(s.name).startsWith(n)))
      .sort((a, b) => (b.is_main_station === "t") - (a.is_main_station === "t") || a.name.length - b.name.length);
    const root = known[0] ?? starts[0];
    const kids = (root && children.get(root.id)) ?? [];
    const main = kids.filter((s) => s.is_main_station === "t" && s.is_airport !== "t");

    const own = known[0]?.name.replace(/ (\(.*\)|Hbf|Central|hl\.n\.)$/, "");
    const name = ENGLISH[city.name] ?? (known[0]?.["info:en"] || city.name);
    const local = own && plain(own) !== plain(name) ? own : undefined;
    const trains = NO_TRAIN.includes(name)
      ? []
      : (TRAINS[name] ?? (main.length ? main : root ? [root] : []).map((s) => s.name));
    const flights = airports
      .filter((a) => {
        const far = km(a.at, city.at);
        if (far > (AIRPORTS[a.iata] ? 110 : 75)) return false;
        const named = [name, city.name, local].some((n) => n && plain(a.name).includes(plain(n)));
        const nearest = chosen.reduce((best, other) => (km(a.at, other.at) < km(a.at, best.at) ? other : best));
        if (AIRPORTS[a.iata]) return AIRPORTS[a.iata] === name;
        return named || (nearest === city && far < 30);
      })
      .sort((a, b) => b.large - a.large || km(a.at, city.at) - km(b.at, city.at));
    const other = [...new Set([...LANGUAGES.map((key) => known[0]?.[key]), city.name])].filter(
      (n) => n && ![name, local].some((known) => known && plain(known) === plain(n)),
    );
    return {
      name,
      ...(local && { local }),
      ...(other.length && { other }),
      state: city.state?.includes(name) || city.state === city.name ? undefined : city.state,
      country: city.code === "TR" ? "Turkey" : countries.of(city.code),
      code: city.code,
      zone: city.zone,
      ...(POPULAR.includes(name) && { popular: POPULAR.indexOf(name) + 1 }),
      people: city.people,
      ...(trains.length && { trains }),
      ...(BUS[name] && { buses: [BUS[name]] }),
      ...(FERRY[name] && { ferries: [FERRY[name]] }),
      ...(flights.length && { airports: flights.map(({ name, iata }) => [iata, name]) }),
    };
  })
  .sort((a, b) => b.people - a.people)
  .map(({ people, ...place }) => place);

const twice = places.filter((place, i) => places.findIndex(({ name }) => name === place.name) !== i);
if (twice.length) console.warn("same name twice:", twice.map(({ name, code }) => `${name} ${code}`).join(", "));
writeFileSync(
  new URL("../data/places.js", import.meta.url),
  `// Made by scripts/build-places.js, the largest cities first. Change it there.
// Cities: GeoNames (CC BY 4.0). Stations: Trainline EU (ODbL 1.0), so this list may be used under the same licence. Airports: OurAirports.
export const PLACES = [
${places.map((place) => `  ${JSON.stringify(place)},`).join("\n")}
];
`,
);
console.log(places.length, "places");
