// Marketplace catalogue business logic (docs/07 §3.3, docs/08 §6).
// Invariants enforced here:
//  - `pending` (and every non-approved) listing is never publicly visible.
//  - status/isFeatured/sellerId are server-derived, never accepted from clients.
//  - price is stored as integer poisha; deletion is a soft delete so orders
//    keep their historical snapshots untouched.

import { ObjectId, type ClientSession, type Collection, type Document } from 'mongodb';
import { getDb } from '../../config/db.js';
import type { PaginationMeta } from '../../utils/api-response.js';
import { AppError } from '../../utils/app-error.js';
import { runInTransaction } from '../../utils/transaction.js';
import { notifyWishlistPriceDrop } from '../wishlist/wishlist.service.js';
import {
  sendListingApprovedEmail,
  sendListingRejectedEmail,
} from '../notifications/email.service.js';
import { escapeRegExp } from '../../utils/validation.js';
import type { Role } from '../../middlewares/auth.middleware.js';
import type {
  AdminListingsQuery,
  BrowseListingsQuery,
  CreateListingInput,
  FeatureListingInput,
  MyListingsQuery,
  RejectListingInput,
  UpdateListingInput,
} from './listing.validation.js';
import { LISTING_STATUS_VALUES } from './listing.validation.js';

export type ListingStatus = (typeof LISTING_STATUS_VALUES)[number];
type Condition = 'new' | 'like-new' | 'used' | 'refurbished';

export interface ListingDocument {
  _id: ObjectId;
  title: string;
  description: string;
  images: string[];
  price: number; // integer poisha
  categoryId: ObjectId;
  condition: Condition;
  location: string;
  sellerId: ObjectId;
  status: ListingStatus;
  isFeatured: boolean;
  // Set only by paid promotions; absent/null = featured indefinitely
  // (admin-featured) or never featured. Expired promotions read as
  // not featured everywhere (browse filter + response mapping).
  featuredUntil?: Date | null;
  views: number;
  rejectionReason?: string;
  isDeleted: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface CategorySummary {
  _id: ObjectId;
  name: string;
  slug: string;
}

export interface SellerSummary {
  _id: ObjectId;
  name?: string;
  businessName?: string;
  ratingAvg: number;
  ratingCount: number;
}

export interface ListingResponse {
  _id: ObjectId;
  title: string;
  description: string;
  images: string[];
  price: number;
  priceFormatted: string;
  condition: Condition;
  location: string;
  status: ListingStatus;
  isFeatured: boolean;
  views: number;
  rejectionReason?: string;
  isDeleted?: boolean;
  category: CategorySummary | null;
  seller: SellerSummary | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ReviewSummary {
  average: number;
  count: number;
  distribution: Record<string, number>;
}

export type ListingDetailResponse = ListingResponse & {
  reviewSummary: ReviewSummary;
};

interface UserSummaryDocument {
  _id: ObjectId;
  name?: string;
  businessName?: string;
  ratingAvg?: number;
  ratingCount?: number;
  isBanned?: boolean;
  sellerStatus?: string;
}

const FEATURED_LIMIT = 12;

function listings(): Collection<ListingDocument> {
  return getDb().collection<ListingDocument>('listings');
}

export async function ensureListingIndexes(): Promise<void> {
  const col = listings();
  await Promise.all([
    col.createIndex({ status: 1, isDeleted: 1, createdAt: -1 }),
    col.createIndex({ sellerId: 1, status: 1 }),
    col.createIndex({ categoryId: 1, status: 1 }),
    col.createIndex({ title: 'text', description: 'text' }),
    col.createIndex({ price: 1 }),
    col.createIndex({ condition: 1 }),
    col.createIndex({ location: 1 }),
    col.createIndex({ views: -1 }),
    col.createIndex({ isFeatured: 1, status: 1 }),
  ]);
}

export function formatBdt(pricePoisha: number): string {
  return `৳ ${Math.round(pricePoisha / 100).toLocaleString('en-US')}`;
}

async function fetchUsersByIds(
  ids: ObjectId[],
): Promise<Map<string, UserSummaryDocument>> {
  const byId = new Map<string, UserSummaryDocument>();
  if (ids.length === 0) return byId;
  const db = getDb();
  const query = { _id: { $in: ids } };
  for (const doc of await db.collection<UserSummaryDocument>('users').find(query).toArray()) {
    byId.set(doc._id.toHexString(), doc);
  }
  const missing = ids.filter((id) => !byId.has(id.toHexString()));
  if (missing.length > 0) {
    for (const doc of await db
      .collection<UserSummaryDocument>('user')
      .find({ _id: { $in: missing } })
      .toArray()) {
      byId.set(doc._id.toHexString(), doc);
    }
  }
  return byId;
}

// Sellers whose listings must leave every public query: banned accounts and
// suspended sellers (docs/08 §3.5, §3.7).
async function hiddenSellerIds(): Promise<ObjectId[]> {
  const db = getDb();
  const ids = new Map<string, ObjectId>();
  for (const name of ['users', 'user'] as const) {
    const hidden = await db
      .collection<UserSummaryDocument>(name)
      .find(
        {
          $or: [
            { isBanned: true },
            { role: 'seller', sellerStatus: 'suspended' },
          ],
        },
        { projection: { _id: 1 } },
      )
      .toArray();
    for (const doc of hidden) ids.set(doc._id.toHexString(), doc._id);
  }
  return [...ids.values()];
}

export async function isSellerHidden(sellerId: ObjectId): Promise<boolean> {
  const seller = (await fetchUsersByIds([sellerId])).get(sellerId.toHexString());
  return Boolean(
    seller && (seller.isBanned || seller.sellerStatus === 'suspended'),
  );
}

interface ResponseOptions {
  includeRejectionReason?: boolean;
  includeDeleted?: boolean;
}

async function buildResponses(
  docs: ListingDocument[],
  options: ResponseOptions = {},
): Promise<ListingResponse[]> {
  if (docs.length === 0) return [];

  const db = getDb();
  const categoryIds = [...new Set(docs.map((d) => d.categoryId.toHexString()))].map(
    (hex) => new ObjectId(hex),
  );
  const sellerIds = [...new Set(docs.map((d) => d.sellerId.toHexString()))].map(
    (hex) => new ObjectId(hex),
  );

  const categoryDocs = await db
    .collection<CategorySummary & Document>('categories')
    .find({ _id: { $in: categoryIds } }, { projection: { name: 1, slug: 1 } })
    .toArray();
  const categoryById = new Map(
    categoryDocs.map((c) => [c._id.toHexString(), c]),
  );
  const sellerById = await fetchUsersByIds(sellerIds);

  return docs.map((listing) => {
    const categoryDoc = categoryById.get(listing.categoryId.toHexString());
    const sellerDoc = sellerById.get(listing.sellerId.toHexString());

    const seller: SellerSummary | null = sellerDoc
      ? {
          _id: sellerDoc._id,
          ratingAvg: sellerDoc.ratingAvg ?? 0,
          ratingCount: sellerDoc.ratingCount ?? 0,
          ...(sellerDoc.name !== undefined ? { name: sellerDoc.name } : {}),
          ...(sellerDoc.businessName !== undefined
            ? { businessName: sellerDoc.businessName }
            : {}),
        }
      : null;

    const response: ListingResponse = {
      _id: listing._id,
      title: listing.title,
      description: listing.description,
      images: listing.images,
      price: listing.price,
      priceFormatted: formatBdt(listing.price),
      condition: listing.condition,
      location: listing.location,
      status: listing.status,
      // An expired promotion is no longer featured, whatever the stored
      // flag says.
      isFeatured:
        listing.isFeatured &&
        (!listing.featuredUntil ||
          listing.featuredUntil.getTime() > Date.now()),
      views: listing.views,
      category: categoryDoc
        ? { _id: categoryDoc._id, name: categoryDoc.name, slug: categoryDoc.slug }
        : null,
      seller,
      createdAt: listing.createdAt,
      updatedAt: listing.updatedAt,
    };
    if (options.includeRejectionReason && listing.rejectionReason !== undefined) {
      response.rejectionReason = listing.rejectionReason;
    }
    if (options.includeDeleted) {
      response.isDeleted = listing.isDeleted;
    }
    return response;
  });
}

const SORT_SPECS: Record<string, Document> = {
  'price-asc': { price: 1, _id: -1 },
  'price-desc': { price: -1, _id: -1 },
  newest: { createdAt: -1, _id: -1 },
  popular: { views: -1, createdAt: -1, _id: -1 },
  oldest: { createdAt: 1, _id: 1 },
};

function isTextIndexError(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message.toLowerCase().includes('text index')
  );
}

// Text search condition: $text when the text index exists (ensured at server
// startup), otherwise an escaped case-insensitive regex over title/description
// so search still works (and matches partial words) without the index. The
// fallback mirrors $text's default OR semantics term-by-term instead of
// requiring the whole phrase to appear contiguously.
async function searchCondition(search: string): Promise<Document> {
  try {
    await listings().findOne(
      { $text: { $search: search } },
      { projection: { _id: 1 } },
    );
    return { $text: { $search: search } };
  } catch (error) {
    if (!isTextIndexError(error)) throw error;
    const terms = [
      ...new Set(search.replace(/"/g, '').split(/\s+/).filter(Boolean)),
    ];
    if (terms.length === 0) return { _id: { $exists: false } };
    return {
      $or: terms.flatMap((term) => {
        const regex = escapeRegExp(term);
        return [
          { title: { $regex: regex, $options: 'i' } },
          { description: { $regex: regex, $options: 'i' } },
        ];
      }),
    };
  }
}

function paginate(
  total: number,
  page: number,
  limit: number,
): PaginationMeta {
  return {
    page,
    limit,
    total,
    totalPages: total === 0 ? 0 : Math.ceil(total / limit),
  };
}

async function findPage(
  filter: Document,
  sort: Document,
  page: number,
  limit: number,
): Promise<{ docs: ListingDocument[]; meta: PaginationMeta }> {
  const col = listings();
  const [docs, total] = await Promise.all([
    col
      .find(filter)
      .sort(sort)
      .skip((page - 1) * limit)
      .limit(limit)
      .toArray(),
    col.countDocuments(filter),
  ]);
  return { docs, meta: paginate(total, page, limit) };
}

async function notifySeller(
  sellerId: ObjectId,
  type: 'listing_approved' | 'listing_rejected',
  title: string,
  message: string,
  listingId: ObjectId,
): Promise<void> {
  try {
    await getDb().collection('notifications').insertOne({
      recipientId: sellerId,
      type,
      title,
      message,
      link: `/dashboard/seller/listings/${listingId.toHexString()}`,
      relatedId: listingId,
      isRead: false,
      createdAt: new Date(),
    });
  } catch (error) {
    console.error('Failed to emit listing notification:', error);
  }
}

async function computeReviewSummary(listingId: ObjectId): Promise<ReviewSummary> {
  const [summary] = await getDb()
    .collection('reviews')
    .aggregate<{
      totals: { average: number; count: number }[];
      distribution: { _id: number; count: number }[];
    }>([
      { $match: { listingId } },
      {
        $facet: {
          totals: [
            { $group: { _id: null, average: { $avg: '$rating' }, count: { $sum: 1 } } },
          ],
          distribution: [
            { $group: { _id: '$rating', count: { $sum: 1 } } },
            { $sort: { _id: 1 } },
          ],
        },
      },
    ])
    .toArray();

  const distribution: Record<string, number> = {
    '1': 0,
    '2': 0,
    '3': 0,
    '4': 0,
    '5': 0,
  };
  for (const entry of summary?.distribution ?? []) {
    distribution[String(entry._id)] = entry.count;
  }

  const total = summary?.totals[0];
  return {
    average: total ? Math.round(total.average * 10) / 10 : 0,
    count: total?.count ?? 0,
    distribution,
  };
}

// ---------------------------------------------------------------------------
// Public catalogue
// ---------------------------------------------------------------------------

export async function browseListings(
  query: BrowseListingsQuery,
): Promise<{ data: ListingResponse[]; meta: PaginationMeta }> {
  const conditions: Document[] = [{ status: 'approved' }, { isDeleted: false }];

  const banned = await hiddenSellerIds();
  if (banned.length > 0) {
    conditions.push({ sellerId: { $nin: banned } });
  }
  if (query.search) conditions.push(await searchCondition(query.search));
  if (query.category) conditions.push({ categoryId: new ObjectId(query.category) });
  if (query.sellerId) conditions.push({ sellerId: new ObjectId(query.sellerId) });
  if (query.exclude) conditions.push({ _id: { $ne: new ObjectId(query.exclude) } });
  if (query.minPrice !== undefined || query.maxPrice !== undefined) {
    const price: Document = {};
    if (query.minPrice !== undefined) price.$gte = query.minPrice * 100;
    if (query.maxPrice !== undefined) price.$lte = query.maxPrice * 100;
    conditions.push({ price });
  }
  if (query.condition && query.condition.length > 0) {
    conditions.push({ condition: { $in: query.condition } });
  }
  if (query.location) {
    conditions.push({
      location: { $regex: escapeRegExp(query.location), $options: 'i' },
    });
  }
  if (query.isFeatured === true) {
    // Active featured only: admin-featured (no expiry) or a promotion
    // whose featuredUntil is still in the future.
    conditions.push({ isFeatured: true });
    conditions.push({
      $or: [
        { featuredUntil: { $exists: false } },
        { featuredUntil: null },
        { featuredUntil: { $gt: new Date() } },
      ],
    });
  } else if (query.isFeatured === false) {
    conditions.push({
      $or: [
        { isFeatured: false },
        { featuredUntil: { $lte: new Date() } },
      ],
    });
  }

  const { docs, meta } = await findPage(
    { $and: conditions },
    SORT_SPECS[query.sort] as Document,
    query.page,
    query.limit,
  );
  return { data: await buildResponses(docs), meta };
}

export async function getListingLocations(): Promise<string[]> {
  const conditions: Document[] = [{ status: 'approved' }, { isDeleted: false }];
  const banned = await hiddenSellerIds();
  if (banned.length > 0) conditions.push({ sellerId: { $nin: banned } });

  const rows = await listings()
    .aggregate<{ location: string }>([
      { $match: { $and: conditions } },
      { $group: { _id: '$location' } },
      { $sort: { _id: 1 } },
      { $project: { _id: 0, location: '$_id' } },
    ])
    .toArray();
  return rows.map((row) => row.location);
}

export async function getListingById(
  id: string,
  requester: { id: string; role: Role } | null,
): Promise<ListingDetailResponse> {
  if (!ObjectId.isValid(id)) {
    throw new AppError('Invalid listing id', 400);
  }
  const oid = new ObjectId(id);
  const listing = await listings().findOne({ _id: oid });
  if (!listing) {
    throw new AppError('Listing not found', 404);
  }

  const isOwner = requester?.id === listing.sellerId.toHexString();
  const isAdmin = requester?.role === 'admin';
  const isPubliclyVisible = listing.status === 'approved' && !listing.isDeleted;

  if (!isPubliclyVisible && !isOwner && !isAdmin) {
    // Never disclose a non-approved (e.g. pending/rejected) listing's existence.
    throw new AppError('Listing not found', 404);
  }

  let effective = listing;
  if (isPubliclyVisible) {
    const sellers = await fetchUsersByIds([listing.sellerId]);
    const sellerDoc = sellers.get(listing.sellerId.toHexString());
    if (
      sellerDoc &&
      (sellerDoc.isBanned || sellerDoc.sellerStatus === 'suspended') &&
      !isOwner &&
      !isAdmin
    ) {
      throw new AppError('Listing not found', 404);
    }
    const incremented = await listings().findOneAndUpdate(
      { _id: oid, status: 'approved', isDeleted: false },
      { $inc: { views: 1 } },
      { returnDocument: 'after' },
    );
    if (incremented) effective = incremented;
  }

  const [response] = await buildResponses([effective], {
    includeRejectionReason: true,
    includeDeleted: true,
  });
  if (!response) {
    throw new AppError('Listing not found', 404);
  }
  return {
    ...response,
    reviewSummary: await computeReviewSummary(oid),
  };
}

// ---------------------------------------------------------------------------
// Seller endpoints
// ---------------------------------------------------------------------------

export async function getMyListings(
  sellerId: string,
  query: MyListingsQuery,
): Promise<{ data: ListingResponse[]; meta: PaginationMeta }> {
  const conditions: Document[] = [{ sellerId: new ObjectId(sellerId) }];
  if (query.includeDeleted !== true) conditions.push({ isDeleted: false });
  if (query.status) conditions.push({ status: query.status });
  if (query.search) conditions.push(await searchCondition(query.search));

  const { docs, meta } = await findPage(
    { $and: conditions },
    SORT_SPECS[query.sort] as Document,
    query.page,
    query.limit,
  );
  return {
    data: await buildResponses(docs, {
      includeRejectionReason: true,
      includeDeleted: true,
    }),
    meta,
  };
}

export type MyListingCounts = Record<ListingStatus, number> & { total: number };

export async function getMyListingCounts(
  sellerId: string,
): Promise<MyListingCounts> {
  const counts: MyListingCounts = {
    pending: 0,
    approved: 0,
    rejected: 0,
    sold: 0,
    active: 0,
    total: 0,
  };
  const rows = await listings()
    .aggregate<{ _id: ListingStatus; count: number }>([
      { $match: { sellerId: new ObjectId(sellerId), isDeleted: false } },
      { $group: { _id: '$status', count: { $sum: 1 } } },
    ])
    .toArray();
  for (const row of rows) {
    counts[row._id] = row.count;
    counts.total += row.count;
  }
  return counts;
}

// Writes to the category document (not just reads it) so that, inside a
// transaction, a concurrent deleteCategory conflicts with this write and one of
// the two retries. A plain existence check would let both commit and orphan the
// listing.
async function claimActiveCategory(
  categoryId: ObjectId,
  session: ClientSession | undefined,
): Promise<void> {
  const result = await getDb()
    .collection('categories')
    .updateOne(
      { _id: categoryId, isActive: true },
      { $inc: { listingWrites: 1 } },
      session ? { session } : {},
    );
  if (result.matchedCount === 0) {
    throw new AppError('Category not found', 404);
  }
}

export async function createListing(
  sellerId: string,
  input: CreateListingInput,
): Promise<ListingResponse> {
  const categoryOid = new ObjectId(input.categoryId);
  const now = new Date();

  const document: ListingDocument = {
    _id: new ObjectId(),
    title: input.title,
    description: input.description,
    images: input.images,
    price: input.price * 100,
    categoryId: categoryOid,
    condition: input.condition,
    location: input.location,
    sellerId: new ObjectId(sellerId),
    status: 'pending',
    isFeatured: false,
    views: 0,
    isDeleted: false,
    createdAt: now,
    updatedAt: now,
  };

  await runInTransaction(async (session) => {
    await claimActiveCategory(categoryOid, session);
    await listings().insertOne(document, session ? { session } : {});
  });
  const created = await listings().findOne({ _id: document._id });
  if (!created) {
    throw new AppError('Failed to create listing', 500);
  }
  const [response] = await buildResponses([created], {
    includeRejectionReason: true,
  });
  if (!response) {
    throw new AppError('Failed to create listing', 500);
  }
  return response;
}

export async function updateListing(
  sellerId: string,
  id: string,
  input: UpdateListingInput,
): Promise<{ listing: ListingResponse; submittedForApproval: boolean }> {
  const oid = new ObjectId(id);
  const existing = await listings().findOne({ _id: oid });
  if (!existing || existing.isDeleted) {
    throw new AppError('Listing not found', 404);
  }
  if (existing.sellerId.toHexString() !== sellerId) {
    throw new AppError('You do not own this listing', 403);
  }
  if (existing.status === 'sold') {
    throw new AppError('Sold listings cannot be edited', 409);
  }

  const setFields: Partial<ListingDocument> = { updatedAt: new Date() };
  if (input.title !== undefined) setFields.title = input.title;
  if (input.description !== undefined) setFields.description = input.description;
  if (input.images !== undefined) setFields.images = input.images;
  if (input.price !== undefined) setFields.price = input.price * 100;
  if (input.condition !== undefined) setFields.condition = input.condition;
  if (input.location !== undefined) setFields.location = input.location;
  // Edit forms resend every field, so only a different value counts as a change.
  const priceChanged =
    input.price !== undefined && input.price * 100 !== existing.price;
  const newCategoryId =
    input.categoryId !== undefined &&
    input.categoryId !== existing.categoryId.toHexString()
      ? new ObjectId(input.categoryId)
      : null;
  if (newCategoryId) setFields.categoryId = newCategoryId;

  let submittedForApproval = false;
  let unsetRejectionReason = false;

  if (existing.status === 'rejected') {
    setFields.status = 'pending';
    unsetRejectionReason = true;
    submittedForApproval = true;
  } else if (existing.status === 'approved' || existing.status === 'active') {
    const blockingOrders = await getDb()
      .collection('orders')
      .countDocuments({ listingId: oid, status: { $ne: 'cancelled' } });
    if (blockingOrders > 0) {
      if (priceChanged || newCategoryId) {
        throw new AppError(
          'This listing has existing orders; its price and category cannot be changed',
          409,
        );
      }
      // Description/images/etc. may change; the listing stays approved.
    } else {
      setFields.status = 'pending';
      setFields.isFeatured = false;
      // Re-moderation also ends any paid promotion window.
      setFields.featuredUntil = null;
      submittedForApproval = true;
    }
  }

  const update: Document = { $set: setFields };
  if (unsetRejectionReason) {
    update.$unset = { rejectionReason: '' };
  }

  // Conditional on the status read above: if an admin moderated the listing in
  // the meantime, writing anyway could publish content nobody reviewed.
  const updated = await runInTransaction(async (session) => {
    if (newCategoryId) await claimActiveCategory(newCategoryId, session);
    const doc = await listings().findOneAndUpdate(
      { _id: oid, status: existing.status, isDeleted: false },
      update,
      { returnDocument: 'after', ...(session ? { session } : {}) },
    );
    if (!doc) throw staleListing();
    return doc;
  });

  // Price-drop detection: a genuine decrease notifies everyone who saved
  // this listing (docs/08 §10 wishlist notifications). Best-effort and
  // after the write commits — notification failures never fail the edit.
  if (priceChanged && setFields.price !== undefined && setFields.price < existing.price) {
    try {
      await notifyWishlistPriceDrop({
        listingId: oid,
        listingTitle: updated.title,
        sellerId: existing.sellerId,
        oldPricePoisha: existing.price,
        newPricePoisha: setFields.price,
      });
    } catch (error) {
      console.error('Failed to emit wishlist price-drop notifications:', error);
    }
  }

  const [response] = await buildResponses([updated], {
    includeRejectionReason: true,
  });
  if (!response) {
    throw new AppError('Listing not found', 404);
  }
  return { listing: response, submittedForApproval };
}

export async function deleteListing(
  requester: { id: string; role: Role },
  id: string,
): Promise<ListingResponse> {
  const oid = new ObjectId(id);
  const existing = await listings().findOne({ _id: oid });
  if (!existing) {
    throw new AppError('Listing not found', 404);
  }
  if (
    requester.role === 'seller' &&
    existing.sellerId.toHexString() !== requester.id
  ) {
    throw new AppError('You do not own this listing', 403);
  }
  if (existing.isDeleted) {
    throw new AppError('Listing already deleted', 409);
  }

  // Soft delete only: historical orders keep their own listingSnapshot.
  const updated = await listings().findOneAndUpdate(
    { _id: oid, isDeleted: false },
    { $set: { isDeleted: true, updatedAt: new Date() } },
    { returnDocument: 'after' },
  );
  if (!updated) {
    throw new AppError('Listing already deleted', 409);
  }
  const [response] = await buildResponses([updated], {
    includeRejectionReason: true,
    includeDeleted: true,
  });
  if (!response) {
    throw new AppError('Listing not found', 404);
  }
  return response;
}

// ---------------------------------------------------------------------------
// Admin moderation
// ---------------------------------------------------------------------------

export async function adminListListings(
  query: AdminListingsQuery,
): Promise<{ data: ListingResponse[]; meta: PaginationMeta }> {
  const status = query.status ?? 'pending';

  const baseConditions: Document[] = [];
  if (query.includeDeleted !== true) baseConditions.push({ isDeleted: false });
  if (query.category) baseConditions.push({ categoryId: new ObjectId(query.category) });
  if (query.sellerId) baseConditions.push({ sellerId: new ObjectId(query.sellerId) });
  if (query.search) baseConditions.push(await searchCondition(query.search));

  const countStatus = async (specific?: ListingStatus): Promise<number> => {
    const conditions = [...baseConditions];
    if (specific) conditions.push({ status: specific });
    return listings().countDocuments({ $and: conditions });
  };

  const statusCounts: Record<string, number> = {};
  for (const value of LISTING_STATUS_VALUES) {
    statusCounts[value] = await countStatus(value);
  }

  const conditions = [...baseConditions];
  if (status !== 'all') conditions.push({ status });

  const sort =
    query.sort !== undefined
      ? (SORT_SPECS[query.sort] as Document)
      : status === 'pending' || status === 'all'
        ? (SORT_SPECS.oldest as Document)
        : (SORT_SPECS.newest as Document);

  const { docs, meta } = await findPage(
    { $and: conditions },
    sort,
    query.page,
    query.limit,
  );

  return {
    data: await buildResponses(docs, {
      includeRejectionReason: true,
      includeDeleted: true,
    }),
    meta: { ...meta, statusCounts },
  };
}

function staleListing(): AppError {
  return new AppError(
    'This listing changed while you were working on it. Reload and try again.',
    409,
  );
}

async function loadForModeration(id: string): Promise<ListingDocument> {
  const listing = await listings().findOne({ _id: new ObjectId(id) });
  if (!listing) {
    throw new AppError('Listing not found', 404);
  }
  return listing;
}

export async function approveListing(id: string): Promise<ListingResponse> {
  const listing = await loadForModeration(id);
  if (listing.isDeleted || listing.status !== 'pending') {
    throw new AppError('Only pending listings can be approved', 409);
  }

  const updated = await listings().findOneAndUpdate(
    { _id: listing._id, status: 'pending', isDeleted: false },
    {
      $set: { status: 'approved', updatedAt: new Date() },
      $unset: { rejectionReason: '' },
    },
    { returnDocument: 'after' },
  );
  if (!updated) throw staleListing();

  await notifySeller(
    listing.sellerId,
    'listing_approved',
    'Listing approved',
    `Your listing "${listing.title}" has been approved and is now live on the marketplace.`,
    listing._id,
  );
  await sendListingApprovedEmail(listing.sellerId, listing.title, listing._id);

  const [response] = await buildResponses([updated], {
    includeRejectionReason: true,
    includeDeleted: true,
  });
  if (!response) {
    throw new AppError('Listing not found', 404);
  }
  return response;
}

export async function rejectListing(
  id: string,
  input: RejectListingInput,
): Promise<ListingResponse> {
  const listing = await loadForModeration(id);
  if (listing.isDeleted || listing.status !== 'pending') {
    throw new AppError('Only pending listings can be rejected', 409);
  }

  const updated = await listings().findOneAndUpdate(
    { _id: listing._id, status: 'pending', isDeleted: false },
    {
      $set: {
        status: 'rejected',
        rejectionReason: input.reason,
        updatedAt: new Date(),
      },
    },
    { returnDocument: 'after' },
  );
  if (!updated) throw staleListing();

  await notifySeller(
    listing.sellerId,
    'listing_rejected',
    'Listing rejected',
    `Your listing "${listing.title}" was rejected. Reason: ${input.reason}`,
    listing._id,
  );
  await sendListingRejectedEmail(listing.sellerId, listing.title, input.reason);

  const [response] = await buildResponses([updated], {
    includeRejectionReason: true,
    includeDeleted: true,
  });
  if (!response) {
    throw new AppError('Listing not found', 404);
  }
  return response;
}

export async function featureListing(
  id: string,
  input: FeatureListingInput,
): Promise<ListingResponse> {
  const listing = await loadForModeration(id);
  if (listing.isDeleted || listing.status !== 'approved') {
    throw new AppError('Only approved listings can be featured or unfeatured', 409);
  }

  if (input.isFeatured && !listing.isFeatured) {
    const featuredCount = await listings().countDocuments({
      status: 'approved',
      isDeleted: false,
      isFeatured: true,
      $or: [
        { featuredUntil: { $exists: false } },
        { featuredUntil: null },
        { featuredUntil: { $gt: new Date() } },
      ],
    });
    if (featuredCount >= FEATURED_LIMIT) {
      throw new AppError(
        `Featured listings limit (${FEATURED_LIMIT}) has been reached`,
        409,
      );
    }
  }

  const updated = await listings().findOneAndUpdate(
    { _id: listing._id, status: 'approved', isDeleted: false },
    { $set: { isFeatured: input.isFeatured, updatedAt: new Date() } },
    { returnDocument: 'after' },
  );
  if (!updated) throw staleListing();

  const [response] = await buildResponses([updated], {
    includeRejectionReason: true,
    includeDeleted: true,
  });
  if (!response) {
    throw new AppError('Listing not found', 404);
  }
  return response;
}
