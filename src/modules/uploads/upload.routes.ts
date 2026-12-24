// Upload endpoint definitions: paths and middleware chain (docs/08 §14).

import { Router } from 'express';
import { requireApprovedSeller } from '../../middlewares/approved-seller.middleware.js';
import { authenticate } from '../../middlewares/auth.middleware.js';
import { authorize } from '../../middlewares/role.middleware.js';
import {
  uploadAvatar as uploadAvatarFile,
  uploadDocument as uploadDocumentFile,
  uploadListingImages as uploadListingImagesFile,
} from '../../middlewares/upload.middleware.js';
import { validateRequest } from '../../middlewares/validate-request.middleware.js';
import {
  deleteUploadHandler,
  uploadAvatarHandler,
  uploadDocumentHandler,
  uploadListingImagesHandler,
} from './upload.controller.js';
import { deleteUploadParamSchema } from './upload.validation.js';

import { userRateLimit } from '../../middlewares/rate-limit.middleware.js';

const router = Router();

// One bucket across all three upload kinds (docs/08 §1).
const uploadLimit = userRateLimit(50, 'Too many uploads. Try again in an hour.');

router.post(
  '/avatar',
  authenticate,
  uploadLimit,
  uploadAvatarFile,
  uploadAvatarHandler,
);

router.post(
  '/listing-images',
  authenticate,
  authorize('seller'),
  requireApprovedSeller,
  uploadLimit,
  uploadListingImagesFile,
  uploadListingImagesHandler,
);

router.post(
  '/document',
  authenticate,
  authorize('user', 'seller'),
  uploadLimit,
  uploadDocumentFile,
  uploadDocumentHandler,
);

router.delete(
  '/:publicId',
  authenticate,
  validateRequest({ params: deleteUploadParamSchema }),
  deleteUploadHandler,
);

export const uploadRouter = router;
