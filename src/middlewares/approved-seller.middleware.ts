// Pending-seller gate (docs/09 §8.3): seller-only APIs require
// role=seller and sellerStatus=approved. Pending sellers keep buyer access
// but every seller-only endpoint returns 403 here.

import type { NextFunction, Request, Response } from 'express';
import { AppError } from '../utils/app-error.js';

export function requireApprovedSeller(
  req: Request,
  _res: Response,
  next: NextFunction,
): void {
  if (!req.user) {
    next(new AppError('Unauthorized', 401));
    return;
  }
  if (req.user.role !== 'seller') {
    next(new AppError('Forbidden', 403));
    return;
  }
  if (req.user.sellerStatus !== 'approved') {
    next(
      new AppError(
        req.user.sellerStatus === 'pending'
          ? 'Your seller account is pending approval'
          : 'Seller account is not approved',
        403,
      ),
    );
    return;
  }
  next();
}

// For routes shared by approved sellers (as owners) and admins (e.g. listing
// removal): admins pass directly, sellers must still clear the gate above.
export function requireApprovedSellerOrAdmin(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (req.user?.role === 'admin') {
    next();
    return;
  }
  requireApprovedSeller(req, res, next);
}
