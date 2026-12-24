// Environment loading and validation (docs/02 §4.2–4.3, docs/15 Phase 0).
// Parses process.env through a Zod schema and exits on boot if a required
// variable is missing or invalid, instead of failing later at runtime.

import { z } from 'zod';
import 'dotenv/config';

const commaSeparatedOrigins = z
  .string()
  .default('http://localhost:3000')
  .transform((value) =>
    value
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean)
      // The browser's Origin header never has a path or trailing slash.
      .map((origin) =>
        URL.canParse(origin) ? new URL(origin).origin : origin,
      ),
  )
  .refine(
    (origins) =>
      origins.length > 0 &&
      origins.every((origin) => {
        try {
          new URL(origin);
          return true;
        } catch {
          return false;
        }
      }),
    { message: 'CLIENT_ORIGIN must be a comma-separated list of valid origins (no trailing slash)' },
  );

// Only the variables the foundation needs are required today. Keys owned by
// later phases (Better Auth, Cloudinary, Gemini, payments) are declared and
// format-checked when present, and become required in their own phase.
const envSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(5000),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  MONGODB_URI: z
    .string()
    .min(1, 'MONGODB_URI is required')
    .refine(
      (value) => value.startsWith('mongodb://') || value.startsWith('mongodb+srv://'),
      { message: 'MONGODB_URI must start with mongodb:// or mongodb+srv://' },
    ),
  CLIENT_ORIGIN: commaSeparatedOrigins,
  // Database holding the data, whatever the URI names (default "grabit"), and
  // the most connections one process may open (default 10).
  MONGODB_DB_NAME: z.string().min(1).optional(),
  MONGODB_MAX_POOL_SIZE: z.coerce.number().int().min(1).max(500).optional(),
  // Number of reverse proxies in front of the server (default 1 on Vercel or
  // in production, 0 otherwise).
  TRUST_PROXY: z.coerce.number().int().min(0).max(10).optional(),
  // Set by Vercel itself; not something to configure.
  VERCEL: z.string().optional(),

  // Better Auth (client app issues tokens; Express verifies them — docs/09)
  BETTER_AUTH_SECRET: z.string().min(1).optional(),
  BETTER_AUTH_URL: z.url().optional(),

  // Cloudinary (uploads phase)
  CLOUDINARY_CLOUD_NAME: z.string().min(1).optional(),
  CLOUDINARY_API_KEY: z.string().min(1).optional(),
  CLOUDINARY_API_SECRET: z.string().min(1).optional(),

  // AI assistant (backend only — docs/12). The key must never reach the
  // browser; all Gemini calls go through this server.
  GEMINI_API_KEY: z.string().min(1).optional(),
  GEMINI_MODEL: z.string().min(1).optional(),

  // Email notifications (backend only — SMTP credentials never ship to the
  // browser). All unset = email disabled; in-app notifications still work.
  SMTP_HOST: z.string().min(1).optional(),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).optional(),
  SMTP_USER: z.string().min(1).optional(),
  SMTP_PASS: z.string().min(1).optional(),
  SMTP_FROM: z.string().min(1).optional(),
  EMAIL_FROM: z.string().min(1).optional(),

  // Payments: SSLCommerz (docs/02 AD-09)
  SSLCOMMERZ_STORE_ID: z.string().min(1).optional(),
  SSLCOMMERZ_STORE_PASSWORD: z.string().min(1).optional(),
  SSLCOMMERZ_IS_LIVE: z
    .enum(['true', 'false'])
    .transform((value) => value === 'true')
    .optional(),
  PAYMENT_SUCCESS_URL: z.url().optional(),
  PAYMENT_FAIL_URL: z.url().optional(),
  PAYMENT_CANCEL_URL: z.url().optional(),
  PAYMENT_IPN_URL: z.url().optional(),

  // Payments: Stripe alternative (only if Stripe is chosen instead)
  STRIPE_SECRET_KEY: z.string().min(1).optional(),
  STRIPE_WEBHOOK_SECRET: z.string().min(1).optional(),
});

// A variable saved with an empty value (easy to do in a host's dashboard)
// means "not set", not an invalid value that stops the whole API.
const parsedEnv = envSchema.safeParse(
  Object.fromEntries(
    Object.entries(process.env).filter(([, value]) => value !== ''),
  ),
);

if (!parsedEnv.success) {
  const issues = parsedEnv.error.issues
    .map((issue) => `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`)
    .join('\n');
  console.error(`Invalid environment variables:\n${issues}`);
  process.exit(1);
}

export const env = parsedEnv.data;

// Missing settings that would quietly break a feature in production. Warned
// rather than fatal so one unconfigured integration cannot take the API down.
if (env.NODE_ENV === 'production' || env.VERCEL) {
  const isLocal = (url: string | undefined) =>
    !url || /\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(url);
  const warnings: string[] = [];
  if (env.NODE_ENV !== 'production') {
    warnings.push('NODE_ENV is not "production" on this deployment');
  }
  if (isLocal(env.BETTER_AUTH_URL)) {
    warnings.push('BETTER_AUTH_URL is unset or local: sign-in checks will fail');
  }
  if (env.CLIENT_ORIGIN.some(isLocal)) {
    warnings.push('CLIENT_ORIGIN is unset or local: CORS will reject the site');
  }
  if (env.SSLCOMMERZ_STORE_ID) {
    for (const key of [
      'PAYMENT_SUCCESS_URL',
      'PAYMENT_FAIL_URL',
      'PAYMENT_CANCEL_URL',
      'PAYMENT_IPN_URL',
    ] as const) {
      if (isLocal(env[key])) {
        warnings.push(`${key} is unset or local: the gateway cannot reach it`);
      }
    }
  } else {
    warnings.push('SSLCOMMERZ_STORE_ID is unset: payments are disabled');
  }
  if (!env.CLOUDINARY_CLOUD_NAME) warnings.push('Cloudinary is unset: uploads are disabled');
  if (!env.GEMINI_API_KEY) warnings.push('GEMINI_API_KEY is unset: the assistant is disabled');
  if (!env.SMTP_HOST) warnings.push('SMTP_HOST is unset: email notifications are disabled');
  for (const warning of warnings) console.warn(`[config] ${warning}`);
}
export type Env = z.infer<typeof envSchema>;
