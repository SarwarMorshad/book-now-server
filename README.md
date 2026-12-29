# Book Now server

The API behind [Book Now](https://booknowbyshovon.netlify.app): trips, bookings, payments, vendors and admins.
Node.js, Express 5, MongoDB, Firebase Authentication and Stripe. Hosted on Vercel.

## Run it

You need Node.js 22 or newer.

```bash
npm install
cp .env.example .env   # then fill it in
npm run dev:local      # temporary test database with made-up trips, gone when you stop it
npm test               # every check, on its own temporary database
```

`npm run dev` uses the database named in `.env`. **Do not point it at the live database.**
The first `dev:local` or `test` run downloads a copy of MongoDB, which takes a minute.

GitHub runs the tests on every pull request (`.github/workflows/checks.yml`). They need no secrets.

## Settings

| Name | What it is |
| --- | --- |
| `DB_USER`, `DB_PASSWORD`, `DB_CLUSTER`, `DB_NAME` | MongoDB Atlas |
| `JWT_SECRET` | Signs sessions. At least 32 characters. Changing it logs everyone out |
| `PASSPORT_KEY` | Locks passport numbers. At least 32 characters, not the same as `JWT_SECRET`. Without it nobody can book flights that need them. Changing it makes the saved numbers unreadable |
| `STRIPE_SECRET_KEY` | Stripe secret key |
| `STRIPE_WEBHOOK_SECRET` | Proves that a payment message came from Stripe. See below |
| `CLIENT_URL` | Optional. One more website address that may use this server |
| `DNS_SERVERS` | Optional. For networks that cannot look up Atlas addresses |
| `FIREBASE_PROJECT_ID` | Optional. Another Firebase project |
| `PORT`, `NODE_ENV` | Optional |

## Stripe webhook

Stripe tells the server about each finished payment, so a ticket is recorded even if the traveller's browser closed.

1. In the Stripe dashboard, in the same mode (test or live) as `STRIPE_SECRET_KEY`, add a webhook endpoint for events on
   your account:
   - Address: `https://book-now-server-two.vercel.app/api/payments/webhook`
   - Event: `payment_intent.succeeded`
2. Copy its signing secret (`whsec_...`) into `STRIPE_WEBHOOK_SECRET` in Vercel, for Production, and deploy again.

Until the secret is set the address answers 503, and Stripe tries again later. A new key or mode needs a new endpoint.

## Folders

| Folder | What is in it |
| --- | --- |
| `routes/` | Addresses, and who may use them |
| `middleware/` | Login check, roles, limits, checks on what is sent |
| `controllers/` | What each address does |
| `services/` | Rules used in more than one place: what is on sale, payments |
| `utils/` | Firebase tokens, sessions, errors |
| `data/` | The list of cities, see below |
| `scripts/`, `test/` | Local server and automated tests |

## API

All addresses start with `/api`. Send `Authorization: Bearer <token>` where a login is needed.

| Address | Who | What |
| --- | --- | --- |
| `GET /health` | Anyone | 200 when the server can reach its database and save in it, 503 when it can't. For an uptime service |
| `GET /places` | Anyone | The cities people can travel between, with countries, time zones, stations and airports |
| `POST /auth/register-or-login` | Anyone | Swaps a Firebase ID token (`idToken`) for a session of 7 days |
| `POST /auth/logout` | Logged in | Ends all of this person's sessions. Devices still logged in to Firebase get a new one |
| `PATCH /auth/update-profile` | Logged in | Name and picture |
| `GET /tickets`, `/tickets/latest`, `/tickets/advertised`, `/tickets/:id` | Anyone | Trips on sale |
| `GET /tickets/search` | Anyone | One page of trips for a search |
| `GET /tickets/home` | Anyone | Trips and lowest prices for the home page |
| `GET /tickets/timetable` | Anyone | What leaves a city on a day |
| `GET /tickets/vendor/my-tickets`, `POST /tickets`, `PATCH` and `DELETE /tickets/:id` | Vendor | Own trips |
| `GET /tickets/:id/days` | Anyone | The days of a regular trip that can be booked |
| `GET`, `POST /regular-trips`, `GET`, `PUT /regular-trips/:id` | Vendor | Own trips that run every week, one with its coming days, add one, change one |
| `PATCH /regular-trips/:id/stop` | Vendor | Stop a regular trip. Days people have booked still run |
| `PATCH /tickets/:id/cancel` | Vendor | Cancel an own trip. Everyone who paid gets all of it back |
| `POST /bookings`, `GET /bookings/my-bookings` | Logged in | Hold seats for 15 minutes (with `back`, on both trips of a return trip), own bookings |
| `GET /bookings/:id` | Its traveller, its vendor, admin | One booking |
| `PATCH /bookings/:id/cancel` | Its traveller | Let held seats go |
| `PATCH /bookings/:id/cancel-ticket` | Its traveller | Cancel a paid ticket, or only some of its `seats`, with the refund the rules allow |
| `PATCH /bookings/:id/phone` | Its traveller | Correct the phone number, for free |
| `GET /bookings/:id/other-trips` | Its traveller | Trips of the same company on the same route that the booking can move to |
| `POST`, `DELETE /bookings/:id/change` | Its traveller | Change a paid booking, or drop a change that waits for payment |
| `POST /bookings/:id/change/pay`, `/change/confirm` | Its traveller | Pay for a change |
| `GET /bookings/vendor` | Vendor | Paid bookings on own trips (`bookings`), and those cancelled later (`cancelled`) |
| `POST /bookings/check` | Vendor | Who a ticket is for, by its QR code or booking number, and whether they may board |
| `PATCH /bookings/:id/board` | Vendor | Mark a ticket as used |
| `POST /payments/create-payment-intent`, `POST /payments/confirm-payment`, `GET /payments/transactions` | Logged in | Pay |
| `POST /payments/webhook` | Stripe, by its signature | Finished payments |
| `GET /admin/tickets`, `/admin/users`, `/admin/bookings` | Admin | Lists. With `?page=1` one page, with `show` and `text` to search |
| `PATCH /admin/tickets/:id/approve`, `/reject` | Admin | Check a trip. `seen` is the `updatedAt` the admin saw; 409 when the trip changed since |
| `GET /admin/regular-trips/:id`, `PATCH` with `/approve`, `/reject` or `/advertise` | Admin | The same for a regular trip, for all of its days at once |
| `PATCH /admin/tickets/:id/advertise` | Admin | Show a trip on the home page, or take it off |
| `PATCH /admin/tickets/:id/cancel` | Admin | Cancel any trip, also of a blocked vendor. Everyone who paid gets all of it back |
| `POST /admin/refunds/send` | Admin | Send refunds again that Stripe did not take |
| `PATCH /admin/users/:id/role`, `/fraud`, `/remove-fraud` | Admin | People |

## Cities

`data/places.js` is made by `scripts/build-places.js` from three free sources: cities from [GeoNames](https://www.geonames.org) (CC BY 4.0), stations from [Trainline EU](https://github.com/trainline-eu/stations) (ODbL 1.0) and airports from [OurAirports](https://ourairports.com/data/) (public domain). Because of the station data, the list itself is under the [ODbL](https://opendatacommons.org/licenses/odbl/1-0/) too.

To add or change a city, change the script and run it again. The steps are at the top of the script.

## Refunds

The rules are in `services/refundRules.js`: 90% back more than 24 hours before the trip leaves, 50% from 6 to 24 hours,
nothing later, and everything when the vendor or an admin cancels the trip. **The website explains them too, in its `src/utils/refunds.js`.
Change both together.**

A ticket is cancelled first and the refund follows. One that Stripe does not take stays `waiting` on the booking until
an admin sends it again.

Some seats of a ticket can be cancelled too (`services/cancelSeats.js`), by the same rules for each seat. The others keep
their seats and get a new QR code. It is kept in `booking.changes` with the `cancelled` seats, and the part that is not
given back is added to `booking.keptFees`.

## Regular trips

`services/regularTrips.js`. A trip that runs every week is kept in `regularTrips`. Each of its days is an ordinary trip in
`tickets` with a `regularId`, so booking, changing, cancelling and refunds need to know nothing about it. Days go on sale
8 weeks ahead. There is no background job: the first visitor of a day adds the next one (`keepFilled`).

An admin approves it once. After that a new price, name or number of seats counts at once. Another route, weekday, time or
boarding place waits in `change` until an admin approves it. Days people have booked keep their old journey. A day that is
taken away while an old booking names it becomes `removed`, and nobody can see or book it.

## Return trips

`services/pairs.js`. A return trip is two bookings that point at each other in `pair`. They are held, paid for and let go
together: one Stripe payment for both, and if one trip can't be had any more, all of the money goes back. After that
each is a ticket of its own, with its own changes and refunds. When the vendor or an admin cancels one, the other gets
`pair.isFree`: until it leaves, its traveller can cancel it and get everything back.

## Changing a booking

`services/changes.js`, with the rules in `services/changeRules.js`. Until 24 hours before the trip leaves, a traveller can
change the date, class, seats, boarding point, names and passport numbers. Each kind of change costs €3, plus or minus the
price difference. New seats or another boarding place that a new date or class forces on someone are free. New seats are held for 15 minutes and the old ones are kept until the change is paid. When nothing is due, it
happens at once and the rest goes back to the card. `services/ledger.js` works out which payment each refund comes from.
**The website works out the same amounts in its `src/utils/changes.js`. Change both together.**

## Checking tickets

`services/boarding.js`. The QR on a paid ticket holds a code signed with `JWT_SECRET`, so a new secret also makes QR codes that were printed or saved before stop working. The booking number still works then. A ticket can be used once, from 12 hours before the trip leaves until 12 hours after, and only by the vendor who sold it. A used ticket can't be cancelled by the traveller.

## Passport numbers

`services/passports.js`. Only flights through passport control ask for them, such as Berlin to London. The server works that out from the two countries (`services/places.js`). They are kept apart from the booking, in `passports`,
encrypted with `PASSPORT_KEY` (AES-256-GCM). The only answer that holds them is `POST /bookings/check`, for the vendor
who sells the trip, while people can still travel on the ticket.

MongoDB deletes them by itself (an index on `deleteAt`): 7 days after the trip leaves, or 3 days after booking when
nobody pays. Cancelling a passenger, a paid ticket or a whole trip deletes theirs at once.

## Security rules

- Who someone is comes only from a Firebase token signed by Google, with a confirmed email address.
- Roles and blocks are read from the database on every request, so a change counts at once.
- Only the super admin can add or remove admins. Nobody can change the super admin through the API.
  It is an admin with `isSuperAdmin: true`, set by hand in the `users` collection.
- A booking is paid only when Stripe says the full amount arrived for that booking. It is recorded once.
- Every field that is sent is checked, and fields that are not expected are dropped.
- Errors never contain inner details, and the log never contains what people sent.
- Limits on logins, bookings and payments are counted in the database, so all running copies of the server share them. The general limit on requests is counted inside each copy. They slow abuse down but are not a full shield.
