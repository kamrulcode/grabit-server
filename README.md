# Grabit Server

Express REST API for **Grabit.com** — a community buy & sell marketplace for pre-owned goods.
The full specification lives in [`../docs/`](../docs/README.md); this folder is the backend only.

> **Status: optional-features phase.** On top of the foundation (validated env,
> MongoDB connection, CORS/Helmet/JSON/mongo-sanitize/rate-limit middleware,
> error envelope, `/health`), JWT verification (`jose` JWKS + DB-reloaded
> roles), authorization/ownership middleware, category CRUD, the listing APIs
> (public browse with server-side search/filter/sort/pagination, seller
> create/edit/soft-delete, admin approve/reject/feature, view tracking), user
> profile + admin user management, seller-application submission with atomic
> admin approve/reject, admin promote/suspend/ban, and Cloudinary document/
> image uploads (multer memory → MIME sniffing → private documents folder)
> are implemented, together with the order-first checkout (amounts always
> read from the database) and SSLCommerz payments: session init, signature +
> validation-API verification, idempotent settlement in a transaction
> (payment paid + order confirmed + listing sold), fail/cancel/IPN
> callbacks, admin refund with an append-only ledger, and receipts. Order
> `status` and `paymentStatus` are maintained separately throughout.
> Reviews are one-per-delivered-order (unique index) with the seller's
> cached rating recomputed on every write, and the token-scoped wishlist
> (`users.wishlist` array) generates `price_drop` notifications to saved
> items' owners when a listing's price decreases. Buyer, seller and admin
> dashboards (plus monthly trends, popular categories, revenue ledger,
> seller-application approval statistics and public counters) are computed
> entirely with MongoDB aggregation pipelines (`$match`/`$group`/`$facet`/
> `$lookup`/`$project`/`$sort`) — no statistics are calculated client-side.
> The Grabit Assistant (`POST /ai/chat`) extracts search constraints
> deterministically, retrieves only approved listings from MongoDB, sends
> Gemini safe public fields only (key stays server-side), and returns the
> real listing documents as cards — so the model can never invent a
> product, price or availability. Rate-limited per user/IP with graceful
> degradation when the provider fails. Buyer↔seller messaging runs over
> Socket.IO (same JWT handshake auth as REST) with MongoDB-persisted
> conversations/messages, participant-only rooms and reads, and
> per-message unread tracking. The remaining optional requirements are
> also in: the notifications REST module, best-effort SMTP email
> notifications (listing approval/rejection, seller-application
> decisions, payment success/order confirmation, refunds — credentials
> backend-only in `SMTP_*` env vars, never blocking the main flow),
> PDF invoice generation for paid receipts, and paid seller listing
> promotions (server-priced plans, same SSLCommerz verification gate,
> `featuredUntil` expiry honoured by browse/detail).
> Pending listings are never publicly visible; deletes are
> soft deletes that preserve orders. Remaining feature modules are placeholders.

## Stack (so far)

- Node.js (ES Modules, `"type": "module"`), TypeScript (strict mode, `NodeNext`)
- Express 5
- MongoDB official Node.js driver (`mongodb`)
- `dotenv` + `zod` (validated env), `cors`, `helmet`, `express-rate-limit`,
  local mongo-sanitize middleware, `jose` (Better Auth JWKS verification),
  `multer` + `cloudinary` (uploads); development: `tsx watch`

## Run

```bash
npm install
cp .env.example .env   # then fill in your own values
npm run dev            # tsx watch src/server.ts
npm run build          # tsc (src/ -> dist/)
npm run typecheck      # tsc --noEmit
npm start              # node dist/server.js
curl localhost:5000/health   # { success: true, message: "OK", data: { status: "ok", database: "connected", ... } }
```

See [`.env.example`](.env.example) for the documented variable names
(`docs/02-tech-stack.md` §4.2). Secrets must never be committed.

## Structure

```text
server/
├── src/
│   ├── config/        env loading + MongoDB connection (db.ts, env.ts)
│   ├── modules/       one folder per feature: *.routes / *.controller / *.service / *.validation
│   ├── middlewares/   shared auth, role, approved-seller, and error middleware
│   ├── utils/         shared response-envelope and app-error helpers
│   ├── routes/        single router registry (index.ts)
│   ├── app.ts         Express instance + middleware chain + route mounting
│   └── server.ts      server startup entrypoint
└── tests/
```

Layering rule (docs/03 §4): `route → controller → service → model/driver`
— controllers never touch the database directly, and services never see `req`/`res`.

## Modules

`auth` · `users` · `categories` · `listings` · `seller-applications` · `orders` ·
`payments` · `reviews` · `wishlist` · `admin` · `analytics` · `ai-assistant` ·
`messaging` · `notifications` · `promotions` · `uploads`

The API surface they will implement is specified in `docs/08-api-documentation.md`.
Two notes from the docs: token issuance belongs to Better Auth in the client app
(Express only verifies JWTs, `docs/09`), and admin operations are distributed across
the `users`, `listings`, `orders`, `reviews`, and `analytics` modules (`docs/08` §2).
