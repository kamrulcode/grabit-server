// Category taxonomy CRUD; deletion blocked while listings are attached. See docs/08 §5.

import { z } from 'zod';
import {
  booleanQuerySchema,
  cloudinaryImageUrlSchema,
  limitQuerySchema,
  objectIdSchema,
} from '../../utils/validation.js';

export const listCategoriesQuerySchema = z.object({
  isActive: booleanQuerySchema,
  withCounts: booleanQuerySchema,
  limit: limitQuerySchema(100),
});

export const adminCategoriesQuerySchema = z.object({
  limit: limitQuerySchema(100),
});

const categoryFields = {
  name: z.string().trim().min(2, 'Name must be at least 2 characters').max(50),
  description: z.string().trim().max(300).optional(),
  image: cloudinaryImageUrlSchema.optional(),
  isActive: z.boolean().optional(),
};

export const createCategoryBodySchema = z.object(categoryFields);

export const updateCategoryBodySchema = z
  .object({
    name: categoryFields.name.optional(),
    description: categoryFields.description,
    image: categoryFields.image,
    isActive: categoryFields.isActive,
  })
  .refine((value) => Object.values(value).some((field) => field !== undefined), {
    message: 'At least one field must be provided',
  });

export const categoryIdParamSchema = z.object({
  id: objectIdSchema,
});

export type ListCategoriesQuery = z.infer<typeof listCategoriesQuerySchema>;
export type AdminCategoriesQuery = z.infer<typeof adminCategoriesQuerySchema>;
export type CreateCategoryInput = z.infer<typeof createCategoryBodySchema>;
export type UpdateCategoryInput = z.infer<typeof updateCategoryBodySchema>;
