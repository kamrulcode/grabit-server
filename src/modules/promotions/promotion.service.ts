// Seller listing promotion workflow (docs/01 §6.7 optional extension).
//
// A seller pays (SSLCommerz, same server-side verification gate as order
// payments — see payment.service settlePromotionPayment) to feature one
// of their approved listings for a server-priced plan period:
//
//   - plan price/duration come ONLY from PROMOTION_PLANS below; any
//     amount in the request is stripped by the validation allowlist;
//   - the promotion + its pending `payments` row (type 'promotion',
//     unique transactionId) are written BEFORE the gateway redirect,
//     exactly like order checkout;
//   - on verified payment the listing becomes featured until
//     `featuredUntil` (extensions stack onto a still-active promotion),
//     subject to the platform's 12-active-featured cap.
//
// Admins keep their separate manual feature/unfeature endpoint
// (PATCH /listings/:id/feature), which features indefinitely.

import { ObjectId, type Collection } from 'mongodb';
import { getDb } from '../../config/db.js';
import { env } from '../../config/env.js';
import { formatBdt, type ListingDocument } from '../listings/listing.service.js';
import {
  callbackUrl,
  createGateway,
  generateTransactionId,
  requireGatewayConfig,
  type PaymentDocument,
} from '../payments/payment.service.js';
import type { PaginationMeta } from '../../utils/api-response.js';
import { AppError } from '../../utils/app-error.js';
import type {
  CreatePromotionInput,
  MyPromotionsQuery,
  PromotionDays,
} from './promotion.validation.js';

export const PROMOTION_PLANS: Record<
  PromotionDays,
  { days: PromotionDays; amountPoisha: number; label: string }
> = {
  7: { days: 7, amountPoisha: 49_900, label: '7-day promotion' },
  30: { days: 30, amountPoisha: 149_900, label: '30-day promotion' },
};

export const FEATURED_LIMIT = 12;

export interface PromotionDocument {
  _id: ObjectId;
  listingId: ObjectId;
  sellerId: ObjectId;
  days: PromotionDays;
  amount: number; // integer poisha, from PROMOTION_PLANS
  status: 'pending' | 'paid' | 'failed';
  transactionId: string;
  gatewayResponse?: Record<string, unknown>;
  paidAt?: Date;
  expiresAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

export interface PromotionResponse {
  _id: ObjectId;
  listingId: ObjectId;
  sellerId: ObjectId;
  days: PromotionDays;
  amount: number;
  amountFormatted: string;
  status: PromotionDocument['status'];
  transactionId: string;
  paidAt: Date | null;
  expiresAt: Date | null;
  listing: {
    _id: ObjectId;
    title: string;
    status: string;
    isFeatured: boolean;
    featuredUntil: Date | null;
  } | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface CreatePromotionResult extends PromotionResponse {
  gatewayUrl: string;
}

function promotions(): Collection<PromotionDocument> {
  return getDb().collection<PromotionDocument>('promotions');
}

export async function ensurePromotionIndexes(): Promise<void> {
  await Promise.all([
    promotions().createIndex({ sellerId: 1, createdAt: -1 }),
    promotions().createIndex({ listingId: 1, createdAt: -1 }),
    promotions().createIndex({ transactionId: 1 }, { unique: true }),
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

// Featured-and-not-expired, optionally excluding one listing (its own
// extension does not consume an extra slot).
export async function countActiveFeatured(
  excludeListingId?: ObjectId,
  now: Date = new Date(),
): Promise<number> {
  const filter: Record<string, unknown> = {
    status: 'approved',
    isDeleted: false,
    isFeatured: true,
    $or: [
      { featuredUntil: { $exists: false } },
      { featuredUntil: null },
      { featuredUntil: { $gt: now } },
    ],
  };
  if (excludeListingId) filter._id = { $ne: excludeListingId };
  return getDb().collection('listings').countDocuments(filter);
}

export function isActivelyFeatured(
  listing: Pick<ListingDocument, 'isFeatured' | 'featuredUntil'>,
  now: Date = new Date(),
): boolean {
  if (!listing.isFeatured) return false;
  if (!listing.featuredUntil) return true;
  return listing.featuredUntil.getTime() > now.getTime();
}

async function buildResponses(
  docs: PromotionDocument[],
): Promise<PromotionResponse[]> {
  if (docs.length === 0) return [];
  const listingIds = [...new Set(docs.map((d) => d.listingId.toHexString()))].map(
    (hex) => new ObjectId(hex),
  );
  const listingDocs = await getDb()
    .collection<ListingDocument>('listings')
    .find({ _id: { $in: listingIds } })
    .toArray();
  const listingById = new Map(listingDocs.map((l) => [l._id.toHexString(), l]));

  return docs.map((promotion) => {
    const listing = listingById.get(promotion.listingId.toHexString());
    return {
      _id: promotion._id,
      listingId: promotion.listingId,
      sellerId: promotion.sellerId,
      days: promotion.days,
      amount: promotion.amount,
      amountFormatted: formatBdt(promotion.amount),
      status: promotion.status,
      transactionId: promotion.transactionId,
      paidAt: promotion.paidAt ?? null,
      expiresAt: promotion.expiresAt ?? null,
      listing: listing
        ? {
            _id: listing._id,
            title: listing.title,
            status: listing.status,
            isFeatured: listing.isFeatured,
            featuredUntil: listing.featuredUntil ?? null,
          }
        : null,
      createdAt: promotion.createdAt,
      updatedAt: promotion.updatedAt,
    };
  });
}

interface SellerInfo {
  name?: string;
  email?: string;
  phone?: string;
}

async function fetchSellerInfo(id: ObjectId): Promise<SellerInfo> {
  for (const name of ['users', 'user'] as const) {
    const doc = await getDb()
      .collection<SellerInfo & { _id: ObjectId }>(name)
      .findOne({ _id: id }, { projection: { name: 1, email: 1, phone: 1 } });
    if (doc) return doc;
  }
  return {};
}

export async function createPromotion(
  sellerId: string,
  input: CreatePromotionInput & { listingId: string },
): Promise<CreatePromotionResult> {
  requireGatewayConfig();
  const plan = PROMOTION_PLANS[input.days];
  const sellerOid = new ObjectId(sellerId);
  const listingOid = new ObjectId(input.listingId);

  const listing = await getDb()
    .collection<ListingDocument>('listings')
    .findOne({ _id: listingOid });
  if (!listing || listing.isDeleted) {
    throw new AppError('Listing not found', 404);
  }
  if (listing.sellerId.toHexString() !== sellerId) {
    throw new AppError('You do not own this listing', 403);
  }
  if (listing.status !== 'approved') {
    throw new AppError('Only approved listings can be promoted', 409);
  }
  if (listing.isFeatured && !listing.featuredUntil) {
    throw new AppError('This listing is already featured', 409);
  }
  const activeFeatured = await countActiveFeatured(listingOid);
  const selfActive = isActivelyFeatured(listing);
  if (activeFeatured >= FEATURED_LIMIT && !selfActive) {
    throw new AppError(
      `Featured listings limit (${FEATURED_LIMIT}) has been reached`,
      409,
    );
  }

  const now = new Date();
  const promotion: PromotionDocument = {
    _id: new ObjectId(),
    listingId: listingOid,
    sellerId: sellerOid,
    days: plan.days,
    amount: plan.amountPoisha,
    status: 'pending',
    transactionId: generateTransactionId(),
    createdAt: now,
    updatedAt: now,
  };
  await promotions().insertOne(promotion);

  const payment: PaymentDocument = {
    _id: new ObjectId(),
    orderId: promotion._id,
    promotionId: promotion._id,
    transactionId: promotion.transactionId,
    amount: plan.amountPoisha,
    method: 'sslcommerz',
    status: 'pending',
    type: 'promotion',
    buyerId: sellerOid,
    sellerId: sellerOid,
    createdAt: now,
    updatedAt: now,
  };
  try {
    await getDb().collection<PaymentDocument>('payments').insertOne(payment);
  } catch (error) {
    if (isDuplicateKeyError(error)) {
      throw new AppError('Could not create promotion session', 500);
    }
    throw error;
  }

  const sellerInfo = await fetchSellerInfo(sellerOid);
  let gatewayResponse: Record<string, unknown> | undefined;
  try {
    const response = await createGateway().init({
      total_amount: plan.amountPoisha / 100,
      currency: 'BDT',
      tran_id: promotion.transactionId,
      success_url: callbackUrl(env.PAYMENT_SUCCESS_URL, 'success'),
      fail_url: callbackUrl(env.PAYMENT_FAIL_URL, 'fail'),
      cancel_url: callbackUrl(env.PAYMENT_CANCEL_URL, 'cancel'),
      ipn_url: callbackUrl(env.PAYMENT_IPN_URL, 'ipn'),
      shipping_method: 'Courier',
      num_of_item: 1,
      product_name: listing.title.slice(0, 100),
      product_category: 'Listing promotion',
      product_profile: 'general',
      cus_name: sellerInfo.name ?? 'Grabit seller',
      cus_email: sellerInfo.email ?? '',
      cus_add1: listing.location,
      cus_city: listing.location,
      cus_state: listing.location,
      cus_postcode: '1000',
      cus_country: 'Bangladesh',
      cus_phone: sellerInfo.phone ?? '',
      ship_name: sellerInfo.name ?? 'Grabit seller',
      ship_add1: listing.location,
      ship_city: listing.location,
      ship_state: listing.location,
      ship_postcode: '1000',
      ship_country: 'Bangladesh',
      value_a: promotion._id.toHexString(),
      value_b: listingOid.toHexString(),
    });
    if (response && typeof response === 'object' && !(response instanceof Error)) {
      gatewayResponse = response as Record<string, unknown>;
    }
  } catch (error) {
    console.error('SSLCommerz promotion init failed:', error);
  }

  const gatewayUrl =
    (gatewayResponse?.GatewayPageURL as string | undefined) ??
    (gatewayResponse?.redirectGatewayURL as string | undefined) ??
    (gatewayResponse?.gatewayUrl as string | undefined);

  if (!gatewayUrl) {
    await getDb()
      .collection<PaymentDocument>('payments')
      .findOneAndUpdate(
        { _id: payment._id, status: 'pending' },
        {
          $set: {
            status: 'failed',
            updatedAt: new Date(),
            ...(gatewayResponse ? { gatewayResponse } : {}),
          },
        },
      );
    await promotions().findOneAndUpdate(
      { _id: promotion._id, status: 'pending' },
      { $set: { status: 'failed', updatedAt: new Date() } },
    );
    throw new AppError('Failed to initialize payment session', 502);
  }

  const [response] = await buildResponses([promotion]);
  return { ...(response as PromotionResponse), gatewayUrl };
}

export async function listMyPromotions(
  sellerId: string,
  query: MyPromotionsQuery,
): Promise<{ data: PromotionResponse[]; meta: PaginationMeta }> {
  const filter: Record<string, unknown> = { sellerId: new ObjectId(sellerId) };
  if (query.status) filter.status = query.status;
  const col = promotions();
  const [docs, total] = await Promise.all([
    col
      .find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .skip((query.page - 1) * query.limit)
      .limit(query.limit)
      .toArray(),
    col.countDocuments(filter),
  ]);
  return {
    data: await buildResponses(docs),
    meta: {
      page: query.page,
      limit: query.limit,
      total,
      totalPages: total === 0 ? 0 : Math.ceil(total / query.limit),
    },
  };
}

export async function getPromotion(
  id: string,
  viewer: { id: string; role: string },
): Promise<PromotionResponse> {
  if (!ObjectId.isValid(id)) throw new AppError('Promotion not found', 404);
  const promotion = await promotions().findOne({ _id: new ObjectId(id) });
  if (!promotion) throw new AppError('Promotion not found', 404);
  if (
    viewer.role !== 'admin' &&
    promotion.sellerId.toHexString() !== viewer.id
  ) {
    throw new AppError('You do not own this promotion', 403);
  }
  const [response] = await buildResponses([promotion]);
  return response as PromotionResponse;
}
