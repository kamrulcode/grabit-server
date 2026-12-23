// Express application instance: middleware chain and router mounting.
// Startup (database connection, listen, shutdown) lives in server.ts.
//
// Middleware order is fixed (docs/03 §3):
// cors → helmet → express.json → mongoSanitize → rateLimit
//      → router → notFound → globalErrorHandler (registered last)

import cors from 'cors';
import express, { type Express, type Request } from 'express';
import { rateLimit } from 'express-rate-limit';
import helmet from 'helmet';
import { env } from './config/env.js';
import {
  globalErrorHandler,
  notFoundHandler,
} from './middlewares/error.middleware.js';
import { ensureDatabase } from './middlewares/database.middleware.js';
import { mongoSanitize } from './middlewares/mongo-sanitize.middleware.js';
import { apiRouter, healthHandler } from './routes/index.js';
import { AppError } from './utils/app-error.js';

const app: Express = express();

app.disable('x-powered-by');
// Behind a host's proxy every client would otherwise share the proxy's IP,
// and with it one rate-limit bucket. A hop count, never `true`: only the
// address added by the trusted proxy is believed. Vercel is detected on its
// own so that a NODE_ENV copied from a local .env cannot switch this off.
app.set(
  'trust proxy',
  env.TRUST_PROXY ??
    (env.VERCEL || env.NODE_ENV === 'production' ? 1 : 0),
);

const corsMiddleware = cors({
  origin(origin, callback) {
    if (!origin || env.CLIENT_ORIGIN.includes(origin)) {
      callback(null, true);
      return;
    }
    callback(new AppError('CORS: Origin is not allowed', 403));
  },
  credentials: true,
  methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  exposedHeaders: ['Content-Disposition'],
});

// Gateway callbacks originate from the gateway's domain (browser form POST
// or server-to-server IPN), never from CLIENT_ORIGIN — exempting them from
// CORS is what keeps a completed payment from dying on a 403 (docs/11 §9).
const GATEWAY_CALLBACK =
  /^\/api\/v1\/payments\/(success|fail|cancel|ipn)\/?$/;
const isGatewayCallback = (req: Request): boolean =>
  req.method === 'POST' && GATEWAY_CALLBACK.test(req.path);

app.use((req, res, next) => {
  if (isGatewayCallback(req)) {
    next();
    return;
  }
  corsMiddleware(req, res, next);
});

app.use(helmet());

app.use(express.json({ limit: '1mb' }));
// SSLCommerz callbacks POST application/x-www-form-urlencoded; without this
// parser req.body is empty there and verification always fails (docs/11 §9).
app.use(express.urlencoded({ extended: false, limit: '1mb' }));

app.use(mongoSanitize);

// The gateway sends every callback from a few addresses, so callbacks get
// their own, larger bucket and cannot be starved by ordinary traffic.
const windowLimit = (limit: number, skip: (req: Request) => boolean) =>
  rateLimit({
    windowMs: 15 * 60 * 1000,
    limit,
    skip,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (_req, res) => {
      res.status(429).json({
        success: false,
        message: 'Too many requests, please try again later.',
      });
    },
  });
app.use(windowLimit(300, isGatewayCallback));
app.use(windowLimit(1000, (req) => !isGatewayCallback(req)));

app.get('/health', ensureDatabase, healthHandler);
app.use('/api/v1', ensureDatabase, apiRouter);

app.use(notFoundHandler);
app.use(globalErrorHandler);

export default app;
