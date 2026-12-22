// Resource-ownership gate (docs/09 §9): resolve the target document, then
// compare its owner field(s) to the authenticated user. A missing resource
// is 404; an existing resource owned by someone else is 403 — the canonical
// cross-user access check. Services re-check ownership as defense in depth;
// this middleware fails fast at the route boundary.

import { ObjectId, type Document } from 'mongodb';
import type { NextFunction, Request, Response } from 'express';
import { getDb } from '../config/db.js';
import { AppError } from '../utils/app-error.js';
import { catchAsync } from '../utils/catch-async.js';

declare global {
  namespace Express {
    interface Request {
      resource?: Document;
    }
  }
}

export interface OwnershipOptions {
  collection: string;
  /** Route param holding the resource id. Defaults to `id`. */
  param?: string;
  /** Owner fields on the document; any match counts as ownership. */
  ownerFields: string[];
  /** Let admins bypass the owner comparison. Defaults to false. */
  allowAdmin?: boolean;
  /** Used in the 404 message. Defaults to "Resource". */
  resourceName?: string;
  /** Test seam: replace the MongoDB lookup. */
  loadResource?: (id: string) => Promise<Document | null>;
}

export function requireOwnership(options: OwnershipOptions) {
  const {
    collection,
    param = 'id',
    ownerFields,
    allowAdmin = false,
    resourceName = 'Resource',
  } = options;

  return catchAsync(async (req, _res, next) => {
    const user = req.user;
    if (!user) {
      next(new AppError('Unauthorized', 401));
      return;
    }

    const rawId = req.params[param];
    if (typeof rawId !== 'string' || !ObjectId.isValid(rawId)) {
      next(new AppError(`${resourceName} not found`, 404));
      return;
    }

    const resource = options.loadResource
      ? await options.loadResource(rawId)
      : await getDb()
          .collection(collection)
          .findOne({ _id: new ObjectId(rawId) });

    if (!resource) {
      next(new AppError(`${resourceName} not found`, 404));
      return;
    }

    req.resource = resource;

    if (allowAdmin && user.role === 'admin') {
      next();
      return;
    }

    const isOwner = ownerFields.some((field) => {
      const value = resource[field];
      if (value instanceof ObjectId) return value.toHexString() === user.id;
      return typeof value === 'string' && value === user.id;
    });

    if (!isOwner) {
      next(new AppError('Forbidden', 403));
      return;
    }

    next();
  });
}

/** Seller-only listing mutations: the listing's seller must be the caller. */
export const requireListingOwner = requireOwnership({
  collection: 'listings',
  ownerFields: ['sellerId'],
  resourceName: 'Listing',
});

/** Listing removal: the owning seller, or any admin. */
export const requireListingOwnerOrAdmin = requireOwnership({
  collection: 'listings',
  ownerFields: ['sellerId'],
  allowAdmin: true,
  resourceName: 'Listing',
});
