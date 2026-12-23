// Category business logic (docs/07 §3.2, docs/08 §5).
// Deletion is blocked while any listing references the category — including
// soft-deleted listings — so historical order records are never orphaned.

import { ObjectId, type Collection, type Document } from 'mongodb';
import { getDb } from '../../config/db.js';
import type { PaginationMeta } from '../../utils/api-response.js';
import { AppError } from '../../utils/app-error.js';
import { runInTransaction } from '../../utils/transaction.js';
import { escapeRegExp } from '../../utils/validation.js';
import type {
  AdminCategoriesQuery,
  CreateCategoryInput,
  ListCategoriesQuery,
  UpdateCategoryInput,
} from './category.validation.js';

export interface CategoryDocument {
  _id: ObjectId;
  name: string;
  slug: string;
  slugAliases?: string[];
  description?: string;
  image?: string;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface CategoryResponse {
  _id: ObjectId;
  name: string;
  slug: string;
  description?: string;
  image?: string;
  isActive: boolean;
  listingCount: number;
  createdAt: Date;
  updatedAt: Date;
}

function categories(): Collection<CategoryDocument> {
  return getDb().collection<CategoryDocument>('categories');
}

export async function ensureCategoryIndexes(): Promise<void> {
  const col = categories();
  await col.createIndex({ name: 1 }, { unique: true });
  await col.createIndex({ slug: 1 }, { unique: true });
  await col.createIndex({ isActive: 1 });
}

function slugify(name: string): string {
  return (
    name
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'category'
  );
}

async function generateUniqueSlug(
  baseName: string,
  excludeId?: ObjectId,
): Promise<string> {
  const base = slugify(baseName);
  const col = categories();
  let candidate = base;
  let suffix = 2;
  for (;;) {
    const filter: Document = {
      $or: [{ slug: candidate }, { slugAliases: candidate }],
    };
    if (excludeId) {
      filter._id = { $ne: excludeId };
    }
    const clash = await col.findOne(filter, { projection: { _id: 1 } });
    if (!clash) return candidate;
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
}

async function assertNameAvailable(
  name: string,
  excludeId?: ObjectId,
): Promise<void> {
  const filter: Document = {
    name: { $regex: `^${escapeRegExp(name)}$`, $options: 'i' },
  };
  if (excludeId) {
    filter._id = { $ne: excludeId };
  }
  const existing = await categories().findOne(filter, {
    projection: { _id: 1 },
  });
  if (existing) {
    throw new AppError('Category name already exists', 409, [
      { field: 'name', message: 'A category with this name already exists' },
    ]);
  }
}

function toResponse(
  category: CategoryDocument,
  listingCount: number,
): CategoryResponse {
  const response: CategoryResponse = {
    _id: category._id,
    name: category.name,
    slug: category.slug,
    isActive: category.isActive,
    listingCount,
    createdAt: category.createdAt,
    updatedAt: category.updatedAt,
  };
  if (category.description !== undefined) response.description = category.description;
  if (category.image !== undefined) response.image = category.image;
  return response;
}

async function countApprovedListings(categoryId: ObjectId): Promise<number> {
  return getDb()
    .collection('listings')
    .countDocuments({ categoryId, status: 'approved', isDeleted: false });
}

async function listWithCounts(
  { search, page, limit }: AdminCategoriesQuery,
  isActive?: boolean,
): Promise<{ data: CategoryResponse[]; meta: PaginationMeta }> {
  const match: Document = {};
  if (isActive !== undefined) match.isActive = isActive;
  if (search) match.name = { $regex: escapeRegExp(search), $options: 'i' };

  const pipeline: Document[] = [
    { $match: match },
    { $sort: { name: 1, _id: 1 } },
    { $skip: (page - 1) * limit },
    { $limit: limit },
    {
      $lookup: {
        from: 'listings',
        localField: '_id',
        foreignField: 'categoryId',
        pipeline: [
          { $match: { status: 'approved', isDeleted: false } },
          { $count: 'count' },
        ],
        as: 'counts',
      },
    },
    {
      $addFields: {
        listingCount: { $ifNull: [{ $arrayElemAt: ['$counts.count', 0] }, 0] },
      },
    },
    { $unset: ['counts', 'slugAliases', 'listingWrites'] },
  ];

  const [data, total] = await Promise.all([
    categories().aggregate<CategoryResponse>(pipeline).toArray(),
    categories().countDocuments(match),
  ]);
  return {
    data,
    meta: { page, limit, total, totalPages: Math.ceil(total / limit) },
  };
}

// The public list shows active categories unless asked otherwise (docs/08 §5.1).
export function listCategories(query: ListCategoriesQuery) {
  return listWithCounts(query, query.isActive ?? true);
}

export function listAllCategoriesForAdmin(query: AdminCategoriesQuery) {
  return listWithCounts(query);
}

export async function getCategory(idOrSlug: string): Promise<CategoryResponse> {
  const filter: Document = ObjectId.isValid(idOrSlug)
    ? { _id: new ObjectId(idOrSlug) }
    : { $or: [{ slug: idOrSlug }, { slugAliases: idOrSlug }] };

  const category = await categories().findOne({
    ...filter,
    isActive: true,
  });
  if (!category) {
    throw new AppError('Category not found', 404);
  }
  return toResponse(category, await countApprovedListings(category._id));
}

export async function createCategory(
  input: CreateCategoryInput,
): Promise<CategoryResponse> {
  await assertNameAvailable(input.name);
  const slug = await generateUniqueSlug(input.name);
  const now = new Date();

  const document: CategoryDocument = {
    _id: new ObjectId(),
    name: input.name,
    slug,
    slugAliases: [],
    isActive: input.isActive ?? true,
    createdAt: now,
    updatedAt: now,
  };
  if (input.description !== undefined) document.description = input.description;
  if (input.image !== undefined) document.image = input.image;

  const result = await categories().insertOne(document);
  const created = await categories().findOne({ _id: result.insertedId });
  if (!created) {
    throw new AppError('Failed to create category', 500);
  }
  return toResponse(created, 0);
}

export async function updateCategory(
  id: string,
  input: UpdateCategoryInput,
): Promise<CategoryResponse> {
  const oid = new ObjectId(id);
  const existing = await categories().findOne({ _id: oid });
  if (!existing) {
    throw new AppError('Category not found', 404);
  }

  const update: Partial<CategoryDocument> = { updatedAt: new Date() };

  if (input.name !== undefined && input.name !== existing.name) {
    await assertNameAvailable(input.name, oid);
    const newSlug = await generateUniqueSlug(input.name, oid);
    if (newSlug !== existing.slug) {
      const aliases = new Set(existing.slugAliases ?? []);
      aliases.add(existing.slug);
      update.slugAliases = [...aliases].filter((alias) => alias !== newSlug);
      update.slug = newSlug;
    }
    update.name = input.name;
  }
  if (input.description !== undefined) update.description = input.description;
  if (input.image !== undefined) update.image = input.image;
  if (input.isActive !== undefined) update.isActive = input.isActive;

  const updated = await categories().findOneAndUpdate(
    { _id: oid },
    { $set: update },
    { returnDocument: 'after' },
  );
  if (!updated) {
    throw new AppError('Category not found', 404);
  }
  return toResponse(updated, await countApprovedListings(oid));
}

export async function deleteCategory(id: string): Promise<void> {
  const oid = new ObjectId(id);

  // Count and delete in one transaction; see claimActiveCategory in the listing
  // service for why a listing created at the same moment cannot slip between.
  await runInTransaction(async (session) => {
    const options = session ? { session } : {};
    const existing = await categories().findOne(
      { _id: oid },
      { ...options, projection: { _id: 1 } },
    );
    if (!existing) {
      throw new AppError('Category not found', 404);
    }

    // Every status counts, including soft-deleted listings (docs/08 §5.4).
    const listingCount = await getDb()
      .collection('listings')
      .countDocuments({ categoryId: oid }, options);
    if (listingCount > 0) {
      throw new AppError(
        `Cannot delete a category that has ${listingCount} listing(s) attached. Deactivate it instead.`,
        409,
        [
          {
            field: 'categoryId',
            message: `${listingCount} listings reference this category`,
          },
        ],
      );
    }

    await categories().deleteOne({ _id: oid }, options);
  });
}
