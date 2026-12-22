// Category HTTP handlers: request/response only, delegating to the service.

import { catchAsync } from '../../utils/catch-async.js';
import { sendResponse } from '../../utils/api-response.js';
import {
  createCategory,
  deleteCategory,
  getCategory,
  listAllCategoriesForAdmin,
  listCategories,
  updateCategory,
} from './category.service.js';
import type {
  AdminCategoriesQuery,
  CreateCategoryInput,
  ListCategoriesQuery,
  UpdateCategoryInput,
} from './category.validation.js';

export const listCategoryHandler = catchAsync(async (req, res) => {
  const query = req.query as unknown as ListCategoriesQuery;
  const data = await listCategories(query.isActive, query.limit);
  sendResponse(res, 200, 'Categories retrieved', data);
});

export const getCategoryHandler = catchAsync(async (req, res) => {
  const data = await getCategory(req.params.idOrSlug as string);
  sendResponse(res, 200, 'Category retrieved', data);
});

export const listAdminCategoriesHandler = catchAsync(async (req, res) => {
  const query = req.query as unknown as AdminCategoriesQuery;
  const data = await listAllCategoriesForAdmin(query.limit);
  sendResponse(res, 200, 'Categories retrieved', data);
});

export const createCategoryHandler = catchAsync(async (req, res) => {
  const data = await createCategory(req.body as CreateCategoryInput);
  sendResponse(res, 201, 'Category created successfully', data);
});

export const updateCategoryHandler = catchAsync(async (req, res) => {
  const data = await updateCategory(
    req.params.id as string,
    req.body as UpdateCategoryInput,
  );
  sendResponse(res, 200, 'Category updated successfully', data);
});

export const deleteCategoryHandler = catchAsync(async (req, res) => {
  await deleteCategory(req.params.id as string);
  res.status(204).send();
});
