// Order lifecycle business logic (docs/07 §3.4, docs/08 §7, docs/11 §2).
// Invariants enforced here:
//  - The amount is NEVER taken from the client: it is copied from
//    `listings.price` server-side at creation and frozen in
//    `listingSnapshot`, so later edits/deletes cannot rewrite history.
//  - `buyerId` comes from the token; `sellerId` is denormalised from the
//    listing. A seller cannot buy their own listing.
//  - Order `status` and `paymentStatus` are separate fields (docs/11 §6):
//    unpaid orders can never ship, failed payments stay retryable on the
//    same order, and only an admin refund can end a paid order.
//  - A second checkout for the same buyer+listing returns the existing
//    pending order instead of creating a duplicate (partial unique index
//    below is the race-proof guarantee).

import {
  ObjectId,
  type ClientSession,
  type Collection,
  type Document,
} from 'mongodb';
import { getDb } from '../../config/db.js';
import {
  formatBdt,
  isSellerHidden,
  type ListingDocument,
} from '../listings/listing.service.js';
import {
  generateTransactionId,
  initiateGatewayRefund,
  type PaymentDocument,
} from '../payments/payment.service.js';
import { sendPaymentRefundedEmail } from '../notifications/email.service.js';
import type { PaginationMeta } from '../../utils/api-response.js';
import { AppError } from '../../utils/app-error.js';
import { runInTransaction } from '../../utils/transaction.js';
import { escapeRegExp } from '../../utils/validation.js';
import type { Role } from '../../middlewares/auth.middleware.js';
import type {
  AdminOrdersQuery,
  CancelOrderInput,
  CreateOrderInput,
  MyOrdersQuery,
  OrderPaymentStatus,
  OrderStatus,
  RefundOrderInput,
  SellerOrdersQuery,
  ShipOrderInput,
} from './order.validation.js';

export type { OrderPaymentStatus, OrderStatus };

export interface ShippingAddress {
  fullName: string;
  phone: string;
  addressLine: string;
  city: string;
  postcode: string;
  note?: string;
}

export interface ListingSnapshot {
  title: string;
  image?: string;
  price: number; // integer poisha, frozen at purchase
  condition: string;
}

export interface OrderTimeline {
  placedAt: Date;
  paidAt?: Date;
  confirmedAt?: Date;
  shippedAt?: Date;
  deliveredAt?: Date;
  cancelledAt?: Date;
  refundedAt?: Date;
}

export interface OrderDocument {
  _id: ObjectId;
  buyerId: ObjectId;
  sellerId: ObjectId;
  listingId: ObjectId;
  amount: number; // integer poisha, copied from listings.price
  status: OrderStatus;
  paymentStatus: OrderPaymentStatus;
  shippingAddress: ShippingAddress;
  listingSnapshot: ListingSnapshot;
  timeline: OrderTimeline;
  trackingNote?: string;
  cancelReason?: string;
  refundReason?: string;
  createdAt: Date;
  updatedAt: Date;
}

interface UserSummaryDocument {
  _id: ObjectId;
  name?: string;
  email?: string;
  phone?: string;
  image?: string;
  profileImage?: string;
  businessName?: string;
  sellerStatus?: string;
  ratingAvg?: number;
  ratingCount?: number;
}

export interface PartySummary {
  _id: ObjectId;
  name?: string;
  email?: string;
  phone?: string;
  profileImage?: string;
  businessName?: string;
  sellerStatus?: string;
  ratingAvg?: number;
  ratingCount?: number;
}

export interface OrderResponse {
  _id: ObjectId;
  buyerId: ObjectId;
  sellerId: ObjectId;
  listingId: ObjectId;
  amount: number;
  amountFormatted: string;
  status: OrderStatus;
  paymentStatus: OrderPaymentStatus;
  shippingAddress: ShippingAddress;
  listingSnapshot: ListingSnapshot;
  timeline: OrderTimeline;
  trackingNote?: string;
  cancelReason?: string;
  refundReason?: string;
  canReview: boolean;
  canMarkDelivered: boolean;
  canCancel: boolean;
  buyer: PartySummary | null;
  seller: PartySummary | null;
  listing: {
    _id: ObjectId;
    title: string;
    images: string[];
    price: number;
    condition: string;
    status: string;
    category: { _id: ObjectId; name: string; slug: string } | null;
  } | null;
  payment: {
    _id: ObjectId;
    transactionId: string;
    method: string;
    status: string;
    amount: number;
    createdAt: Date;
    gatewayResponse?: unknown;
  } | null;
  review: { rating: number; comment: string; createdAt?: Date } | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface Viewer {
  id: string;
  role: Role;
}

interface PaymentSummaryDocument {
  _id: ObjectId;
  orderId: ObjectId;
  transactionId: string;
  method: string;
  status: string;
  type?: string;
  amount: number;
  gatewayResponse?: unknown;
  createdAt: Date;
}

interface ReviewDocument {
  _id: ObjectId;
  orderId: ObjectId;
  rating: number;
  comment: string;
  createdAt?: Date;
}

function orders(): Collection<OrderDocument> {
  return getDb().collection<OrderDocument>('orders');
}

function listings(): Collection<ListingDocument> {
  return getDb().collection<ListingDocument>('listings');
}

export async function ensureOrderIndexes(): Promise<void> {
  const col = orders();
  await Promise.all([
    col.createIndex({ buyerId: 1, createdAt: -1 }),
    col.createIndex({ sellerId: 1, createdAt: -1 }),
    col.createIndex({ listingId: 1 }),
    col.createIndex({ status: 1, paymentStatus: 1 }),
    col.createIndex({ createdAt: -1 }),
    // At most one pending order per buyer+listing: the database-level half
    // of duplicate-order prevention (service check is the other half).
    col.createIndex(
      { buyerId: 1, listingId: 1 },
      {
        unique: true,
        partialFilterExpression: { status: 'pending' },
        name: 'one_pending_order_per_buyer_listing',
      },
    ),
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
  if (ids.length === 0) return byId;
  const db = getDb();
  const unique = [...new Map(ids.map((id) => [id.toHexString(), id])).values()];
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

function toParty(doc: UserSummaryDocument | undefined): PartySummary | null {
  if (!doc) return null;
  const party: PartySummary = { _id: doc._id };
  if (doc.name !== undefined) party.name = doc.name;
  if (doc.email !== undefined) party.email = doc.email;
  if (doc.phone !== undefined) party.phone = doc.phone;
  const profileImage = doc.profileImage ?? doc.image;
  if (profileImage !== undefined) party.profileImage = profileImage;
  if (doc.businessName !== undefined) party.businessName = doc.businessName;
  if (doc.sellerStatus !== undefined) party.sellerStatus = doc.sellerStatus;
  if (doc.ratingAvg !== undefined) party.ratingAvg = doc.ratingAvg;
  if (doc.ratingCount !== undefined) party.ratingCount = doc.ratingCount;
  return party;
}

async function buildResponses(
  docs: OrderDocument[],
  viewer: Viewer,
): Promise<OrderResponse[]> {
  if (docs.length === 0) return [];
  const db = getDb();

  const userIds = docs.flatMap((d) => [d.buyerId, d.sellerId]);
  const listingIds = [...new Set(docs.map((d) => d.listingId.toHexString()))].map(
    (hex) => new ObjectId(hex),
  );
  const orderIds = docs.map((d) => d._id);

  const [userById, listingDocs, paymentDocs, reviewDocs] = await Promise.all([
    fetchUsersByIds(userIds),
    listingIds.length
      ? listings().find({ _id: { $in: listingIds } }).toArray()
      : Promise.resolve([] as ListingDocument[]),
    db
      .collection<PaymentSummaryDocument>('payments')
      .find({ orderId: { $in: orderIds }, type: { $ne: 'refund' } })
      .sort({ createdAt: -1 })
      .toArray(),
    db
      .collection<ReviewDocument>('reviews')
      .find({ orderId: { $in: orderIds } })
      .toArray(),
  ]);

  const listingById = new Map(listingDocs.map((l) => [l._id.toHexString(), l]));
  const categoryIds = [
    ...new Set(listingDocs.map((l) => l.categoryId.toHexString())),
  ].map((hex) => new ObjectId(hex));
  const categoryDocs = categoryIds.length
    ? await db
        .collection<{ _id: ObjectId; name: string; slug: string }>('categories')
        .find({ _id: { $in: categoryIds } }, { projection: { name: 1, slug: 1 } })
        .toArray()
    : [];
  const categoryById = new Map(
    categoryDocs.map((c) => [c._id.toHexString(), c]),
  );

  // The payment that matters for display: the successful one when there is
  // one, otherwise the most recent attempt.
  const paymentByOrder = new Map<string, PaymentSummaryDocument>();
  for (const payment of paymentDocs) {
    const key = payment.orderId.toHexString();
    const existing = paymentByOrder.get(key);
    if (!existing || (existing.status !== 'paid' && payment.status === 'paid')) {
      paymentByOrder.set(key, payment);
    }
  }
  const reviewByOrder = new Map(
    reviewDocs.map((r) => [r.orderId.toHexString(), r]),
  );

  const isAdmin = viewer.role === 'admin';

  return docs.map((order) => {
    const key = order._id.toHexString();
    const listing = listingById.get(order.listingId.toHexString());
    const category = listing
      ? categoryById.get(listing.categoryId.toHexString())
      : undefined;
    const payment = paymentByOrder.get(key);
    const review = reviewByOrder.get(key);
    const isBuyer = viewer.id === order.buyerId.toHexString();
    const isSeller = viewer.id === order.sellerId.toHexString();

    const response: OrderResponse = {
      _id: order._id,
      buyerId: order.buyerId,
      sellerId: order.sellerId,
      listingId: order.listingId,
      amount: order.amount,
      amountFormatted: formatBdt(order.amount),
      status: order.status,
      paymentStatus: order.paymentStatus,
      shippingAddress: order.shippingAddress,
      listingSnapshot: order.listingSnapshot,
      timeline: order.timeline,
      canReview: isBuyer && order.status === 'delivered' && !review,
      canMarkDelivered: order.status === 'shipped' && (isBuyer || isSeller),
      canCancel:
        (isBuyer &&
          order.status === 'pending' &&
          (order.paymentStatus === 'unpaid' ||
            order.paymentStatus === 'failed')) ||
        (isAdmin &&
          !['delivered', 'cancelled', 'refunded'].includes(order.status) &&
          order.paymentStatus !== 'paid'),
      buyer: toParty(userById.get(order.buyerId.toHexString())),
      seller: toParty(userById.get(order.sellerId.toHexString())),
      listing: listing
        ? {
            _id: listing._id,
            title: listing.title,
            images: listing.images,
            price: listing.price,
            condition: listing.condition,
            status: listing.status,
            category: category
              ? { _id: category._id, name: category.name, slug: category.slug }
              : null,
          }
        : null,
      payment: payment
        ? {
            _id: payment._id,
            transactionId: payment.transactionId,
            method: payment.method,
            status: payment.status,
            amount: payment.amount,
            createdAt: payment.createdAt,
            // gatewayResponse is returned only to admins (docs/08 §7.4).
            ...(isAdmin && payment.gatewayResponse !== undefined
              ? { gatewayResponse: payment.gatewayResponse }
              : {}),
          }
        : null,
      review: review
        ? {
            rating: review.rating,
            comment: review.comment,
            ...(review.createdAt ? { createdAt: review.createdAt } : {}),
          }
        : null,
      createdAt: order.createdAt,
      updatedAt: order.updatedAt,
    };
    if (order.trackingNote !== undefined) response.trackingNote = order.trackingNote;
    if (order.cancelReason !== undefined) response.cancelReason = order.cancelReason;
    if (order.refundReason !== undefined) response.refundReason = order.refundReason;
    return response;
  });
}

function loadOrderOr404(id: string): Promise<OrderDocument | null> {
  if (!ObjectId.isValid(id)) return Promise.resolve(null);
  return orders().findOne({ _id: new ObjectId(id) });
}

async function notifyUser(
  recipientId: ObjectId,
  type: string,
  title: string,
  message: string,
  orderId: ObjectId,
): Promise<void> {
  try {
    await getDb().collection('notifications').insertOne({
      recipientId,
      type,
      title,
      message,
      link: `/dashboard/orders/${orderId.toHexString()}`,
      relatedId: orderId,
      isRead: false,
      createdAt: new Date(),
    });
  } catch (error) {
    console.error('Failed to emit order notification:', error);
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

const SORTS: Record<string, Document> = {
  newest: { createdAt: -1, _id: -1 },
  oldest: { createdAt: 1, _id: 1 },
};

async function findOrderPage(
  filter: Document,
  sort: Document,
  page: number,
  limit: number,
): Promise<{ docs: OrderDocument[]; meta: PaginationMeta }> {
  const col = orders();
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

// A dateTo bound given as a bare date (midnight UTC) means "through the end
// of that day"; an explicit time of day is honoured as-is.
function dateUpperBound(date: Date): Date {
  const end = new Date(date.getTime());
  if (
    end.getUTCHours() === 0 &&
    end.getUTCMinutes() === 0 &&
    end.getUTCSeconds() === 0 &&
    end.getUTCMilliseconds() === 0
  ) {
    end.setUTCHours(23, 59, 59, 999);
  }
  return end;
}

function searchConditions(search: string | undefined): Document[] {
  if (!search) return [];
  const conditions: Document[] = [
    { listingSnapshot: { title: { $regex: escapeRegExp(search), $options: 'i' } } },
  ];
  if (ObjectId.isValid(search)) {
    conditions.push({ _id: new ObjectId(search) });
  }
  return [{ $or: conditions }];
}

// ---------------------------------------------------------------------------
// Creation (docs/08 §7.1)
// ---------------------------------------------------------------------------

export async function createOrder(
  buyerId: string,
  input: CreateOrderInput,
): Promise<OrderResponse> {
  const buyerOid = new ObjectId(buyerId);
  const listingOid = new ObjectId(input.listingId);

  const listing = await listings().findOne({ _id: listingOid });
  if (
    !listing ||
    listing.isDeleted ||
    (await isSellerHidden(listing.sellerId))
  ) {
    throw new AppError('Listing not found', 404);
  }
  if (listing.sellerId.toHexString() === buyerId) {
    throw new AppError('You cannot buy your own listing', 403);
  }
  if (listing.status === 'sold') {
    throw new AppError('This item has just been sold', 409);
  }
  if (listing.status !== 'approved') {
    throw new AppError('Listing is not available for purchase', 409);
  }

  // Reuse an existing pending order for this buyer+listing instead of
  // creating a second one (double-click / back-button protection).
  const existing = await orders().findOne({
    buyerId: buyerOid,
    listingId: listingOid,
    status: 'pending',
  });
  if (existing && existing.amount === listing.price) {
    // The buyer may have corrected the address on this attempt.
    const updated = await orders().findOneAndUpdate(
      { _id: existing._id, status: 'pending', paymentStatus: { $ne: 'paid' } },
      { $set: { shippingAddress: input.shippingAddress, updatedAt: new Date() } },
      { returnDocument: 'after' },
    );
    const [response] = await buildResponses([updated ?? existing], {
      id: buyerId,
      role: 'user',
    });
    return response as OrderResponse;
  }
  if (existing) {
    // The price changed since that attempt: never charge the old one. A late
    // payment against the cancelled order is held for reconciliation.
    const cancelledAt = new Date();
    await orders().updateOne(
      { _id: existing._id, status: 'pending', paymentStatus: { $ne: 'paid' } },
      {
        $set: {
          status: 'cancelled',
          cancelReason: 'The listing price changed before payment',
          'timeline.cancelledAt': cancelledAt,
          updatedAt: cancelledAt,
        },
      },
    );
  }

  const now = new Date();
  const document: OrderDocument = {
    _id: new ObjectId(),
    buyerId: buyerOid,
    sellerId: listing.sellerId,
    // Amount copied from the database listing — never from the request.
    amount: listing.price,
    listingId: listingOid,
    status: 'pending',
    // Separate from `status`: stays unpaid until a payment is verified;
    // a failed attempt moves this to 'failed' while status stays pending.
    paymentStatus: 'unpaid',
    shippingAddress: input.shippingAddress,
    listingSnapshot: {
      title: listing.title,
      ...(listing.images[0] ? { image: listing.images[0] } : {}),
      price: listing.price,
      condition: listing.condition,
    },
    timeline: { placedAt: now },
    createdAt: now,
    updatedAt: now,
  };

  try {
    await orders().insertOne(document);
  } catch (error) {
    if (!isDuplicateKeyError(error)) throw error;
    // Lost the race against a concurrent checkout for the same
    // buyer+listing: return the winner's pending order.
    const raced = await orders().findOne({
      buyerId: buyerOid,
      listingId: listingOid,
      status: 'pending',
    });
    if (!raced) throw error;
    const [response] = await buildResponses([raced], { id: buyerId, role: 'user' });
    return response as OrderResponse;
  }

  const [response] = await buildResponses([document], { id: buyerId, role: 'user' });
  return response as OrderResponse;
}

// ---------------------------------------------------------------------------
// Lists (docs/08 §7.2, §7.3, §7.9)
// ---------------------------------------------------------------------------

export async function listMyOrders(
  buyerId: string,
  query: MyOrdersQuery,
): Promise<{ data: OrderResponse[]; meta: PaginationMeta }> {
  const conditions: Document[] = [{ buyerId: new ObjectId(buyerId) }];
  if (query.status) conditions.push({ status: query.status });
  if (query.paymentStatus) conditions.push({ paymentStatus: query.paymentStatus });
  conditions.push(...searchConditions(query.search));

  if (query.hasReview !== undefined) {
    const reviews = await getDb()
      .collection<{ orderId: ObjectId }>('reviews')
      .find({ reviewerId: new ObjectId(buyerId) }, { projection: { orderId: 1 } })
      .toArray()
      .catch(() => [] as { orderId: ObjectId }[]);
    const reviewedIds = reviews.map((r) => r.orderId);
    conditions.push(
      query.hasReview
        ? { _id: { $in: reviewedIds } }
        : { _id: { $nin: reviewedIds } },
    );
  }

  const { docs, meta } = await findOrderPage(
    { $and: conditions },
    SORTS[query.sort] as Document,
    query.page,
    query.limit,
  );
  return {
    data: await buildResponses(docs, { id: buyerId, role: 'user' }),
    meta,
  };
}

export interface SellerOrderSummary {
  totalRevenue: number;
  pendingShipments: number;
  deliveredCount: number;
}

export async function listSellerOrders(
  sellerId: string,
  query: SellerOrdersQuery,
): Promise<{
  data: OrderResponse[];
  meta: PaginationMeta;
  summary: SellerOrderSummary;
}> {
  const conditions: Document[] = [{ sellerId: new ObjectId(sellerId) }];
  if (query.status) conditions.push({ status: query.status });
  if (query.paymentStatus) conditions.push({ paymentStatus: query.paymentStatus });
  conditions.push(...searchConditions(query.search));
  const filter = { $and: conditions };

  const [grouped, page] = await Promise.all([
    orders()
      .aggregate<{ _id: { status: string; paymentStatus: string }; count: number; amount: number }>([
        { $match: filter },
        {
          $group: {
            _id: { status: '$status', paymentStatus: '$paymentStatus' },
            count: { $sum: 1 },
            amount: { $sum: '$amount' },
          },
        },
      ])
      .toArray(),
    findOrderPage(filter, SORTS[query.sort] as Document, query.page, query.limit),
  ]);

  const summary: SellerOrderSummary = {
    totalRevenue: 0,
    pendingShipments: 0,
    deliveredCount: 0,
  };
  for (const row of grouped) {
    if (row._id.paymentStatus === 'paid') summary.totalRevenue += row.amount;
    if (row._id.status === 'confirmed') summary.pendingShipments += row.count;
    if (row._id.status === 'delivered') summary.deliveredCount += row.count;
  }

  return {
    data: await buildResponses(page.docs, { id: sellerId, role: 'seller' }),
    meta: page.meta,
    summary,
  };
}

export interface AdminOrderSummary {
  totalValue: number;
  countByStatus: Record<string, number>;
}

export async function listAdminOrders(
  query: AdminOrdersQuery,
): Promise<{
  data: OrderResponse[];
  meta: PaginationMeta;
  summary: AdminOrderSummary;
}> {
  const conditions: Document[] = [];
  if (query.status) conditions.push({ status: query.status });
  if (query.paymentStatus) conditions.push({ paymentStatus: query.paymentStatus });
  if (query.buyerId) conditions.push({ buyerId: new ObjectId(query.buyerId) });
  if (query.sellerId) conditions.push({ sellerId: new ObjectId(query.sellerId) });
  if (query.dateFrom || query.dateTo) {
    const createdAt: Document = {};
    if (query.dateFrom) createdAt.$gte = query.dateFrom;
    if (query.dateTo) createdAt.$lte = dateUpperBound(query.dateTo);
    conditions.push({ createdAt });
  }
  if (query.search) {
    const orConditions: Document[] = [
      {
        listingSnapshot: {
          title: { $regex: escapeRegExp(query.search), $options: 'i' },
        },
      },
    ];
    if (ObjectId.isValid(query.search)) {
      orConditions.push({ _id: new ObjectId(query.search) });
    }
    const matchedUsers = await (async () => {
      const db = getDb();
      const ids = new Map<string, ObjectId>();
      const regex = escapeRegExp(query.search as string);
      for (const name of ['users', 'user'] as const) {
        const found = await db
          .collection<UserSummaryDocument>(name)
          .find(
            {
              $or: [
                { name: { $regex: regex, $options: 'i' } },
                { email: { $regex: regex, $options: 'i' } },
              ],
            },
            { projection: { _id: 1 } },
          )
          .toArray();
        for (const doc of found) ids.set(doc._id.toHexString(), doc._id);
      }
      return [...ids.values()];
    })();
    if (matchedUsers.length > 0) {
      orConditions.push({ buyerId: { $in: matchedUsers } });
      orConditions.push({ sellerId: { $in: matchedUsers } });
    }
    conditions.push({ $or: orConditions });
  }

  const filter = conditions.length ? { $and: conditions } : {};
  const [grouped, page] = await Promise.all([
    orders()
      .aggregate<{ _id: { status: string; paymentStatus: string }; count: number; amount: number }>([
        { $match: filter },
        {
          $group: {
            _id: { status: '$status', paymentStatus: '$paymentStatus' },
            count: { $sum: 1 },
            amount: { $sum: '$amount' },
          },
        },
      ])
      .toArray(),
    findOrderPage(filter, SORTS[query.sort] as Document, query.page, query.limit),
  ]);

  const summary: AdminOrderSummary = { totalValue: 0, countByStatus: {} };
  for (const row of grouped) {
    summary.countByStatus[row._id.status] =
      (summary.countByStatus[row._id.status] ?? 0) + row.count;
    if (row._id.paymentStatus === 'paid') summary.totalValue += row.amount;
  }

  return {
    data: await buildResponses(page.docs, { id: 'admin', role: 'admin' }),
    meta: page.meta,
    summary,
  };
}

// ---------------------------------------------------------------------------
// Detail + lifecycle transitions (docs/08 §7.4–§7.8)
// ---------------------------------------------------------------------------

export async function getOrderById(
  id: string,
  viewer: Viewer,
): Promise<OrderResponse> {
  const order = await loadOrderOr404(id);
  if (!order) throw new AppError('Order not found', 404);
  const isParty =
    viewer.id === order.buyerId.toHexString() ||
    viewer.id === order.sellerId.toHexString() ||
    viewer.role === 'admin';
  if (!isParty) throw new AppError('You do not have access to this order', 403);
  const [response] = await buildResponses([order], viewer);
  return response as OrderResponse;
}

function staleOrder(): AppError {
  return new AppError(
    'This order changed while you were working on it. Reload and try again.',
    409,
  );
}

export async function shipOrder(
  id: string,
  sellerId: string,
  input: ShipOrderInput,
): Promise<OrderResponse> {
  const order = await loadOrderOr404(id);
  if (!order) throw new AppError('Order not found', 404);
  if (order.sellerId.toHexString() !== sellerId) {
    throw new AppError('You do not own this order', 403);
  }
  if (order.status !== 'confirmed' || order.paymentStatus !== 'paid') {
    throw new AppError(
      'Only confirmed, paid orders can be shipped',
      409,
    );
  }

  const now = new Date();
  const setFields: Document = {
    status: 'shipped',
    updatedAt: now,
    'timeline.shippedAt': now,
  };
  if (input.trackingNote !== undefined) setFields.trackingNote = input.trackingNote;

  const updated = await orders().findOneAndUpdate(
    {
      _id: order._id,
      sellerId: order.sellerId,
      status: 'confirmed',
      paymentStatus: 'paid',
    },
    { $set: setFields },
    { returnDocument: 'after' },
  );
  if (!updated) throw staleOrder();

  await notifyUser(
    order.buyerId,
    'order_shipped',
    'Order shipped',
    `Your order for "${order.listingSnapshot.title}" has been shipped.`,
    order._id,
  );

  const [response] = await buildResponses([updated], { id: sellerId, role: 'seller' });
  return response as OrderResponse;
}

export async function deliverOrder(
  id: string,
  viewer: Viewer,
): Promise<OrderResponse> {
  const order = await loadOrderOr404(id);
  if (!order) throw new AppError('Order not found', 404);
  const isParty =
    viewer.id === order.buyerId.toHexString() ||
    viewer.id === order.sellerId.toHexString();
  if (!isParty) throw new AppError('You do not have access to this order', 403);
  if (order.status !== 'shipped') {
    throw new AppError('Only shipped orders can be marked delivered', 409);
  }

  const now = new Date();
  const updated = await orders().findOneAndUpdate(
    { _id: order._id, status: 'shipped' },
    {
      $set: {
        status: 'delivered',
        updatedAt: now,
        'timeline.deliveredAt': now,
      },
    },
    { returnDocument: 'after' },
  );
  if (!updated) throw staleOrder();

  const otherParty =
    viewer.id === order.buyerId.toHexString() ? order.sellerId : order.buyerId;
  await notifyUser(
    otherParty,
    'order_delivered',
    'Order delivered',
    `The order for "${order.listingSnapshot.title}" has been marked delivered.`,
    order._id,
  );

  const [response] = await buildResponses([updated], viewer);
  return response as OrderResponse;
}

const TERMINAL_ORDER_STATUSES: readonly OrderStatus[] = [
  'cancelled',
  'refunded',
  'delivered',
];

export async function cancelOrder(
  id: string,
  viewer: Viewer,
  input: CancelOrderInput,
): Promise<OrderResponse> {
  const order = await loadOrderOr404(id);
  if (!order) throw new AppError('Order not found', 404);

  const isBuyer = viewer.id === order.buyerId.toHexString();
  const isAdmin = viewer.role === 'admin';

  if (viewer.role === 'seller' && !isBuyer) {
    // Sellers acting as the seller of this order cannot cancel it at all;
    // sellers acting as a buyer keep the buyer rule below.
    if (viewer.id === order.sellerId.toHexString()) {
      throw new AppError('Sellers cannot cancel orders', 403);
    }
  }

  if (!isBuyer && !isAdmin) {
    throw new AppError('You do not have access to this order', 403);
  }

  if (TERMINAL_ORDER_STATUSES.includes(order.status)) {
    throw new AppError(`Order is already ${order.status}`, 409);
  }

  if (isBuyer && !isAdmin) {
    if (order.paymentStatus === 'paid') {
      throw new AppError(
        'Paid orders cannot be cancelled. Contact support for a refund.',
        403,
      );
    }
    if (order.status !== 'pending') {
      throw new AppError('Only pending orders can be cancelled', 409);
    }
  } else if (isAdmin && order.paymentStatus === 'paid') {
    // A paid order ends only through a refund, never a plain cancel —
    // otherwise money is taken with no record of its return.
    throw new AppError(
      'Paid orders must be refunded instead of cancelled',
      409,
    );
  }

  const now = new Date();
  const setFields: Document = {
    status: 'cancelled',
    updatedAt: now,
    'timeline.cancelledAt': now,
  };
  if (input.reason !== undefined) setFields.cancelReason = input.reason;

  const updated = await orders().findOneAndUpdate(
    { _id: order._id, status: order.status, paymentStatus: order.paymentStatus },
    { $set: setFields },
    { returnDocument: 'after' },
  );
  if (!updated) throw staleOrder();

  const otherParty = isBuyer ? order.sellerId : order.buyerId;
  if (!isAdmin || viewer.id !== otherParty.toHexString()) {
    await notifyUser(
      otherParty,
      'order_cancelled',
      'Order cancelled',
      `The order for "${order.listingSnapshot.title}" has been cancelled.`,
      order._id,
    );
  }

  const [response] = await buildResponses([updated], viewer);
  return response as OrderResponse;
}

interface PaidPaymentDocument {
  _id: ObjectId;
  orderId: ObjectId;
  transactionId: string;
  amount: number;
  method: string;
  status: string;
  type?: string;
  gatewayResponse?: Record<string, unknown>;
  bankTranId?: string;
}

export async function refundOrder(
  id: string,
  input: RefundOrderInput,
): Promise<OrderResponse> {
  const order = await loadOrderOr404(id);
  if (!order) throw new AppError('Order not found', 404);
  if (order.paymentStatus !== 'paid' || order.status === 'refunded') {
    throw new AppError('Only a paid order can be refunded', 409);
  }

  const paidPayment = await getDb()
    .collection<PaidPaymentDocument>('payments')
    .findOne({
      orderId: order._id,
      type: { $ne: 'refund' },
      status: 'paid',
    });
  if (!paidPayment) {
    throw new AppError('No paid payment found for this order', 409);
  }

  // Money goes back through the gateway when the original authorization
  // is identifiable; otherwise the refund is recorded manually (docs/11 §7).
  const refundTransactionId = generateTransactionId();
  const bankTranId =
    paidPayment.bankTranId ??
    (typeof paidPayment.gatewayResponse?.bank_tran_id === 'string'
      ? paidPayment.gatewayResponse.bank_tran_id
      : undefined);
  let gatewayRefundResponse: Record<string, unknown> | undefined;
  if (bankTranId) {
    gatewayRefundResponse = await initiateGatewayRefund({
      amountPoisha: order.amount,
      bankTranId,
      refeId: refundTransactionId,
      remarks: input.reason,
    });
  }

  const now = new Date();
  const updated = await runInTransaction(async (session) => {
    const opts = session ? { session } : {};
    const payments = getDb().collection<PaidPaymentDocument>('payments');

    const flipped = await payments.findOneAndUpdate(
      { _id: paidPayment._id, status: 'paid' },
      { $set: { status: 'refunded', updatedAt: now } as Document },
      { returnDocument: 'after', ...opts },
    );
    if (!flipped) {
      throw new AppError('This payment has already been refunded', 409);
    }

    const refundRow: PaymentDocument = {
      _id: new ObjectId(),
      orderId: order._id,
      transactionId: refundTransactionId,
      amount: order.amount,
      method: paidPayment.method,
      status: 'refunded',
      type: 'refund',
      buyerId: order.buyerId,
      sellerId: order.sellerId,
      ...(bankTranId ? { bankTranId } : {}),
      gatewayResponse: gatewayRefundResponse ?? {
        manual: true,
        reason: input.reason,
      },
      createdAt: now,
      updatedAt: now,
    };
    await getDb().collection<PaymentDocument>('payments').insertOne(refundRow, opts);

    const updatedOrder = await orders().findOneAndUpdate(
      {
        _id: order._id,
        paymentStatus: 'paid',
        status: order.status,
      },
      {
        $set: {
          status: 'refunded',
          paymentStatus: 'refunded',
          refundReason: input.reason,
          updatedAt: now,
          'timeline.refundedAt': now,
        },
      },
      { returnDocument: 'after', ...opts },
    );
    if (!updatedOrder) throw staleOrder();

    // Release the listing so it can sell again (docs/08 §7.8).
    await listings().findOneAndUpdate(
      { _id: order.listingId, status: 'sold', isDeleted: false },
      { $set: { status: 'approved', updatedAt: now } },
      { ...opts },
    );

    return updatedOrder;
  });

  await notifyUser(
    order.buyerId,
    'payment_refunded',
    'Payment refunded',
    `Your payment for "${order.listingSnapshot.title}" has been refunded. Reason: ${input.reason}`,
    order._id,
  );
  await notifyUser(
    order.sellerId,
    'payment_refunded',
    'Order refunded',
    `The order for "${order.listingSnapshot.title}" has been refunded. Reason: ${input.reason}`,
    order._id,
  );
  await sendPaymentRefundedEmail(order.buyerId, {
    orderId: order._id,
    listingTitle: order.listingSnapshot.title,
    amountPoisha: order.amount,
    reason: input.reason,
  });

  const [response] = await buildResponses([updated], { id: 'admin', role: 'admin' });
  return response as OrderResponse;
}
