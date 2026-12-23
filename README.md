# Grabit Server

The REST and real-time API for **Grabit.com**, a marketplace where people buy
and sell pre-owned goods. Buyers search listings, order and pay online; sellers
list items and ship orders; admins approve sellers and listings, issue refunds
and watch platform analytics.

This repository is the backend only. The Next.js client owns sign-up and
sign-in (Better Auth); this server verifies the JWTs it issues.

| | |
|---|---|
| Live API URL | _not recorded yet — add after deployment_ |
| Health check | `GET /health` |
| API base path | `/api/v1` |

## Features

**Core challenges**

| Challenge | Where it lives |
|---|---|
| AI shopping assistant | `POST /ai/chat`: constraints are extracted from the message, only approved listings are retrieved from MongoDB, Gemini sees public fields only, and the cards returned are the real documents |
| Server-side search, filter, sort, pagination | `GET /listings`, built from MongoDB operators (`$and`, `$or`, `$in`, `$regex` / text, range filters, `skip` / `limit`) |
| JWT authentication and RBAC | Better Auth JWTs verified against its JWKS with `jose`; role, seller status and ban flag are re-read from MongoDB on every request |
| Analytics | Buyer, seller, admin and public figures computed with aggregation pipelines |

**Optional features**

| Feature | Notes |
|---|---|
| Real-time buyer–seller messaging | Socket.IO with the same JWT in the handshake; REST endpoints work without it. Needs a long-running host |
| Wishlist price-drop notifications | Sent to everyone who saved a listing when its price falls |
| PDF invoice | `GET /payments/invoice/:orderId/pdf` for paid orders |
| Featured (promoted) listings | Server-priced plans: 7 days ৳499, 30 days ৳1,499; at most 12 featured at once |
| Email notifications | Order confirmation, payment success, refunds, listing approval and rejection, seller-application decisions. Skipped when SMTP is not configured; never fails the request |

## Run locally

Requires Node.js 20.19+ and MongoDB (Atlas, or a local replica set so that
transactions are real).

```bash
npm install
cp .env.example .env   # then fill in your own values
npm run dev            # http://localhost:5000
```

```bash
npm run typecheck
npm run build && npm start
```

The client app must be running (or deployed) at `BETTER_AUTH_URL` for any
signed-in request to work, because the signing keys are fetched from it.

## Tests

The tests start the real app against a throwaway database on the MongoDB
server you point them at, sign their own JWTs, and stub only the outside
services (SSLCommerz, Gemini, SMTP, Cloudinary).

```powershell
$env:TEST_MONGODB_URI = 'mongodb://127.0.0.1:27017/?replicaSet=rs0'
npm test
```

`tests/api-security.test.ts` calls every registered route as each kind of
account (buyer, pending / approved / suspended seller, admin, banned, anonymous)
and fails if a route is added without being listed there. The same file covers
payment tampering, concurrent duplicates, CORS and malformed input.

## Environment variables

[`.env.example`](.env.example) is the full list. Never commit `.env`.

| Variable | Needed for |
|---|---|
| `MONGODB_URI` | **Required.** The only variable the server will not start without |
| `MONGODB_DB_NAME` | Database to use, whatever the URI names (default `grabit`). Must match the client's |
| `MONGODB_MAX_POOL_SIZE` | Most connections one process opens (default 10) |
| `CLIENT_ORIGIN` | CORS and Socket.IO allow-list, comma separated. The first entry is used for payment redirects and email links |
| `BETTER_AUTH_URL` | Verifying sign-ins. Must equal the client's Better Auth URL exactly |
| `CLOUDINARY_*` | Uploads |
| `SSLCOMMERZ_*`, `PAYMENT_*_URL` | Payments and refunds. The four URLs must be public `https` addresses of this API |
| `GEMINI_API_KEY`, `GEMINI_MODEL` | AI assistant |
| `SMTP_*`, `SMTP_FROM` | Email |
| `TRUST_PROXY` | Number of reverse proxies in front (default 1 on Vercel or in production) |

In production the server logs a `[config]` warning at start-up for each setting
that is missing or still points at `localhost`.

## API

All responses are `{ success, message, data, meta? }`; errors add `errors[]`
for validation failures. "Seller" below means an **approved** seller.

| Prefix | Endpoints | Who |
|---|---|---|
| `/categories` | list, one by id or slug | public |
| | admin list, create, update, delete | admin |
| `/listings` | browse, detail, locations | public |
| | `my`, `my/counts`, create, edit, `:id/promote` | owning seller |
| | delete | owning seller, admin |
| | `admin/all`, approve, reject, feature | admin |
| `/orders` | create, `my`, detail, deliver; cancel (buyer only) | the parties (admin can view and cancel) |
| | `seller`, ship | owning seller |
| | list all, refund | admin |
| `/payments` | init (10 per hour) | the order's buyer |
| | `success`, `fail`, `cancel`, `ipn` | gateway callbacks, verified server-side |
| | ledger | admin |
| | receipt and PDF invoice | the order's buyer, admin |
| `/reviews` | testimonials, by seller | public |
| | create, mine, edit, delete | the buyer (admin can delete) |
| | list all | admin |
| `/wishlist` | list, add, remove, check | any non-admin |
| `/conversations`, `/messages` | threads, messages, read state, unread count | participants |
| `/notifications` | list, unread count, mark read | own |
| `/promotions` | mine, detail | seller, admin (detail) |
| `/seller-applications` | submit, mine | applicant |
| | queue, detail, approve, reject | admin |
| `/users` | `me` (read, update) | own |
| | list, detail, ban, unban, promote / reinstate, suspend | admin |
| `/analytics` | `buyer`, `seller`, `admin/*`, `public` | by role |
| `/ai` | `chat` (20 per hour signed in, 5 as a guest), `health` | public / admin |
| `/uploads` | avatar, listing images, document, delete (50 uploads per hour) | by role, own files |

The general limit is 300 requests per 15 minutes per IP address.

## Payments

1. `POST /orders` copies the price from the listing; the client never sends an amount.
2. `POST /payments/init` writes a pending payment with a unique transaction id and returns the gateway URL.
3. A callback is accepted only after the gateway's own validation API confirms the same transaction id, amount and currency. The callback body alone never marks anything paid.
4. Settlement (payment paid, order confirmed, listing sold) is one transaction and runs once however many callbacks arrive.

If the gateway confirms money that can no longer be applied (the item sold to
someone else first), the payment is returned by `GET /payments` with
`needsReconciliation: true`. Refund it from the SSLCommerz merchant panel.

## Deployment

**Recommended: a long-running Node host** (Render, Railway, Fly.io). Everything
works, including Socket.IO.

- Build command `npm install && npm run build`, start command `npm start`, health check `/health`.
- Set the variables above, with `NODE_ENV=production`.
- On a VPS, run `npm start` under a process manager (systemd or pm2), allow the
  server's address in Atlas network access, and stop it with `SIGTERM` so
  requests finish before the database connection closes.

The process keeps one MongoDB client. The driver reconnects it after an
interruption; meanwhile requests that need the database fail, and they work
again without a restart.

**Vercel** also runs the REST API: it uses `src/app.ts`, which opens the
database connection and builds indexes on the first request. Differences:

- Real-time messaging is not set up there. Vercel can serve WebSockets, but that
  needs the client to use the `websocket` transport only and a shared store (such
  as Redis) to reach users connected to another instance. REST messaging works.
- The platform caps request bodies at about 4.5 MB, so large uploads fail there although the API itself accepts 5 MB per image and 8 images. Seller documents are capped at 4 MB so they fit under it.
- Rate-limit counters are kept per function instance.

After deploying, set the client's API base URL to `https://<host>/api/v1`, add
the client's domain to `CLIENT_ORIGIN`, and allow the host in MongoDB Atlas
network access (`0.0.0.0/0` on Vercel, which has no fixed outbound IP).

## Accounts for testing

Accounts are created through the client's sign-up page. There is no seed script
and no shared password in this repository.

| Role | How to get one |
|---|---|
| Buyer | Sign up |
| Seller | Sign up as a seller, then approve the application as an admin |
| Admin | Sign up, then set `role: "admin"` on that document in the `users` collection |

_Submission test credentials: add them here once the deployed accounts exist._

## Known limits

- The 12-listing featured cap is checked just before settlement, so two payments landing at the same instant could exceed it.
- A seller can edit a pending listing between an admin opening it and approving it.
- Seller documents uploaded before they became private are still publicly reachable by their URL; re-upload or change their delivery type in Cloudinary.
- The tests stub SSLCommerz, Gemini, SMTP and Cloudinary; run a sandbox payment and one upload on the deployed API before relying on it.

## Stack

Node.js (ES modules) · TypeScript (strict) · Express 5 · MongoDB native driver

| Package | Used for |
|---|---|
| `express`, `cors`, `helmet`, `express-rate-limit` | HTTP and hardening |
| `mongodb` | database |
| `zod`, `dotenv` | request and environment validation |
| `jose` | JWT verification |
| `socket.io` | real-time messaging |
| `sslcommerz-lts` | payment gateway |
| `cloudinary`, `multer` | uploads |
| `nodemailer` | email |
| `tsx`, `typescript`, `socket.io-client` | development and tests |

## Structure

```text
src/
├── config/        env, database, indexes, Cloudinary
├── modules/       one folder per feature: routes / controller / service / validation
├── middlewares/   auth, roles, ownership, rate limits, uploads, errors
├── utils/         response envelope, errors, transactions, validation
├── routes/        the single router registry
├── app.ts         Express app (also the serverless entry point)
└── server.ts      long-running server with Socket.IO
tests/
```

Layering: `route → controller → service → database`. The full specification is
in the project's `docs/` folder, next to this repository.
