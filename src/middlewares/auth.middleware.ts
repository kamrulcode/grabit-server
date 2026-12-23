// JWT verification middleware for Better Auth-issued Bearer tokens (docs/09 §7.3).
// Express is a pure verifier: it fetches the JWKS from the Better Auth app and
// never holds a signing key. Role/sellerStatus/isBanned are then re-read from
// MongoDB on every request, so bans and promotions take effect immediately —
// the token payload is a fast path, never the authority.

import { ObjectId } from 'mongodb';
import {
  createRemoteJWKSet,
  errors,
  jwtVerify,
  type JWTPayload,
} from 'jose';
import type { NextFunction, Request, Response } from 'express';
import { getDb } from '../config/db.js';
import { env } from '../config/env.js';
import { AppError } from '../utils/app-error.js';
import { catchAsync } from '../utils/catch-async.js';

export type Role = 'admin' | 'user' | 'seller';
export type SellerStatus = 'pending' | 'approved' | 'rejected' | 'suspended';

export interface AuthenticatedUser {
  id: string;
  email?: string;
  name?: string;
  role: Role;
  sellerStatus: SellerStatus | null;
  isBanned: boolean;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthenticatedUser;
    }
  }
}

const JWT_AUDIENCE = 'grabit-api';

let jwks: ReturnType<typeof createRemoteJWKSet> | undefined;

function getJwks() {
  if (!env.BETTER_AUTH_URL) {
    throw new AppError('Authentication is not configured', 503);
  }
  jwks ??= createRemoteJWKSet(
    new URL(`${env.BETTER_AUTH_URL.replace(/\/$/, '')}/api/auth/jwks`),
  );
  return jwks;
}

interface UserDocument {
  _id: ObjectId;
  email?: string;
  name?: string;
  role?: string;
  sellerStatus?: string;
  isBanned?: boolean;
}

const USER_PROJECTION = {
  _id: 1,
  email: 1,
  name: 1,
  role: 1,
  sellerStatus: 1,
  isBanned: 1,
} as const;

async function loadUser(userId: string): Promise<UserDocument | null> {
  if (!ObjectId.isValid(userId)) {
    return null;
  }
  const oid = new ObjectId(userId);
  const db = getDb();
  // Docs/07 names the collection `users`; Better Auth's default adapter
  // collection is `user`. Accept either so both setups verify.
  const fromUsers = await db
    .collection<UserDocument>('users')
    .findOne({ _id: oid }, { projection: USER_PROJECTION });
  if (fromUsers) return fromUsers;
  return db
    .collection<UserDocument>('user')
    .findOne({ _id: oid }, { projection: USER_PROJECTION });
}

async function verifyBearerToken(req: Request): Promise<AuthenticatedUser> {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    throw new AppError('Unauthorized', 401);
  }
  return verifyAccessToken(header.slice(7));
}

// The keys could not be fetched, which says nothing about the token: a network
// failure, a timeout, or an error answer from the app that publishes them.
function isKeyFetchFailure(error: unknown): boolean {
  return (
    !(error instanceof errors.JOSEError) ||
    error instanceof errors.JWKSTimeout ||
    error.code === 'ERR_JOSE_GENERIC'
  );
}

// Shared by the REST bearer check and Socket.IO handshake auth, which
// carries the same Better Auth JWT (in handshake auth or the header).
export async function verifyAccessToken(
  token: string,
): Promise<AuthenticatedUser> {
  let payload: JWTPayload;
  try {
    ({ payload } = await jwtVerify(token, getJwks(), {
      issuer: env.BETTER_AUTH_URL?.replace(/\/$/, ''),
      audience: JWT_AUDIENCE,
    }));
  } catch (error) {
    if (error instanceof AppError) throw error;
    // A 401 here would sign the user out over an outage.
    if (isKeyFetchFailure(error)) {
      console.error(`Could not fetch the JWKS (${(error as Error).name})`);
      throw new AppError('Service unavailable', 503);
    }
    throw new AppError('Unauthorized', 401);
  }

  const userId =
    typeof payload.id === 'string'
      ? payload.id
      : typeof payload.sub === 'string'
        ? payload.sub
        : undefined;
  if (!userId) {
    throw new AppError('Unauthorized', 401);
  }

  const user = await loadUser(userId);
  if (!user) {
    throw new AppError('Unauthorized', 401);
  }
  if (user.isBanned) {
    throw new AppError('Account suspended', 403);
  }

  const role: Role =
    user.role === 'admin' || user.role === 'seller' ? user.role : 'user';
  const sellerStatus: SellerStatus | null =
    role === 'seller' &&
    (user.sellerStatus === 'pending' ||
      user.sellerStatus === 'approved' ||
      user.sellerStatus === 'rejected' ||
      user.sellerStatus === 'suspended')
      ? user.sellerStatus
      : null;

  const authenticated: AuthenticatedUser = {
    id: user._id.toHexString(),
    role,
    sellerStatus,
    isBanned: false,
  };
  if (user.email !== undefined) authenticated.email = user.email;
  if (user.name !== undefined) authenticated.name = user.name;
  return authenticated;
}

export const authenticate = catchAsync(async (req, _res, next) => {
  req.user = await verifyBearerToken(req);
  next();
});

// For public routes that behave differently for the owner/admin (e.g. listing
// detail): attach the user when a valid token is presented, otherwise continue
// anonymously instead of rejecting the public request.
export const optionalAuthenticate = catchAsync(async (req, _res, next) => {
  if (!req.headers.authorization) {
    next();
    return;
  }
  try {
    req.user = await verifyBearerToken(req);
  } catch (error) {
    if (!(error instanceof AppError)) {
      throw error;
    }
    // Invalid/expired/banned token on a public route: fall through anonymous.
  }
  next();
});
