// Express application instance: middleware chain and router mounting.
// Startup (database connection, listen, shutdown) lives in server.ts.
//
// Middleware order is fixed (docs/03 §3):
// cors → helmet → express.json → mongoSanitize → rateLimit
//      → router → notFound → globalErrorHandler (registered last)

import cors from 'cors';
import express, { type Express } from 'express';
import { rateLimit } from 'express-rate-limit';
import helmet from 'helmet';
import { env } from './config/env.js';
import {
  globalErrorHandler,
  notFoundHandler,
} from './middlewares/error.middleware.js';
import { mongoSanitize } from './middlewares/mongo-sanitize.middleware.js';
import { apiRouter, healthHandler } from './routes/index.js';
import { AppError } from './utils/app-error.js';

const app: Express = express();

app.disable('x-powered-by');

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
});

// Gateway callbacks originate from the gateway's domain (browser form POST
// or server-to-server IPN), never from CLIENT_ORIGIN — exempting them from
// CORS is what keeps a completed payment from dying on a 403 (docs/11 §9).
const GATEWAY_CALLBACK =
  /^\/api\/v1\/payments\/(success|fail|cancel|ipn)\/?$/;
app.use((req, res, next) => {
  if (req.method === 'POST' && GATEWAY_CALLBACK.test(req.path)) {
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

app.use(
  rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 300,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (_req, res) => {
      res.status(429).json({
        success: false,
        message: 'Too many requests, please try again later.',
      });
    },
  }),
);

app.get('/health', healthHandler);
app.use('/api/v1', apiRouter);

app.use(notFoundHandler);
app.use(globalErrorHandler);

export default app;
