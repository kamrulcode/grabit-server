// Review business logic (docs/07 §3.6, docs/08 §9).
// Invariants enforced here:
//  - Only the order's buyer can review, and only once the order is
//    `delivered` — every other state is 403/409 respectively.
//  - Exactly one review per order: a service pre-check plus a UNIQUE
//    index on `reviews.orderId`, which is the guarantee that survives
//    concurrent submits (and which a hard delete frees again).
//  - reviewerId/sellerId/listingId are always derived from the order
//    document and the token, never from the request body.
//  - The seller's cached `ratingAvg`/`ratingCount` on the user document
//    is recomputed from the reviews collection after every create,
//    edit and delete.
import { ObjectId, type Collection, type Document } from 'mongodb';
import { getDb } from '../../config/db.js';
import type { PaginationMeta } from '../../utils/api-response.js';
import { AppError } from '../../utils/app-error.js';
import { escapeRegExp } from '../../utils/validation.js';
import type { OrderDocument } from '../orders/order.service.js';
import type { ListingDocument } from '../listings/listing.service.js';
import type {
  AdminReviewsQuery,
  CreateReviewInput,
  MyReviewsQuery,
  SellerReviewsQuery,
  TestimonialsQuery,
  UpdateReviewInput,
} from './review.validation.js';

export interface ReviewDocument {
  _id: ObjectId;
  orderId: ObjectId;
  reviewerId: ObjectId;
  sellerId: ObjectId;
  listingId: ObjectId;
  rating: number;
  comment: string;
  createdAt: Date;
  updatedAt?: Date;
}

interface UserSummaryDocument {
  _id: ObjectId;
  name?: string;
  email?: string;
  image?: string;
  profileImage?: string;
  businessName?: string;
}

export interface ReviewResponse {
  _id: ObjectId;
  orderId: ObjectId;
  reviewerId: ObjectId;
  sellerId: ObjectId;
  listingId: ObjectId;
  rating: number;
  comment: string;
  createdAt: Date;
  updatedAt?: Date;
  reviewer: { _id: ObjectId; name: string; profileImage?: string } | null;
  seller: {
    _id: ObjectId;
    name: string;
    businessName?: string;
  } | null;
  listing: { _id: ObjectId; title: string } | null;
  order?: {
    _id: ObjectId;
    status: string;
    paymentStatus: string;
    amount: number;
  } | null;
}

export interface ReviewSummary {
  average: number;
  count: number;
  distribution: Record<string, number>;
}

function reviews(): Collection<ReviewDocument> {
  return getDb().collection<ReviewDocument>('reviews');
}

export async function ensureReviewIndexes(): Promise<void> {
  const col = reviews();
  await Promise.all([
    // The one-review-per-order guarantee (docs/07 §3.6).
    col.createIndex({ orderId: 1 }, { unique: true }),
    col.createIndex({ sellerId: 1, createdAt: -1 }),
    col.createIndex({ reviewerId: 1, createdAt: -1 }),
    col.createIndex({ listingId: 1 }),
    col.createIndex({ rating: -1, createdAt: -1 }),
  ]);
}

function isDuplicateKeyError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 11000
  );
}

async function fetchUsersByIds(
  ids: ObjectId[],
): Promise<Map<string, UserSummaryDocument>> {
  const byId = new Map<string, UserSummaryDocument>();
  const unique = [...new Map(ids.map((id) => [id.toHexString(), id])).values()];
  if (unique.length === 0) return byId;
  const db = getDb();
  for (const name of ['users', 'user'] as const) {
    const missing = unique.filter((id) => !byId.has(id.toHexString()));
    if (missing.length === 0) break;
    for (const doc of await db
      .collection<UserSummaryDocument>(name)
      .find({ _id: { $in: missing } })
      .toArray()) {
      byId.set(doc._id.toHexString(), doc);
    }
  }
  return byId;
}

interface BuildOptions {
  includeOrder?: boolean;
}

async function buildResponses(
  docs: ReviewDocument[],
  options: BuildOptions = {},
): Promise<ReviewResponse[]> {
  if (docs.length === 0) return [];
  const db = getDb();

  const userIds = docs.flatMap((d) => [d.reviewerId, d.sellerId]);
  const listingIds = [...new Set(docs.map((d) => d.listingId.toHexString()))].map(
    (hex) => new ObjectId(hex),
  );
  const orderIds = options.includeOrder
    ? [...new Set(docs.map((d) => d.orderId.toHexString()))].map(
        (hex) => new ObjectId(hex),
      )
    : [];

  const [userById, listingDocs, orderDocs] = await Promise.all([
    fetchUsersByIds(userIds),
    listingIds.length
      ? db.collection<ListingDocument>('listings').find({ _id: { $in: listingIds } }).toArray()
      : Promise.resolve([] as ListingDocument[]),
    orderIds.length
      ? db
          .collection<OrderDocument>('orders')
          .find({ _id: { $in: orderIds } })
          .toArray()
      : Promise.resolve([] as OrderDocument[]),
  ]);

  const listingById = new Map(listingDocs.map((l) => [l._id.toHexString(), l]));
  const orderById = new Map(orderDocs.map((o) => [o._id.toHexString(), o]));

  return docs.map((review) => {
    const reviewerDoc = userById.get(review.reviewerId.toHexString());
    const sellerDoc = userById.get(review.sellerId.toHexString());
    const listing = listingById.get(review.listingId.toHexString());
    const order = orderById.get(review.orderId.toHexString());
    const profileImage = reviewerDoc?.profileImage ?? reviewerDoc?.image;

    const response: ReviewResponse = {
      _id: review._id,
      orderId: review.orderId,
      reviewerId: review.reviewerId,
      sellerId: review.sellerId,
      listingId: review.listingId,
      rating: review.rating,
      comment: review.comment,
      createdAt: review.createdAt,
      reviewer: {
        _id: review.reviewerId,
        // Reviewer email is never exposed; name/avatar only (docs/08 §9.3).
        name: reviewerDoc?.name ?? 'Grabit buyer',
        ...(profileImage ? { profileImage } : {}),
      },
      seller: {
        _id: review.sellerId,
        name:
          sellerDoc?.businessName ?? sellerDoc?.name ?? 'Grabit seller',
        ...(sellerDoc?.businessName
          ? { businessName: sellerDoc.businessName }
          : {}),
      },
      listing: listing ? { _id: listing._id, title: listing.title } : null,
    };
    if (review.updatedAt) response.updatedAt = review.updatedAt;
    if (options.includeOrder) {
      response.order = order
        ? {
            _id: order._id,
            status: order.status,
            paymentStatus: order.paymentStatus,
            amount: order.amount,
          }
        : null;
    }
    return response;
  });
}

async function computeSellerSummary(
  sellerId: ObjectId,
): Promise<ReviewSummary> {
  const [summary] = await reviews()
    .aggregate<{
      totals: { average: number; count: number }[];
      distribution: { _id: number; count: number }[];
    }>([
      { $match: { sellerId } },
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

// Refresh the seller's cached trust figures. Best-effort by design: the
// review write itself has already succeeded, and a stale cache must never
// fail the buyer's request (the read paths recompute live anyway).
async function recomputeSellerRating(sellerId: ObjectId): Promise<void> {
  try {
    const summary = await computeSellerSummary(sellerId);
    const db = getDb();
    for (const name of ['users', 'user'] as const) {
      const result = await db.collection(name).updateOne(
        { _id: sellerId },
        {
          $set: {
            ratingAvg: summary.average,
            ratingCount: summary.count,
            updatedAt: new Date(),
          },
        },
      );
      if (result.matchedCount > 0) return;
    }
  } catch (error) {
    console.error('Failed to recompute seller rating:', error);
  }
}

async function notifyUser(
  recipientId: ObjectId,
  type: string,
  title: string,
  message: string,
  relatedId: ObjectId,
): Promise<void> {
  try {
    await getDb().collection('notifications').insertOne({
      recipientId,
      type,
      title,
      message,
      link: `/dashboard/seller/reviews`,
      relatedId,
      isRead: false,
      createdAt: new Date(),
    });
  } catch (error) {
    console.error('Failed to emit review notification:', error);
  }
}

function paginate(total: number, page: number, limit: number): PaginationMeta {
  return {
    page,
    limit,
    total,
    totalPages: total === 0 ? 0 : Math.ceil(total / limit),
  };
}

async function findReviewPage(
  filter: Document,
  page: number,
  limit: number,
): Promise<{ docs: ReviewDocument[]; meta: PaginationMeta }> {
  const col = reviews();
  const [docs, total] = await Promise.all([
    col
      .find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .toArray(),
    col.countDocuments(filter),
  ]);
  return { docs, meta: paginate(total, page, limit) };
}

// ---------------------------------------------------------------------------
// Create (docs/08 §9.1)
// ---------------------------------------------------------------------------

export async function createReview(
  reviewerId: string,
  input: CreateReviewInput,
): Promise<ReviewResponse> {
  const order = await getDb()
    .collection<OrderDocument>('orders')
    .findOne({ _id: new ObjectId(input.orderId) });
  if (!order) throw new AppError('Order not found', 404);
  if (order.buyerId.toHexString() !== reviewerId) {
    throw new AppError('Only the buyer of this order can review it', 403);
  }
  if (order.status !== 'delivered') {
    throw new AppError('Only delivered orders can be reviewed', 409);
  }

  const existing = await reviews().findOne(
    { orderId: order._id },
    { projection: { _id: 1 } },
  );
  if (existing) {
    throw new AppError('This order has already been reviewed', 409);
  }

  const document: ReviewDocument = {
    _id: new ObjectId(),
    orderId: order._id,
    // Derived fields come from the order/token, never the body.
    reviewerId: order.buyerId,
    sellerId: order.sellerId,
    listingId: order.listingId,
    rating: input.rating,
    comment: input.comment,
    createdAt: new Date(),
  };

  try {
    await reviews().insertOne(document);
  } catch (error) {
    if (isDuplicateKeyError(error)) {
      // Lost the concurrent-submit race; the unique index is the arbiter.
      throw new AppError('This order has already been reviewed', 409);
    }
    throw error;
  }

  await recomputeSellerRating(order.sellerId);
  await notifyUser(
    order.sellerId,
    'new_review',
    'New review received',
    `Your listing "${order.listingSnapshot?.title ?? 'item'}" received a ${document.rating}-star review.`,
    document._id,
  );

  const [response] = await buildResponses([document]);
  return response as ReviewResponse;
}

// ---------------------------------------------------------------------------
// Lists (docs/08 §9.2–§9.5)
// ---------------------------------------------------------------------------

export async function listMyReviews(
  reviewerId: string,
  query: MyReviewsQuery,
): Promise<{ data: ReviewResponse[]; meta: PaginationMeta }> {
  const { docs, meta } = await findReviewPage(
    { reviewerId: new ObjectId(reviewerId) },
    query.page,
    query.limit,
  );
  return { data: await buildResponses(docs), meta };
}

export async function listSellerReviews(
  sellerId: string,
  query: SellerReviewsQuery,
): Promise<{
  data: ReviewResponse[];
  meta: PaginationMeta;
  summary: ReviewSummary;
}> {
  const sellerOid = new ObjectId(sellerId);
  const conditions: Document[] = [{ sellerId: sellerOid }];
  if (query.rating !== undefined) conditions.push({ rating: query.rating });
  const filter = { $and: conditions };

  const [page, summary] = await Promise.all([
    findReviewPage(filter, query.page, query.limit),
    computeSellerSummary(sellerOid),
  ]);
  return { data: await buildResponses(page.docs), meta: page.meta, summary };
}

const MIN_TESTIMONIAL_COMMENT_LENGTH = 10;

export async function listTestimonials(
  query: TestimonialsQuery,
): Promise<{ data: ReviewResponse[]; meta: PaginationMeta }> {
  const filter: Document = {
    $and: [
      { rating: { $gte: 4 } },
      {
        $expr: {
          $gte: [{ $strLenCP: '$comment' }, MIN_TESTIMONIAL_COMMENT_LENGTH],
        },
      },
    ],
  };
  const col = reviews();
  const [docs, total] = await Promise.all([
    col
      .find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .limit(query.limit)
      .toArray(),
    col.countDocuments(filter),
  ]);
  return {
    data: await buildResponses(docs),
    meta: paginate(total, 1, query.limit),
  };
}

export async function listAdminReviews(
  query: AdminReviewsQuery,
): Promise<{ data: ReviewResponse[]; meta: PaginationMeta }> {
  const conditions: Document[] = [];
  if (query.rating !== undefined) conditions.push({ rating: query.rating });
  if (query.sellerId) conditions.push({ sellerId: new ObjectId(query.sellerId) });
  if (query.search) {
    const regex = escapeRegExp(query.search);
    const db = getDb();
    const matched = new Map<string, ObjectId>();
    for (const name of ['users', 'user'] as const) {
      const found = await db
        .collection<UserSummaryDocument>(name)
        .find(
          {
            $or: [
              { name: { $regex: regex, $options: 'i' } },
              { email: { $regex: regex, $options: 'i' } },
              { businessName: { $regex: regex, $options: 'i' } },
            ],
          },
          { projection: { _id: 1 } },
        )
        .toArray();
      for (const doc of found) matched.set(doc._id.toHexString(), doc._id);
    }
    const userIds = [...matched.values()];
    const orConditions: Document[] = [
      { comment: { $regex: regex, $options: 'i' } },
    ];
    if (userIds.length > 0) {
      orConditions.push({ reviewerId: { $in: userIds } });
      orConditions.push({ sellerId: { $in: userIds } });
    }
    conditions.push({ $or: orConditions });
  }

  const { docs, meta } = await findReviewPage(
    conditions.length ? { $and: conditions } : {},
    query.page,
    query.limit,
  );
  return { data: await buildResponses(docs, { includeOrder: true }), meta };
}

// ---------------------------------------------------------------------------
// Edit (within 24h) + delete (docs/08 §9.6, §9.7)
// ---------------------------------------------------------------------------

const EDIT_WINDOW_MS = 24 * 60 * 60 * 1000;

export async function updateReview(
  id: string,
  reviewerId: string,
  input: UpdateReviewInput,
): Promise<ReviewResponse> {
  const review = await reviews().findOne({ _id: new ObjectId(id) });
  if (!review) throw new AppError('Review not found', 404);
  if (review.reviewerId.toHexString() !== reviewerId) {
    throw new AppError('You do not own this review', 403);
  }
  if (
    review.createdAt &&
    Date.now() - review.createdAt.getTime() > EDIT_WINDOW_MS
  ) {
    throw new AppError(
      'Reviews can only be edited within 24 hours of creation',
      403,
    );
  }

  const setFields: Document = { updatedAt: new Date() };
  if (input.rating !== undefined) setFields.rating = input.rating;
  if (input.comment !== undefined) setFields.comment = input.comment;

  const updated = await reviews().findOneAndUpdate(
    { _id: review._id, reviewerId: review.reviewerId },
    { $set: setFields },
    { returnDocument: 'after' },
  );
  if (!updated) throw new AppError('Review not found', 404);

  await recomputeSellerRating(updated.sellerId);
  const [response] = await buildResponses([updated]);
  return response as ReviewResponse;
}

export async function deleteReview(
  id: string,
  viewer: { id: string; role: string },
): Promise<void> {
  const review = await reviews().findOne({ _id: new ObjectId(id) });
  if (!review) throw new AppError('Review not found', 404);

  const isAuthor = viewer.id === review.reviewerId.toHexString();
  const isAdmin = viewer.role === 'admin';
  if (!isAuthor && !isAdmin) {
    throw new AppError('You do not own this review', 403);
  }

  // Hard delete: removing the row frees the unique orderId, so the order
  // can be reviewed again (the correct outcome for removed abuse).
  await reviews().deleteOne({ _id: review._id });
  await recomputeSellerRating(review.sellerId);

  if (isAdmin && !isAuthor) {
    await notifyUser(
      review.reviewerId,
      'review_removed',
      'Review removed',
      'Your review was removed by an administrator.',
      review._id,
    );
  }
}
