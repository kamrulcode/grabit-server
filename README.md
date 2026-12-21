# Grabit Server

Express REST API for **Grabit.com** — a community buy & sell marketplace for pre-owned goods.
The full specification lives in [`../docs/`](../docs/README.md); this folder is the backend only.

> **Status: initialization phase.** This commit contains only the Node.js project setup,
> installed dependencies, and the modular folder/file structure with empty placeholder files.
> No application code, endpoints, database connection, authentication, payment, or AI
> integration is implemented yet.

## Stack (so far)

- Node.js (ES Modules, `"type": "module"`)
- Express 5
- MongoDB official Node.js driver (`mongodb`)
- `dotenv`, `cors`; development: `nodemon`

## Run

```bash
npm install
cp .env.example .env   # then fill in your own values
npm run dev            # nodemon src/server.js
npm start              # node src/server.js
```

See [`.env.example`](.env.example) for the documented variable names
(`docs/02-tech-stack.md` §4.2). Secrets must never be committed.

## Structure

```text
server/
├── src/
│   ├── config/        env loading + MongoDB connection (db.js, env.js)
│   ├── modules/       one folder per feature: *.routes / *.controller / *.service / *.validation
│   ├── middlewares/   shared auth, role, approved-seller, and error middleware
│   ├── utils/         shared response-envelope and app-error helpers
│   ├── routes/        single router registry (index.js)
│   ├── app.js         Express instance + middleware chain + route mounting
│   └── server.js      server startup entrypoint
└── tests/
```

Layering rule (docs/03 §4): `route → controller → service → model/driver`
— controllers never touch the database directly, and services never see `req`/`res`.

## Modules

`auth` · `users` · `categories` · `listings` · `seller-applications` · `orders` ·
`payments` · `reviews` · `wishlist` · `admin` · `analytics` · `ai-assistant` ·
`notifications` · `uploads`

The API surface they will implement is specified in `docs/08-api-documentation.md`.
Two notes from the docs: token issuance belongs to Better Auth in the client app
(Express only verifies JWTs, `docs/09`), and admin operations are distributed across
the `users`, `listings`, `orders`, `reviews`, and `analytics` modules (`docs/08` §2).
