// Role-based authorization middleware: authorize(...roles) (docs/09 §8.2).
// Admins are NOT implicitly included — a route lists exactly the roles allowed.

import type { NextFunction, Request, Response } from 'express';
import { AppError } from '../utils/app-error.js';
import type { Role } from './auth.middleware.js';

export function authorize(
  ...roles: Role[]
): (req: Request, _res: Response, next: NextFunction) => void {
  return (req, _res, next) => {
    if (!req.user) {
      next(new AppError('Unauthorized', 401));
      return;
    }
    if (!roles.includes(req.user.role)) {
      next(new AppError('Forbidden', 403));
      return;
    }
    next();
  };
}
