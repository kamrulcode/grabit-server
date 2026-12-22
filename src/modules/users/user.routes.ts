// User endpoint definitions: paths and middleware chain (docs/08 §3).
// /me routes are registered before /:id so "me" is never captured as an id.

import { Router } from 'express';
import { authenticate } from '../../middlewares/auth.middleware.js';
import { authorize } from '../../middlewares/role.middleware.js';
import { validateRequest } from '../../middlewares/validate-request.middleware.js';
import {
  banUserHandler,
  getMyProfileHandler,
  getUserHandler,
  listUsersHandler,
  promoteToSellerHandler,
  suspendUserHandler,
  unbanUserHandler,
  updateMyProfileHandler,
} from './user.controller.js';
import {
  listUsersQuerySchema,
  promoteToSellerBodySchema,
  updateMyProfileBodySchema,
  userIdParamSchema,
} from './user.validation.js';

const router = Router();

router.get('/me', authenticate, getMyProfileHandler);

router.patch(
  '/me',
  authenticate,
  validateRequest({ body: updateMyProfileBodySchema }),
  updateMyProfileHandler,
);

router.get(
  '/',
  authenticate,
  authorize('admin'),
  validateRequest({ query: listUsersQuerySchema }),
  listUsersHandler,
);

router.get(
  '/:id',
  authenticate,
  authorize('admin'),
  validateRequest({ params: userIdParamSchema }),
  getUserHandler,
);

router.patch(
  '/:id/ban',
  authenticate,
  authorize('admin'),
  validateRequest({ params: userIdParamSchema }),
  banUserHandler,
);

router.patch(
  '/:id/unban',
  authenticate,
  authorize('admin'),
  validateRequest({ params: userIdParamSchema }),
  unbanUserHandler,
);

router.patch(
  '/:id/promote-to-seller',
  authenticate,
  authorize('admin'),
  validateRequest({
    params: userIdParamSchema,
    body: promoteToSellerBodySchema,
  }),
  promoteToSellerHandler,
);

router.patch(
  '/:id/suspend',
  authenticate,
  authorize('admin'),
  validateRequest({ params: userIdParamSchema }),
  suspendUserHandler,
);

export const userRouter = router;
