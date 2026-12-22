// Category endpoint definitions: paths and middleware chain (docs/08 §5).

import { Router } from 'express';
import { authenticate } from '../../middlewares/auth.middleware.js';
import { authorize } from '../../middlewares/role.middleware.js';
import { validateRequest } from '../../middlewares/validate-request.middleware.js';
import {
  createCategoryHandler,
  deleteCategoryHandler,
  getCategoryHandler,
  listAdminCategoriesHandler,
  listCategoryHandler,
  updateCategoryHandler,
} from './category.controller.js';
import {
  adminCategoriesQuerySchema,
  categoryIdParamSchema,
  createCategoryBodySchema,
  listCategoriesQuerySchema,
  updateCategoryBodySchema,
} from './category.validation.js';

const router = Router();

router.get(
  '/',
  validateRequest({ query: listCategoriesQuerySchema }),
  listCategoryHandler,
);

// Must precede /:idOrSlug so "admin" is not captured as a slug.
router.get(
  '/admin/all',
  authenticate,
  authorize('admin'),
  validateRequest({ query: adminCategoriesQuerySchema }),
  listAdminCategoriesHandler,
);

router.get('/:idOrSlug', getCategoryHandler);

router.post(
  '/',
  authenticate,
  authorize('admin'),
  validateRequest({ body: createCategoryBodySchema }),
  createCategoryHandler,
);

router.patch(
  '/:id',
  authenticate,
  authorize('admin'),
  validateRequest({ params: categoryIdParamSchema, body: updateCategoryBodySchema }),
  updateCategoryHandler,
);

router.delete(
  '/:id',
  authenticate,
  authorize('admin'),
  validateRequest({ params: categoryIdParamSchema }),
  deleteCategoryHandler,
);

export const categoryRouter = router;
