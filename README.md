# ⚙️ Grabit Server — REST API & Backend

<p align="center">
  <strong>The engine behind Grabit Marketplace.</strong>
  <br />
  A secure, scalable REST API powering buyers, sellers, administrators, payments, and real-time marketplace experiences.
  <br /><br />
  <img src="https://img.shields.io/badge/Node.js-20.19%2B-339933?logo=node.js&logoColor=white" />
  <img src="https://img.shields.io/badge/Express-5-000000?logo=express&logoColor=white" />
  <img src="https://img.shields.io/badge/TypeScript-Strict-3178C6?logo=typescript&logoColor=white" />
  <img src="https://img.shields.io/badge/MongoDB-Database-47A248?logo=mongodb&logoColor=white" />
  <img src="https://img.shields.io/badge/Socket.IO-Realtime-010101?logo=socketdotio&logoColor=white" />
  <img src="https://img.shields.io/badge/API-REST-orange" />
</p>

---

## 📖 About the Project

**Grabit Server** is the backend API for [Grabit.com](#), a community marketplace where people buy and sell pre-owned goods.

It provides the core infrastructure for the marketplace, including authentication verification, role-based authorization, product listings, order management, payments, messaging, notifications, analytics, and AI-powered shopping assistance.

The backend is built with **Node.js, Express 5, TypeScript, and MongoDB**.

The separate Next.js frontend owns registration and sign-in through Better Auth. This server verifies the JWTs issued by the frontend.

### 🌐 API Information

| Information   | Value            |
| ------------- | ---------------- |
| Project       | Grabit Server    |
| Live API URL  | Not deployed yet |
| Health Check  | `GET /health`    |
| API Base Path | `/api/v1`        |
| Runtime       | Node.js 20.19+   |
| Database      | MongoDB          |

---

## 📑 Table of Contents

- [Features](#-features)
- [Tech Stack](#-tech-stack)
- [Getting Started](#-getting-started)
- [Environment Variables](#-environment-variables)
- [API Architecture](#-api-architecture)
- [API Endpoints](#-api-endpoints)
- [Authentication & Security](#-authentication--security)
- [Payment Architecture](#-payment-architecture)
- [Testing](#-testing)
- [Deployment](#-deployment)
- [Testing Accounts](#-testing-accounts)
- [Known Limitations](#-known-limitations)
- [Project Structure](#-project-structure)
- [Development Architecture](#-development-architecture)

---

## 🚀 Features

Grabit Server provides the functionality required to operate a multi-role marketplace.

### 🧠 AI Shopping Assistant

**Endpoint:** `POST /ai/chat`

An AI-powered assistant that helps users discover relevant products.

Key capabilities:

- Extracts product constraints from natural-language messages.
- Retrieves only approved listings from MongoDB.
- Sends public listing fields to Gemini.
- Returns product cards based on actual database documents.
- Supports guest and authenticated users.

### 🔍 Advanced Product Search

**Endpoint:** `GET /listings`

Server-side listing search, filtering, sorting, and pagination.

Built using MongoDB operators:

- `$and`
- `$or`
- `$in`
- `$regex`
- Text search
- Range filters
- `skip`
- `limit`

Filtering and pagination are handled by MongoDB rather than the frontend.

### 🔐 Authentication & Role-Based Access Control

- Better Auth JWT verification.
- JWKS-based public key verification.
- JWT verification using `jose`.
- Role-based access control.
- Seller approval and suspension checks.
- Banned account protection.
- Database-backed authorization.

User roles, seller status, and ban status are re-read from MongoDB on every request.

### 📊 Analytics

Analytics are calculated using MongoDB aggregation pipelines.

Supported dashboards:

- Public analytics.
- Buyer analytics.
- Seller analytics.
- Admin analytics.

### 💬 Real-Time Messaging

- Buyer-to-seller conversations.
- Socket.IO message delivery.
- JWT authentication during the socket handshake.
- REST-based messaging as a fallback.

Requires a long-running server for full real-time functionality.

### ❤️ Wishlist & Price-Drop Notifications

- Add and remove saved listings.
- Retrieve wishlist items.
- Check saved-listing status.
- Automatically notify users when a saved listing's price decreases.

### 🧾 PDF Invoices

Generate downloadable PDF invoices for paid orders.

```http
GET /payments/invoice/:orderId/pdf
```

### ⭐ Featured Listings

Sellers can promote approved listings through paid promotion plans.

| Plan    | Duration |  Price |
| ------- | -------: | -----: |
| Weekly  |   7 days |   ৳499 |
| Monthly |  30 days | ৳1,499 |

A maximum of 12 listings can be featured simultaneously.

### 📧 Email Notifications

When SMTP is configured, the server can send:

- Order confirmations.
- Payment success notifications.
- Refund notifications.
- Listing approval and rejection notifications.
- Seller application decisions.

Email failures are skipped and do not fail the original request.

---

## 🛠️ Tech Stack

### Core Technologies

| Technology            | Purpose                       |
| --------------------- | ----------------------------- |
| Node.js 20.19+        | JavaScript runtime            |
| Express 5             | REST API framework            |
| TypeScript            | Strictly typed development    |
| MongoDB Native Driver | Database operations           |
| MongoDB Aggregation   | Analytics and data processing |
| Better Auth           | JWT issuer on the frontend    |
| JOSE                  | JWT verification              |
| Socket.IO             | Real-time communication       |

### Supporting Packages

| Package              | Purpose                            |
| -------------------- | ---------------------------------- |
| `express`            | HTTP server                        |
| `cors`               | Cross-origin resource sharing      |
| `helmet`             | HTTP security headers              |
| `express-rate-limit` | Request rate limiting              |
| `mongodb`            | Database connection                |
| `zod`                | Request and environment validation |
| `dotenv`             | Environment configuration          |
| `jose`               | JWT verification                   |
| `socket.io`          | Real-time messaging                |
| `sslcommerz-lts`     | Payment gateway                    |
| `cloudinary`         | Cloud-based file storage           |
| `multer`             | File uploads                       |
| `nodemailer`         | Email delivery                     |
| `tsx`                | TypeScript development             |
| `typescript`         | Type checking and compilation      |
| `socket.io-client`   | Socket.IO testing support          |

---

## ⚙️ Getting Started

Follow these steps to run the Grabit API locally.

### Prerequisites

Make sure you have:

- Node.js 20.19 or newer.
- npm.
- MongoDB Atlas or a local MongoDB replica set.
- The Grabit Next.js client configured with Better Auth.

> **Important:** MongoDB transactions require a replica set. MongoDB Atlas is recommended.

### 1. Clone the Repository

```bash
git clone <repository-url>
cd server
```

### 2. Install Dependencies

```bash
npm install
```

### 3. Configure Environment Variables

Create your `.env` file:

```bash
cp .env.example .env
```

Configure the required environment variables before starting the server.

### 4. Start the Development Server

```bash
npm run dev
```

The API will be available at:

```text
http://localhost:5000
```

### 5. Check API Health

```http
GET http://localhost:5000/health
```

### Available Scripts

| Command             | Description                    |
| ------------------- | ------------------------------ |
| `npm run dev`       | Start development server       |
| `npm run typecheck` | Run TypeScript checks          |
| `npm run build`     | Compile production application |
| `npm start`         | Start production server        |
| `npm test`          | Run automated tests            |

**Authentication dependency:** The frontend application must be running or deployed at `BETTER_AUTH_URL` for authenticated requests to work because the backend retrieves the signing keys from that application.

---

## 🔐 Environment Variables

The complete environment configuration is available in:

`.env.example`

**Never commit your `.env` file to Git.**

| Variable                | Purpose                                         |
| ----------------------- | ----------------------------------------------- |
| `MONGODB_URI`           | Required MongoDB connection string              |
| `MONGODB_DB_NAME`       | Database name (default: `grabit`)               |
| `MONGODB_MAX_POOL_SIZE` | Maximum connections per process (default: `10`) |
| `CLIENT_ORIGIN`         | Allowed frontend origins for CORS and Socket.IO |
| `BETTER_AUTH_URL`       | Frontend Better Auth URL                        |
| `CLOUDINARY_*`          | Image and document uploads                      |
| `SSLCOMMERZ_*`          | SSLCommerz payment configuration                |
| `PAYMENT_*_URL`         | Payment callback URLs                           |
| `GEMINI_API_KEY`        | Gemini API key                                  |
| `GEMINI_MODEL`          | Gemini model selection                          |
| `SMTP_*`                | SMTP configuration                              |
| `SMTP_FROM`             | Sender email address                            |
| `TRUST_PROXY`           | Number of trusted reverse proxies               |

### Important Configuration Notes

- `MONGODB_URI` is mandatory.
- `MONGODB_DB_NAME` must match the frontend database configuration.
- `CLIENT_ORIGIN` accepts comma-separated origins.
- Its first entry is used for payment redirects and email links.
- `BETTER_AUTH_URL` must exactly match the frontend's Better Auth URL.
- Payment callback URLs must be publicly accessible HTTPS addresses of this API.
- `TRUST_PROXY` defaults to `1` on Vercel or in production.

In production, the server logs a `[config]` warning for every missing setting or setting that still points to localhost.

---

## 🏗️ API Architecture

All API responses follow a consistent response structure.

### Standard Response Format

```json
{
  "success": true,
  "message": "Request completed successfully",
  "data": {},
  "meta": {}
}
```

Validation errors additionally include an `errors[]` array.

**Authorization terminology:** Unless explicitly stated otherwise, a seller means an approved seller.

### API Endpoint Overview

| Resource               | Functionality                                                  | Access                           |
| ---------------------- | -------------------------------------------------------------- | -------------------------------- |
| `/categories`          | List and retrieve categories                                   | Public                           |
| `/categories`          | Create, update and delete categories                           | Admin                            |
| `/listings`            | Browse, view details and locations                             | Public                           |
| `/listings`            | Create, edit and promote listings                              | Owning seller                    |
| `/listings`            | Delete listings                                                | Owning seller, Admin             |
| `/listings`            | Admin listing management, approval, rejection and featuring    | Admin                            |
| `/orders`              | Create orders, view own orders, details and delivery           | Order parties                    |
| `/orders`              | Cancel orders                                                  | Buyer; Admin can view and cancel |
| `/orders`              | View seller orders and ship                                    | Owning seller                    |
| `/orders`              | View all orders and issue refunds                              | Admin                            |
| `/payments`            | Initialize payment                                             | Order buyer                      |
| `/payments`            | Payment gateway callbacks                                      | Verified gateway                 |
| `/payments`            | View payment ledger                                            | Admin                            |
| `/payments`            | View receipts and PDF invoices                                 | Order buyer, Admin               |
| `/reviews`             | View testimonials and seller reviews                           | Public                           |
| `/reviews`             | Create, edit, delete and view own reviews                      | Buyer                            |
| `/reviews`             | View all reviews                                               | Admin                            |
| `/wishlist`            | List, add, remove and check wishlist                           | Any non-admin                    |
| `/conversations`       | Manage conversation threads                                    | Participants                     |
| `/messages`            | Send, retrieve and manage messages                             | Participants                     |
| `/notifications`       | List, count and mark notifications as read                     | Own account                      |
| `/promotions`          | Manage own promotions                                          | Seller                           |
| `/promotions`          | View promotion details                                         | Seller, Admin                    |
| `/seller-applications` | Submit and view applications                                   | Applicant                        |
| `/seller-applications` | Review, approve and reject applications                        | Admin                            |
| `/users`               | View and update own profile                                    | Own account                      |
| `/users`               | Manage accounts, bans, roles and seller status                 | Admin                            |
| `/analytics`           | Buyer, seller, admin and public analytics                      | By role                          |
| `/ai`                  | AI chat and health endpoints                                   | Public / Admin                   |
| `/uploads`             | Upload avatars, listing images and documents; delete own files | By role, own files               |

### Additional Route Details

**Listings**

```text
GET    /listings
GET    /listings/:id
GET    /listings/locations
GET    /listings/my
GET    /listings/my/counts
POST   /listings
PUT    /listings/:id
DELETE /listings/:id
```

The API also supports listing promotion and administrative approval, rejection, and featuring operations.

**Orders**

```text
POST   /orders
GET    /orders/my
GET    /orders/:id
POST   /orders/:id/cancel
```

Seller shipping and delivery operations and administrative refund operations are also supported.

**Payments**

```text
POST /payments/init
GET  /payments/success
GET  /payments/fail
GET  /payments/cancel
POST /payments/ipn
GET  /payments/ledger
GET  /payments/receipt/:orderId
GET  /payments/invoice/:orderId/pdf
```

The exact callback methods and paths should be followed from the server's registered routes.

### Rate Limiting

| Resource                 | Limit                          |
| ------------------------ | ------------------------------ |
| General API              | 300 requests / 15 minutes / IP |
| AI Assistant — Guest     | 5 requests / hour              |
| AI Assistant — Signed-in | 20 requests / hour             |
| Payment Initialization   | 10 requests / hour             |
| Uploads                  | 50 uploads / hour              |

---

## 🔒 Authentication & Security

Grabit uses Better Auth in the frontend and JWT verification in the backend.

### Authentication Flow

1. The user signs in through the Next.js application.
2. Better Auth issues the authentication token.
3. The frontend sends the JWT to the Express API.
4. The backend retrieves public signing keys from the frontend's JWKS endpoint.
5. `jose` verifies the JWT.
6. The backend retrieves the user's current role, seller status, and ban status from MongoDB.
7. Authorization middleware determines whether the request is allowed.

### Security Features

- JWT signature verification.
- JWKS-based key validation.
- Role-based access control.
- Seller ownership validation.
- Seller approval verification.
- Suspended seller protection.
- Banned user protection.
- Request validation with Zod.
- HTTP security headers with Helmet.
- CORS restrictions.
- Rate limiting.
- Server-side payment verification.

**Important:** JWT claims alone are not used as the final authority for current user permissions. User authorization data is re-read from MongoDB on every request.

---

## 💳 Payment Architecture

Grabit integrates SSLCommerz for online payments and refunds.

The payment process is designed to prevent client-side price manipulation and duplicate settlement.

### Payment Flow

**Step 1 — Create Order**

```http
POST /orders
```

The server copies the product price from the listing.

The client never supplies the trusted order amount.

**Step 2 — Initialize Payment**

```http
POST /payments/init
```

The server:

- Creates a pending payment.
- Generates a unique transaction ID.
- Returns the payment gateway URL.

**Step 3 — Gateway Verification**

The gateway sends a payment callback.

The server verifies the transaction through the gateway's own validation API.

It confirms:

- Transaction ID.
- Payment amount.
- Currency.

The callback request body alone can never mark a payment as successful.

**Step 4 — Atomic Settlement**

When payment is confirmed, the server performs the following operations in one database transaction:

- Marks the payment as paid.
- Confirms the order.
- Marks the listing as sold.

Settlement runs only once, even if multiple callbacks arrive.

### Payment Reconciliation

If the gateway confirms payment but the item has already been sold to another buyer, the payment is returned with:

```json
{
  "needsReconciliation": true
}
```

The refund must be handled through the SSLCommerz merchant panel.

---

## 🧪 Testing

Grabit includes automated API and security tests.

The tests:

- Start the real application.
- Connect to a temporary database on the configured MongoDB server.
- Generate their own JWTs.
- Stub external services only.

External services stubbed during testing:

- SSLCommerz.
- Gemini.
- SMTP.
- Cloudinary.

### Run Tests

For Windows PowerShell:

```powershell
$env:TEST_MONGODB_URI = 'mongodb://127.0.0.1:27017/?replicaSet=rs0'
npm test
```

### 🔍 API Security Testing

The main security test file is:

`tests/api-security.test.ts`

It checks every registered API route against different account types:

| Account Type     | Test Coverage                  |
| ---------------- | ------------------------------ |
| Anonymous        | Unauthenticated access         |
| Buyer            | Buyer permissions              |
| Pending Seller   | Seller approval restrictions   |
| Approved Seller  | Seller permissions             |
| Suspended Seller | Suspended account restrictions |
| Admin            | Administrative permissions     |
| Banned User      | Banned account restrictions    |

The test suite also covers:

- Payment tampering.
- Concurrent duplicate operations.
- CORS behavior.
- Malformed request input.
- Route registration security.

If a new route is added without being included in the security test coverage, the tests fail.

---

## 🚀 Deployment

### Recommended Hosting

A long-running Node.js hosting platform is recommended.

Examples:

- Render.
- Railway.
- Fly.io.
- VPS.

These hosting options support the server's REST API and Socket.IO functionality when configured appropriately.

### Production Commands

**Build command:**

```bash
npm install && npm run build
```

**Start command:**

```bash
npm start
```

**Health check:**

```text
/health
```

### Production Environment

Set:

```env
NODE_ENV=production
```

Configure all required environment variables before deploying.

### VPS Deployment

For VPS deployments:

- Run `npm start` using PM2 or systemd.
- Allow the server's public IP in MongoDB Atlas Network Access.
- Use `SIGTERM` for graceful shutdown.
- Ensure active requests finish before the database connection closes.

### MongoDB Connection Handling

The application maintains one MongoDB client per process.

The MongoDB driver automatically reconnects after interruptions.

While the database is unavailable, requests requiring database access fail. They can work again after reconnection without restarting the process.

### ☁️ Vercel Deployment

The REST API can also run on Vercel through:

`src/app.ts`

The first request opens the database connection and builds indexes.

However, there are important limitations.

| Area                | Vercel Limitation                                                                                    |
| ------------------- | ---------------------------------------------------------------------------------------------------- |
| Real-Time Messaging | Not configured for the current Socket.IO deployment                                                  |
| WebSocket Transport | Requires websocket-only transport and a shared store such as Redis to reach users on other instances |
| REST Messaging      | Supported                                                                                            |
| Request Body        | Approximately 4.5 MB platform limit                                                                  |
| Image Uploads       | Large uploads may fail despite the API accepting 5 MB per image and 8 images                         |
| Seller Documents    | 4 MB limit, designed to fit under the platform limit                                                 |
| Rate Limiting       | Counters are maintained per function instance                                                        |

### Final Deployment Configuration

After deploying the API:

1. Set the frontend API base URL to `https://<host>/api/v1`.
2. Add the frontend domain to `CLIENT_ORIGIN`.
3. Configure MongoDB Atlas Network Access.
4. Verify the payment callback URLs.
5. Test one sandbox payment.
6. Test at least one upload.

Vercel does not provide a fixed outbound IP by default. The documented Atlas configuration uses:

```text
0.0.0.0/0
```

Prefer fixed egress restrictions where available.

---

## 👥 Testing Accounts

Accounts are created through the frontend sign-up page.

There is no seed script or shared default password in this repository.

| Role   | How to Create                                                         |
| ------ | --------------------------------------------------------------------- |
| Buyer  | Register through the frontend                                         |
| Seller | Register as a seller, then get the application approved by an admin   |
| Admin  | Register, then update `role: "admin"` on the user document in MongoDB |

**Submission test credentials:** Add them here once deployed accounts exist.

---

## ⚠️ Known Limitations

The following limitations are currently documented.

### 1. Featured Listing Concurrency

The maximum of 12 featured listings is checked immediately before payment settlement.

Two payments arriving at exactly the same time could exceed this limit.

### 2. Pending Listing Changes

A seller can edit a pending listing after an administrator opens it but before the administrator approves it.

### 3. Previously Public Seller Documents

Seller documents uploaded before they became private may remain publicly accessible through their existing Cloudinary URLs.

Re-upload the documents or change their delivery type in Cloudinary.

### 4. External Service Test Coverage

Automated tests stub:

- SSLCommerz.
- Gemini.
- SMTP.
- Cloudinary.

Before relying on the deployed API, perform at least one real sandbox payment and one upload.

---

## 📁 Project Structure

```text
src/
│
├── config/
│   ├── env
│   ├── database
│   ├── indexes
│   └── cloudinary
│
├── modules/
│   ├── auth/
│   ├── users/
│   ├── listings/
│   ├── categories/
│   ├── orders/
│   ├── payments/
│   ├── reviews/
│   ├── wishlist/
│   ├── conversations/
│   ├── messages/
│   ├── notifications/
│   ├── promotions/
│   ├── analytics/
│   ├── ai/
│   └── ...
│
├── middlewares/
│   ├── authentication
│   ├── roles
│   ├── ownership
│   ├── rate limits
│   ├── uploads
│   └── errors
│
├── utils/
│   ├── response envelope
│   ├── errors
│   ├── transactions
│   └── validation
│
├── routes/
│   └── router registry
│
├── app.ts
│
└── server.ts
│
└── tests/
    └── api-security.test.ts
```

_The folder names inside feature modules represent their respective route, controller, service, and validation layers._

---

## 🧱 Development Architecture

Grabit follows a layered backend architecture.

```text
Client Application
       │
       ▼
   REST API
       │
       ▼
     Routes
       │
       ▼
   Controllers
       │
       ▼
    Services
       │
       ▼
    Database
       │
       ▼
     MongoDB
```

### Architecture Responsibilities

| Layer       | Responsibility                                               |
| ----------- | ------------------------------------------------------------ |
| Routes      | Register API endpoints                                       |
| Controllers | Handle HTTP requests and responses                           |
| Services    | Implement business logic                                     |
| Database    | Perform MongoDB operations                                   |
| Middlewares | Authentication, authorization, validation and error handling |
| Utilities   | Shared response, error and transaction helpers               |

**Architecture rule:**

`route → controller → service → database`

This separation keeps the backend organized, testable, and maintainable.

---

## 📚 Project Documentation

The complete project specification is available in the `docs/` folder alongside this repository.

Refer to the documentation for detailed implementation requirements and API behavior.

---

<p align="center">
  <strong>⚙️ Grabit Server</strong>
  <br />
  Powering a smarter community marketplace.
  <br /><br />
  Built with Node.js · Express · TypeScript · MongoDB
  <br /><br />
  <em>Give pre-owned goods a new life. 🛍️</em>
</p>
