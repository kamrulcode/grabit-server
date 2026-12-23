// Payment business logic (docs/07 §3.5, docs/08 §8, docs/11).
// Invariants enforced here:
//  - The charge amount is read from `orders.amount` (itself copied from
//    `listings.price`); a client-supplied amount is stripped/ignored.
//  - A `pending` payments row with a server-generated unique
//    `transactionId` exists before the gateway redirect, so every callback
//    has a row to match and replays are idempotent.
//  - ONLY the gateway's own validation-API response may mark a payment
//    paid — never the callback body. Signature (when the gateway sends
//    one) is checked first, then the validation API is called, then the
//    verified amount is compared against the database amount.
//  - Settlement (payment paid + order confirmed + listing sold) happens in
//    one transaction guarded by conditional updates, so concurrent
//    browser-callback/IPN races settle exactly once.
//  - `status`/`paymentStatus` are separate fields on the order; a failed
//    payment leaves the order `pending` so the buyer can retry payment on
//    the same order with a new transactionId.

// Vercel type-checks only the files reachable from the entry point, not the
// whole of tsconfig "include", so the package's typings are referenced here.
/// <reference path="../../types/sslcommerz-lts.d.ts" />

import { createHash, randomBytes } from 'node:crypto';
import { ObjectId, type Collection, type Document } from 'mongodb';
import SSLCommerzPayment from 'sslcommerz-lts';
import { getDb } from '../../config/db.js';
import { env } from '../../config/env.js';
import {
  formatBdt,
  isSellerHidden,
  type ListingDocument,
} from '../listings/listing.service.js';
import type { OrderDocument } from '../orders/order.service.js';
import type { PromotionDocument } from '../promotions/promotion.service.js';
import {
  sendOrderPlacedEmail,
  sendPaymentSuccessEmail,
  sendPromotionActivatedEmail,
} from '../notifications/email.service.js';
import type { PaginationMeta } from '../../utils/api-response.js';
import { AppError } from '../../utils/app-error.js';
import { runInTransaction } from '../../utils/transaction.js';
import { escapeRegExp } from '../../utils/validation.js';
import type { ListPaymentsQuery } from './payment.validation.js';

export interface PaymentDocument {
  _id: ObjectId;
  // For type:'promotion' rows this holds the promotion id (no order
  // exists); `promotionId` denormalises the same reference explicitly.
  orderId: ObjectId;
  promotionId?: ObjectId;
  transactionId: string; // GRB-YYYYMMDD-XXXXXXXX, unique — the idempotency key
  amount: number; // integer poisha, copied from orders.amount
  method: string; // 'sslcommerz'
  status: 'pending' | 'paid' | 'failed' | 'refunded';
  type: 'payment' | 'refund' | 'promotion';
  gatewayResponse?: Record<string, unknown>;
  bankTranId?: string;
  // The gateway confirmed the money but nothing could be settled with it:
  // an admin has to return it from the gateway's merchant panel.
  needsReconciliation?: boolean;
  buyerId?: ObjectId; // denormalised for the admin ledger (docs/07 §3.5)
  sellerId?: ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

export interface GatewayCallback {
  tranId?: string;
  valId?: string;
  verifySign?: string;
  verifyKey?: string;
  body: Record<string, unknown>;
}

export type SettleOutcome =
  | 'paid'
  | 'already_paid'
  | 'failed'
  | 'amount_mismatch'
  | 'order_conflict'
  | 'cancelled';

export interface SettleResult {
  outcome: SettleOutcome;
  orderId: string;
  promotionId?: string;
  transactionId: string;
  paymentStatus: string;
  orderStatus: string;
  alreadyProcessed: boolean;
}

function payments(): Collection<PaymentDocument> {
  return getDb().collection<PaymentDocument>('payments');
}

export async function ensurePaymentIndexes(): Promise<void> {
  const col = payments();
  await Promise.all([
    col.createIndex({ transactionId: 1 }, { unique: true }),
    col.createIndex({ orderId: 1 }),
    col.createIndex({ status: 1, createdAt: -1 }),
    col.createIndex({ createdAt: -1 }),
    col.createIndex({ buyerId: 1 }),
    col.createIndex({ sellerId: 1 }),
  ]);
}

// GRB-YYYYMMDD-XXXXXXXX — date-prefixed for ledger readability, random
// suffix (CSPRNG) so volume cannot be inferred; uniqueness is enforced by
// the index above and retried on the rare collision at insert time.
export function generateTransactionId(): string {
  const now = new Date();
  const yyyy = now.getUTCFullYear();
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(now.getUTCDate()).padStart(2, '0');
  const suffix = randomBytes(4).toString('hex').toUpperCase();
  return `GRB-${yyyy}${mm}${dd}-${suffix}`;
}

function isDuplicateKeyError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 11000
  );
}

interface GatewayConfig {
  storeId?: string;
  storePassword?: string;
  isLive: boolean;
}

function gatewayConfig(): GatewayConfig {
  return {
    storeId: env.SSLCOMMERZ_STORE_ID,
    storePassword: env.SSLCOMMERZ_STORE_PASSWORD,
    isLive: env.SSLCOMMERZ_IS_LIVE === true,
  };
}

// A fresh client per call so the library's prototype (and tests stubbing
// it) is honoured; the class itself is stateless beyond credentials.
export function createGateway() {
  const { storeId, storePassword, isLive } = gatewayConfig();
  return new SSLCommerzPayment(storeId ?? '', storePassword ?? '', isLive);
}

export function requireGatewayConfig(): GatewayConfig {
  const config = gatewayConfig();
  if (!config.storeId || !config.storePassword) {
    throw new AppError('Payment gateway is not configured', 503);
  }
  return config;
}

export function callbackUrl(envUrl: string | undefined, path: string): string {
  if (envUrl) return envUrl;
  // Dev/test fallback; production sets PAYMENT_*_URL to the public API URLs.
  return `http://localhost:${env.PORT}/api/v1/payments/${path}`;
}

export function parseGatewayCallback(
  body: Record<string, unknown> | undefined,
): GatewayCallback {
  const raw = body ?? {};
  const asString = (...keys: string[]): string | undefined => {
    for (const key of keys) {
      const value = raw[key];
      if (value !== undefined && value !== null && value !== '') {
        return String(value);
      }
    }
    return undefined;
  };
  return {
    tranId: asString('tran_id', 'transactionId', 'tranId'),
    valId: asString('val_id', 'validationId', 'valId'),
    verifySign: asString('verify_sign', 'verifySign'),
    verifyKey: asString('verify_key', 'verifyKey'),
    body: raw,
  };
}

// SSLCommerz signature, as in its official libraries: the fields named in
// verify_key plus store_passwd=md5(password), sorted by name, joined as
// key=value&..., then md5. Only enforced when the gateway actually sends a
// signature; the validation-API call below remains the authoritative check
// either way.
function hasValidSignature(callback: GatewayCallback): boolean {
  if (!callback.verifySign) return true;
  const { storePassword } = gatewayConfig();
  if (!storePassword) {
    console.warn(
      'Payment callback carries a signature but no store password is configured; relying on validation API.',
    );
    return true;
  }
  const md5 = (value: string) =>
    createHash('md5').update(value).digest('hex');
  const fields = new Map<string, string>();
  for (const name of (callback.verifyKey ?? '').split(',')) {
    const key = name.trim();
    if (key) fields.set(key, String(callback.body[key] ?? ''));
  }
  fields.set('store_passwd', md5(storePassword));
  const signed = [...fields.keys()]
    .sort()
    .map((key) => `${key}=${fields.get(key)}`)
    .join('&');
  return md5(signed) === callback.verifySign.toLowerCase();
}

function verifiedAmountMatches(
  validation: Record<string, unknown>,
  expectedPoisha: number,
): boolean {
  const currencyOk =
    validation.currency === undefined ||
    String(validation.currency).toUpperCase() === 'BDT';
  return (
    currencyOk &&
    Math.round(Number(validation.amount) * 100) === expectedPoisha
  );
}

async function notifyUser(
  recipientId: ObjectId,
  type: string,
  title: string,
  message: string,
  orderId: ObjectId,
  link?: string,
): Promise<void> {
  try {
    await getDb().collection('notifications').insertOne({
      recipientId,
      type,
      title,
      message,
      link: link ?? `/dashboard/orders/${orderId.toHexString()}`,
      relatedId: orderId,
      isRead: false,
      createdAt: new Date(),
    });
  } catch (error) {
    console.error('Failed to emit payment notification:', error);
  }
}

async function loadPaymentByTransactionId(
  transactionId: string,
): Promise<PaymentDocument | null> {
  return payments().findOne({
    transactionId,
    type: { $in: ['payment', 'promotion'] },
  });
}

async function loadOrder(orderId: ObjectId): Promise<OrderDocument | null> {
  return getDb().collection<OrderDocument>('orders').findOne({ _id: orderId });
}

// ---------------------------------------------------------------------------
// Session init (docs/08 §8.1)
// ---------------------------------------------------------------------------

export interface InitSessionResult {
  gatewayUrl: string;
  transactionId: string;
}

interface BuyerInfo {
  name?: string;
  email?: string;
}

async function fetchBuyerInfo(id: ObjectId): Promise<BuyerInfo> {
  const db = getDb();
  for (const name of ['users', 'user'] as const) {
    const doc = await db
      .collection<BuyerInfo & { _id: ObjectId }>(name)
      .findOne({ _id: id }, { projection: { name: 1, email: 1 } });
    if (doc) return doc;
  }
  return {};
}

export async function initPaymentSession(
  buyerId: string,
  orderId: string,
): Promise<InitSessionResult> {
  requireGatewayConfig();

  const order = await getDb()
    .collection<OrderDocument>('orders')
    .findOne({ _id: new ObjectId(orderId) });
  if (!order) throw new AppError('Order not found', 404);
  if (order.buyerId.toHexString() !== buyerId) {
    throw new AppError('You do not own this order', 403);
  }
  if (order.status === 'cancelled' || order.status === 'refunded') {
    throw new AppError('This order can no longer be paid', 409);
  }
  if (order.paymentStatus === 'paid' || order.status !== 'pending') {
    throw new AppError('This order has already been paid', 409);
  }

  const alreadyPaid = await payments().findOne({
    orderId: order._id,
    type: 'payment',
    status: 'paid',
  });
  if (alreadyPaid) {
    throw new AppError('This order has already been paid', 409);
  }

  const listing = await getDb()
    .collection<ListingDocument>('listings')
    .findOne({ _id: order.listingId });
  if (
    !listing ||
    listing.isDeleted ||
    listing.status !== 'approved' ||
    (await isSellerHidden(listing.sellerId))
  ) {
    // Sold (possibly to another buyer with their own pending order),
    // withdrawn, or the seller was banned/suspended while this sat unpaid.
    throw new AppError(
      listing?.status === 'sold'
        ? 'This item has just been sold'
        : 'This listing is no longer available for purchase',
      409,
    );
  }

  const buyer = await fetchBuyerInfo(order.buyerId);
  let productCategory = 'General';
  const category = await getDb()
    .collection<{ _id: ObjectId; name: string }>('categories')
    .findOne(
      { _id: listing.categoryId },
      { projection: { name: 1 } },
    );
  if (category?.name) productCategory = category.name;

  // The pending row is written BEFORE the gateway call so a callback
  // always has a row to match and an abandoned attempt stays visible.
  const now = new Date();
  let payment: PaymentDocument | null = null;
  for (let attempt = 0; attempt < 5 && !payment; attempt += 1) {
    const candidate: PaymentDocument = {
      _id: new ObjectId(),
      orderId: order._id,
      transactionId: generateTransactionId(),
      amount: order.amount, // from the database, never the request
      method: 'sslcommerz',
      status: 'pending',
      type: 'payment',
      buyerId: order.buyerId,
      sellerId: order.sellerId,
      createdAt: now,
      updatedAt: now,
    };
    try {
      await payments().insertOne(candidate);
      payment = candidate;
    } catch (error) {
      if (!isDuplicateKeyError(error)) throw error;
    }
  }
  if (!payment) throw new AppError('Could not create payment session', 500);

  const shipping = order.shippingAddress;
  let gatewayResponse: Record<string, unknown> | undefined;
  try {
    const response = await createGateway().init({
      total_amount: order.amount / 100,
      currency: 'BDT',
      tran_id: payment.transactionId,
      success_url: callbackUrl(env.PAYMENT_SUCCESS_URL, 'success'),
      fail_url: callbackUrl(env.PAYMENT_FAIL_URL, 'fail'),
      cancel_url: callbackUrl(env.PAYMENT_CANCEL_URL, 'cancel'),
      ipn_url: callbackUrl(env.PAYMENT_IPN_URL, 'ipn'),
      shipping_method: 'Courier',
      num_of_item: 1,
      product_name: order.listingSnapshot.title.slice(0, 100),
      product_category: productCategory,
      product_profile: 'general',
      cus_name: buyer.name ?? shipping.fullName,
      cus_email: buyer.email ?? '',
      cus_add1: shipping.addressLine,
      cus_city: shipping.city,
      cus_state: shipping.city,
      cus_postcode: shipping.postcode,
      cus_country: 'Bangladesh',
      cus_phone: shipping.phone,
      ship_name: shipping.fullName,
      ship_add1: shipping.addressLine,
      ship_city: shipping.city,
      ship_state: shipping.city,
      ship_postcode: shipping.postcode,
      ship_country: 'Bangladesh',
      value_a: order._id.toHexString(),
      value_b: order.buyerId.toHexString(),
    });
    if (response && typeof response === 'object' && !(response instanceof Error)) {
      gatewayResponse = response as Record<string, unknown>;
    }
  } catch (error) {
    console.error('SSLCommerz session init failed:', error);
  }

  const gatewayUrl =
    (gatewayResponse?.GatewayPageURL as string | undefined) ??
    (gatewayResponse?.redirectGatewayURL as string | undefined) ??
    (gatewayResponse?.gatewayUrl as string | undefined);

  if (!gatewayUrl) {
    // Gateway init failed: the payment row records the failure and the
    // order stays pending/failed-payment so the buyer can retry init.
    await payments().findOneAndUpdate(
      { _id: payment._id, status: 'pending' },
      {
        $set: {
          status: 'failed',
          updatedAt: new Date(),
          ...(gatewayResponse ? { gatewayResponse } : {}),
        } as Document,
      },
    );
    await getDb()
      .collection<OrderDocument>('orders')
      .findOneAndUpdate(
        { _id: order._id, status: 'pending', paymentStatus: { $ne: 'paid' } },
        { $set: { paymentStatus: 'failed', updatedAt: new Date() } },
      );
    throw new AppError('Failed to initialize payment session', 502);
  }

  return { gatewayUrl, transactionId: payment.transactionId };
}

// ---------------------------------------------------------------------------
// Server-side verification + settlement (docs/08 §8.2, docs/11 §3)
// ---------------------------------------------------------------------------

async function markPaymentFailed(
  payment: PaymentDocument,
  order: OrderDocument,
  gatewayResponse: Record<string, unknown>,
): Promise<void> {
  const now = new Date();
  await payments().findOneAndUpdate(
    { _id: payment._id, status: 'pending' },
    { $set: { status: 'failed', gatewayResponse, updatedAt: now } as Document },
  );
  if (order.status === 'pending' && order.paymentStatus !== 'paid') {
    await getDb()
      .collection<OrderDocument>('orders')
      .findOneAndUpdate(
        {
          _id: order._id,
          status: 'pending',
          paymentStatus: { $ne: 'paid' },
        },
        { $set: { paymentStatus: 'failed', updatedAt: now } },
      );
  }
}

function baseResult(
  outcome: SettleOutcome,
  payment: PaymentDocument,
  order: OrderDocument,
): SettleResult {
  return {
    outcome,
    orderId: order._id.toHexString(),
    transactionId: payment.transactionId,
    paymentStatus: order.paymentStatus,
    orderStatus: order.status,
    alreadyProcessed: outcome === 'already_paid',
  };
}

// Records gateway-confirmed money that could not be settled. Returns false
// when a concurrent delivery already settled the payment.
async function holdForReconciliation(
  payment: PaymentDocument,
  validation: Record<string, unknown>,
): Promise<boolean> {
  const held = await payments().findOneAndUpdate(
    { _id: payment._id, status: { $in: ['pending', 'failed'] } },
    {
      $set: {
        gatewayResponse: validation,
        needsReconciliation: true,
        updatedAt: new Date(),
      } as Document,
    },
  );
  return held !== null;
}

// The gateway library builds the validation URL by string concatenation, so
// an unchecked val_id could append its own store credentials and cut ours off.
const VALIDATION_ID_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;

// Step 2 shared by order and promotion settlement: call the gateway's
// own validation API. Its response is the only input allowed to advance
// a payment to paid.
async function fetchGatewayValidation(
  payment: PaymentDocument,
  callback: GatewayCallback,
): Promise<Record<string, unknown>> {
  if (!callback.valId || !VALIDATION_ID_PATTERN.test(callback.valId)) {
    throw new AppError('Missing or invalid payment validation id', 400);
  }
  try {
    const response = await createGateway().validate({ val_id: callback.valId });
    if (!response || typeof response !== 'object' || response instanceof Error) {
      throw new Error('Empty validation response');
    }
    return response as Record<string, unknown>;
  } catch (error) {
    if (error instanceof AppError) throw error;
    console.error(
      `Payment validation unavailable for transaction ${payment.transactionId}:`,
      error,
    );
    throw new AppError('Payment verification unavailable', 502);
  }
}

export async function verifyAndSettlePayment(
  callback: GatewayCallback,
): Promise<SettleResult> {
  if (!callback.tranId) {
    throw new AppError('Missing transaction id', 400);
  }
  const payment = await loadPaymentByTransactionId(callback.tranId);
  if (!payment) throw new AppError('Payment transaction not found', 404);
  // Promotion payments settle against a promotion, not an order — same
  // signature/validation/amount gate, different effect (feature listing).
  if (payment.type === 'promotion') {
    return settlePromotionPayment(payment, callback);
  }
  const order = await loadOrder(payment.orderId);
  if (!order) {
    console.error(
      `Payment ${payment.transactionId} references missing order ${payment.orderId.toHexString()}`,
    );
    throw new AppError('Order for this payment was not found', 409);
  }

  // 1 — Signature. A forged callback dies here, before any gateway call
  // or write. (Callbacks without a signature still must pass step 2.)
  if (!hasValidSignature(callback)) {
    console.error(
      `Invalid payment signature for transaction ${payment.transactionId}; rejected without writes.`,
    );
    throw new AppError('Invalid payment signature', 400);
  }

  // 4 (early) — Replay of an already-settled transaction: succeed without
  // writing again. This is what makes browser-redirect + IPN + refresh
  // all safe to deliver more than once.
  if (payment.status === 'paid') {
    return {
      ...baseResult('already_paid', payment, order),
      paymentStatus: 'paid',
      orderStatus: order.status === 'pending' ? 'confirmed' : order.status,
    };
  }
  if (payment.status === 'refunded') {
    return baseResult('already_paid', payment, order);
  }

  // 2 — The gateway's own validation API is the only authoritative answer.
  const validation = await fetchGatewayValidation(payment, callback);

  const validationStatus = String(validation.status ?? '').toUpperCase();
  const isValid = validationStatus === 'VALID' || validationStatus === 'VALIDATED';
  // A response that does not name this transaction proves nothing about it.
  const tranMismatch = String(validation.tran_id) !== payment.transactionId;

  if (!isValid || tranMismatch) {
    await markPaymentFailed(payment, order, validation);
    return {
      ...baseResult('failed', payment, order),
      paymentStatus: 'failed',
      orderStatus: 'pending',
    };
  }

  // 3 — Verified amount must equal the database amount (poisha). A missing
  // or different amount is treated as tampering: never mark paid.
  if (!verifiedAmountMatches(validation, order.amount)) {
    console.error(
      `Payment amount mismatch for transaction ${payment.transactionId}: gateway=${String(validation.amount)} ${String(validation.currency ?? '')} order=${order.amount}; rejected.`,
    );
    await markPaymentFailed(payment, order, validation);
    return {
      ...baseResult('amount_mismatch', payment, order),
      paymentStatus: 'failed',
      orderStatus: 'pending',
    };
  }

  // 5 — Order must still be payable. Money against a dead order is surfaced
  // for reconciliation (admin refund), never silently settled.
  const listing = await getDb()
    .collection<ListingDocument>('listings')
    .findOne({ _id: order.listingId });
  const otherPaid = await payments().findOne({
    orderId: order._id,
    type: 'payment',
    status: 'paid',
    _id: { $ne: payment._id },
  });
  const orderPayable =
    order.status === 'pending' &&
    order.paymentStatus !== 'paid' &&
    !otherPaid &&
    listing !== null &&
    !listing.isDeleted &&
    listing.status === 'approved';

  if (!orderPayable) {
    console.error(
      `Verified payment ${payment.transactionId} arrived for a non-payable order ${order._id.toHexString()} (status=${order.status}, paymentStatus=${order.paymentStatus}); held for reconciliation.`,
    );
    if (!(await holdForReconciliation(payment, validation))) {
      return {
        ...baseResult('already_paid', payment, order),
        paymentStatus: 'paid',
        orderStatus: 'confirmed',
      };
    }
    return baseResult('order_conflict', payment, order);
  }

  // 6 — Settlement transaction: payment paid + order confirmed/paid +
  // listing sold, each step conditional on the state read above so a
  // concurrent callback/IPN can only win once.
  const now = new Date();
  const bankTranId =
    typeof validation.bank_tran_id === 'string'
      ? validation.bank_tran_id
      : undefined;

  let alreadyProcessed = false;
  try {
    await runInTransaction(async (session) => {
      const opts = session ? { session } : {};
      // 'failed' is included: callbacks can arrive out of order (a fail
      // recorded before the authoritative success), and only a VALID
      // validation response gets this far.
      const flipped = await payments().findOneAndUpdate(
        { _id: payment._id, status: { $in: ['pending', 'failed'] } },
        {
          $set: {
            status: 'paid',
            gatewayResponse: validation,
            ...(bankTranId ? { bankTranId } : {}),
            updatedAt: now,
          } as Document,
        },
        { returnDocument: 'after', ...opts },
      );
      if (!flipped) {
        // A concurrent delivery settled it first.
        alreadyProcessed = true;
        return;
      }

      const updatedOrder = await getDb()
        .collection<OrderDocument>('orders')
        .findOneAndUpdate(
          {
            _id: order._id,
            status: 'pending',
            paymentStatus: { $in: ['unpaid', 'failed'] },
          },
          {
            $set: {
              status: 'confirmed',
              paymentStatus: 'paid',
              updatedAt: now,
              'timeline.paidAt': now,
              'timeline.confirmedAt': now,
            },
          },
          { returnDocument: 'after', ...opts },
        );
      if (!updatedOrder) {
        throw new AppError('Order is no longer payable', 409);
      }

      const sold = await getDb()
        .collection<ListingDocument>('listings')
        .findOneAndUpdate(
          { _id: order.listingId, status: 'approved', isDeleted: false },
          { $set: { status: 'sold', updatedAt: now } },
          { ...opts },
        );
      if (!sold) {
        throw new AppError('Listing is no longer available', 409);
      }
    });
  } catch (error) {
    if (error instanceof AppError && error.statusCode === 409) {
      console.error(
        `Settlement conflict for transaction ${payment.transactionId}: ${error.message}`,
      );
      await holdForReconciliation(payment, validation);
      return baseResult('order_conflict', payment, order);
    }
    throw error;
  }

  if (alreadyProcessed) {
    return {
      ...baseResult('already_paid', payment, order),
      paymentStatus: 'paid',
      orderStatus: 'confirmed',
    };
  }

  // 7 — Notifications outside the transaction, once, only on first settle.
  await notifyUser(
    order.buyerId,
    'payment_success',
    'Payment successful',
    `Payment for "${order.listingSnapshot.title}" was verified and completed.`,
    order._id,
  );
  await notifyUser(
    order.sellerId,
    'order_placed',
    'New order',
    `You received an order for "${order.listingSnapshot.title}". Please ship it soon.`,
    order._id,
  );
  await sendPaymentSuccessEmail(order.buyerId, {
    orderId: order._id,
    listingTitle: order.listingSnapshot.title,
    amountPoisha: order.amount,
    transactionId: payment.transactionId,
  });
  await sendOrderPlacedEmail(order.sellerId, {
    orderId: order._id,
    listingTitle: order.listingSnapshot.title,
    amountPoisha: order.amount,
  });

  return {
    ...baseResult('paid', payment, order),
    paymentStatus: 'paid',
    orderStatus: 'confirmed',
  };
}

// ---------------------------------------------------------------------------
// Promotion settlement — same verification gate, effect is featuring.
// ---------------------------------------------------------------------------

function promotionResult(
  outcome: SettleOutcome,
  payment: PaymentDocument,
  promotion: PromotionDocument,
  overrides: Partial<SettleResult> = {},
): SettleResult {
  return {
    outcome,
    orderId: promotion._id.toHexString(),
    promotionId: promotion._id.toHexString(),
    transactionId: payment.transactionId,
    paymentStatus: promotion.status === 'paid' ? 'paid' : payment.status,
    orderStatus: promotion.status,
    alreadyProcessed: outcome === 'already_paid',
    ...overrides,
  };
}

async function settlePromotionPayment(
  payment: PaymentDocument,
  callback: GatewayCallback,
): Promise<SettleResult> {
  const promotionId = payment.promotionId ?? payment.orderId;
  const promotion = await getDb()
    .collection<PromotionDocument>('promotions')
    .findOne({ _id: promotionId });
  if (!promotion) {
    console.error(
      `Promotion payment ${payment.transactionId} references missing promotion ${promotionId.toHexString()}`,
    );
    throw new AppError('Promotion for this payment was not found', 409);
  }

  if (!hasValidSignature(callback)) {
    console.error(
      `Invalid payment signature for promotion transaction ${payment.transactionId}; rejected without writes.`,
    );
    throw new AppError('Invalid payment signature', 400);
  }

  if (payment.status === 'paid') {
    return promotionResult('already_paid', payment, promotion, {
      paymentStatus: 'paid',
      orderStatus: 'paid',
    });
  }
  if (payment.status === 'refunded') {
    return promotionResult('already_paid', payment, promotion);
  }

  const validation = await fetchGatewayValidation(payment, callback);
  const validationStatus = String(validation.status ?? '').toUpperCase();
  const isValid = validationStatus === 'VALID' || validationStatus === 'VALIDATED';
  const tranMismatch = String(validation.tran_id) !== payment.transactionId;

  const markPromotionFailed = async () => {
    const now = new Date();
    await payments().findOneAndUpdate(
      { _id: payment._id, status: 'pending' },
      { $set: { status: 'failed', gatewayResponse: validation, updatedAt: now } as Document },
    );
    await getDb()
      .collection<PromotionDocument>('promotions')
      .findOneAndUpdate(
        { _id: promotion._id, status: 'pending' },
        { $set: { status: 'failed', updatedAt: now } },
      );
  };

  if (!isValid || tranMismatch) {
    await markPromotionFailed();
    return promotionResult('failed', payment, promotion, {
      paymentStatus: 'failed',
      orderStatus: 'failed',
    });
  }

  if (!verifiedAmountMatches(validation, payment.amount)) {
    console.error(
      `Promotion amount mismatch for transaction ${payment.transactionId}: gateway=${String(validation.amount)} expected=${payment.amount}; rejected.`,
    );
    await markPromotionFailed();
    return promotionResult('amount_mismatch', payment, promotion, {
      paymentStatus: 'failed',
      orderStatus: 'failed',
    });
  }

  const listing = await getDb()
    .collection<ListingDocument>('listings')
    .findOne({ _id: promotion.listingId });
  const now = new Date();
  const activeFeatured = await getDb()
    .collection('listings')
    .countDocuments({
      status: 'approved',
      isDeleted: false,
      isFeatured: true,
      _id: { $ne: promotion.listingId },
      $or: [
        { featuredUntil: { $exists: false } },
        { featuredUntil: null },
        { featuredUntil: { $gt: now } },
      ],
    });
  // 'failed' stays payable: a fail callback can arrive before the
  // authoritative success.
  const payable =
    (promotion.status === 'pending' || promotion.status === 'failed') &&
    listing !== null &&
    !listing.isDeleted &&
    listing.status === 'approved' &&
    listing.sellerId.toHexString() === promotion.sellerId.toHexString() &&
    activeFeatured < 12;

  if (!payable) {
    console.error(
      `Verified promotion payment ${payment.transactionId} arrived for a non-payable promotion ${promotion._id.toHexString()} (promotion=${promotion.status}, listing=${listing?.status ?? 'missing'}, activeFeatured=${activeFeatured}); held for reconciliation.`,
    );
    if (!(await holdForReconciliation(payment, validation))) {
      return promotionResult('already_paid', payment, promotion, {
        paymentStatus: 'paid',
        orderStatus: 'paid',
      });
    }
    return promotionResult('order_conflict', payment, promotion);
  }

  const bankTranId =
    typeof validation.bank_tran_id === 'string' ? validation.bank_tran_id : undefined;
  const base = listing.featuredUntil && listing.featuredUntil.getTime() > now.getTime()
    ? listing.featuredUntil
    : now;
  const expiresAt = new Date(base.getTime() + promotion.days * 24 * 60 * 60 * 1000);

  let alreadyProcessed = false;
  try {
    await runInTransaction(async (session) => {
      const opts = session ? { session } : {};
      const flipped = await payments().findOneAndUpdate(
        { _id: payment._id, status: { $in: ['pending', 'failed'] } },
        {
          $set: {
            status: 'paid',
            gatewayResponse: validation,
            ...(bankTranId ? { bankTranId } : {}),
            updatedAt: now,
          } as Document,
        },
        { returnDocument: 'after', ...opts },
      );
      if (!flipped) {
        alreadyProcessed = true;
        return;
      }
      const updatedPromotion = await getDb()
        .collection<PromotionDocument>('promotions')
        .findOneAndUpdate(
          { _id: promotion._id, status: { $in: ['pending', 'failed'] } },
          {
            $set: {
              status: 'paid',
              paidAt: now,
              expiresAt,
              gatewayResponse: validation,
              updatedAt: now,
            } as Document,
          },
          { returnDocument: 'after', ...opts },
        );
      if (!updatedPromotion) {
        throw new AppError('Promotion is no longer payable', 409);
      }
      const featured = await getDb()
        .collection<ListingDocument>('listings')
        .findOneAndUpdate(
          { _id: promotion.listingId, status: 'approved', isDeleted: false },
          { $set: { isFeatured: true, featuredUntil: expiresAt, updatedAt: now } },
          { ...opts },
        );
      if (!featured) {
        throw new AppError('Listing is no longer available', 409);
      }
    });
  } catch (error) {
    if (error instanceof AppError && error.statusCode === 409) {
      console.error(
        `Promotion settlement conflict for transaction ${payment.transactionId}: ${error.message}`,
      );
      await holdForReconciliation(payment, validation);
      return promotionResult('order_conflict', payment, promotion);
    }
    throw error;
  }

  if (alreadyProcessed) {
    return promotionResult('already_paid', payment, promotion, {
      paymentStatus: 'paid',
      orderStatus: 'paid',
    });
  }

  await notifyUser(
    promotion.sellerId,
    'promotion_activated',
    'Listing promoted',
    `Your listing "${listing.title}" is now promoted until ${expiresAt.toISOString().slice(0, 10)}.`,
    promotion._id,
    `/listings/${promotion.listingId.toHexString()}`,
  );
  await sendPromotionActivatedEmail(promotion.sellerId, {
    listingTitle: listing.title,
    listingId: promotion.listingId,
    expiresAt,
  });

  return promotionResult('paid', payment, promotion, {
    paymentStatus: 'paid',
    orderStatus: 'paid',
  });
}

// ---------------------------------------------------------------------------
// Fail / cancel callbacks (docs/08 §8.3) — these never mark anything paid.
// ---------------------------------------------------------------------------

// The fail callback is unauthenticated, so only the gateway's own status
// fields are stored, never the whole posted body.
function failureSummary(
  body: Record<string, unknown>,
): Record<string, unknown> {
  const summary: Record<string, unknown> = {};
  for (const key of ['status', 'error', 'failedreason', 'tran_id', 'tran_date']) {
    if (body[key] !== undefined) summary[key] = String(body[key]).slice(0, 200);
  }
  return summary;
}

export async function handleFailCallback(
  callback: GatewayCallback,
): Promise<SettleResult> {
  if (!callback.tranId) throw new AppError('Missing transaction id', 400);
  const payment = await loadPaymentByTransactionId(callback.tranId);
  if (!payment) throw new AppError('Payment transaction not found', 404);
  if (!hasValidSignature(callback)) {
    throw new AppError('Invalid payment signature', 400);
  }
  if (payment.type === 'promotion') {
    const promotion = await getDb()
      .collection<PromotionDocument>('promotions')
      .findOne({ _id: payment.promotionId ?? payment.orderId });
    if (!promotion) throw new AppError('Promotion for this payment was not found', 409);
    if (payment.status === 'paid' || payment.status === 'refunded') {
      return promotionResult('already_paid', payment, promotion, {
        paymentStatus: 'paid',
        orderStatus: promotion.status,
      });
    }
    const now = new Date();
    await payments().findOneAndUpdate(
      { _id: payment._id, status: 'pending' },
      {
        $set: {
          status: 'failed',
          gatewayResponse: failureSummary(callback.body),
          updatedAt: now,
        } as Document,
      },
    );
    await getDb()
      .collection<PromotionDocument>('promotions')
      .findOneAndUpdate(
        { _id: promotion._id, status: 'pending' },
        { $set: { status: 'failed', updatedAt: now } },
      );
    return promotionResult('failed', payment, promotion, {
      paymentStatus: 'failed',
      orderStatus: 'failed',
    });
  }
  const order = await loadOrder(payment.orderId);
  if (!order) throw new AppError('Order for this payment was not found', 409);

  // A late/replayed fail must never downgrade a settled payment.
  if (payment.status === 'paid' || payment.status === 'refunded') {
    return baseResult('already_paid', payment, order);
  }

  await markPaymentFailed(payment, order, failureSummary(callback.body));
  return {
    ...baseResult('failed', payment, order),
    paymentStatus: 'failed',
    orderStatus: order.status,
  };
}

export async function handleCancelCallback(
  callback: GatewayCallback,
): Promise<SettleResult> {
  if (!callback.tranId) throw new AppError('Missing transaction id', 400);
  const payment = await loadPaymentByTransactionId(callback.tranId);
  if (!payment) throw new AppError('Payment transaction not found', 404);
  if (payment.type === 'promotion') {
    const promotion = await getDb()
      .collection<PromotionDocument>('promotions')
      .findOne({ _id: payment.promotionId ?? payment.orderId });
    if (!promotion) throw new AppError('Promotion for this payment was not found', 409);
    return promotionResult('cancelled', payment, promotion);
  }
  const order = await loadOrder(payment.orderId);
  if (!order) throw new AppError('Order for this payment was not found', 409);

  // Cancellation writes nothing: the order stays pending/unpaid and the
  // buyer can simply resume or retry payment on the same order.
  return baseResult('cancelled', payment, order);
}

// ---------------------------------------------------------------------------
// Gateway refund (used by the admin refund flow in the orders module)
// ---------------------------------------------------------------------------

export async function initiateGatewayRefund(input: {
  amountPoisha: number;
  bankTranId: string;
  refeId: string;
  remarks: string;
}): Promise<Record<string, unknown>> {
  let response: Record<string, unknown> | Error;
  try {
    // The library puts these straight into a query string.
    response = await createGateway().initiateRefund({
      refund_amount: input.amountPoisha / 100,
      refund_remarks: encodeURIComponent(input.remarks.slice(0, 255)),
      bank_tran_id: encodeURIComponent(input.bankTranId),
      refe_id: encodeURIComponent(input.refeId),
    });
  } catch (error) {
    // Error messages from the HTTP client carry the URL, store password
    // included, so only the error name is logged.
    console.error('SSLCommerz refund call failed:', (error as Error)?.name);
    throw new AppError('Gateway refund failed', 502);
  }
  if (
    !response ||
    response instanceof Error ||
    typeof response !== 'object' ||
    String((response as { status?: unknown }).status ?? '').toUpperCase() !== 'SUCCESS'
  ) {
    console.error(
      'SSLCommerz refund was not accepted:',
      response instanceof Error ? response.name : response,
    );
    throw new AppError('Gateway refund failed', 502);
  }
  return response as Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Admin ledger + receipt (docs/08 §8.5, §8.6)
// ---------------------------------------------------------------------------

export interface PaymentLedgerEntry {
  _id: ObjectId;
  transactionId: string;
  orderId: ObjectId;
  amount: number;
  amountFormatted: string;
  method: string;
  status: string;
  type: string;
  buyer: { _id: ObjectId; name?: string; email?: string } | null;
  seller: { _id: ObjectId; name?: string; businessName?: string } | null;
  needsReconciliation?: boolean;
  createdAt: Date;
}

export interface PaymentLedgerSummary {
  totalPaid: number;
  totalRefunded: number;
  netRevenue: number;
  count: number;
}

interface LedgerUser {
  _id: ObjectId;
  name?: string;
  email?: string;
  businessName?: string;
}

async function fetchLedgerUsers(
  ids: ObjectId[],
): Promise<Map<string, LedgerUser>> {
  const byId = new Map<string, LedgerUser>();
  const unique = [...new Map(ids.map((id) => [id.toHexString(), id])).values()];
  for (const name of ['users', 'user'] as const) {
    const missing = unique.filter((id) => !byId.has(id.toHexString()));
    if (missing.length === 0) break;
    for (const doc of await getDb()
      .collection<LedgerUser>(name)
      .find({ _id: { $in: missing } })
      .toArray()) {
      byId.set(doc._id.toHexString(), doc);
    }
  }
  return byId;
}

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

export async function listPayments(query: ListPaymentsQuery): Promise<{
  data: PaymentLedgerEntry[];
  meta: PaginationMeta;
  summary: PaymentLedgerSummary;
}> {
  const conditions: Document[] = [];
  if (query.status) conditions.push({ status: query.status });
  if (query.type) conditions.push({ type: query.type });
  if (query.method) conditions.push({ method: query.method });
  if (query.dateFrom || query.dateTo) {
    const createdAt: Document = {};
    if (query.dateFrom) createdAt.$gte = query.dateFrom;
    if (query.dateTo) createdAt.$lte = dateUpperBound(query.dateTo);
    conditions.push({ createdAt });
  }
  if (query.search) {
    const orConditions: Document[] = [
      { transactionId: { $regex: escapeRegExp(query.search), $options: 'i' } },
    ];
    if (ObjectId.isValid(query.search)) {
      orConditions.push({ orderId: new ObjectId(query.search) });
    }
    conditions.push({ $or: orConditions });
  }
  const filter = conditions.length ? { $and: conditions } : {};

  const col = payments();
  const [docs, total, paidAgg, refundAgg] = await Promise.all([
    col
      .find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .skip((query.page - 1) * query.limit)
      .limit(query.limit)
      .toArray(),
    col.countDocuments(filter),
    col
      .aggregate<{ total: number }>([
        {
          $match: {
            $and: [filter, { type: 'payment' }, { status: { $in: ['paid', 'refunded'] } }],
          },
        },
        { $group: { _id: null, total: { $sum: '$amount' } } },
      ])
      .toArray(),
    col
      .aggregate<{ total: number }>([
        { $match: { $and: [filter, { type: 'refund' }, { status: 'refunded' }] } },
        { $group: { _id: null, total: { $sum: '$amount' } } },
      ])
      .toArray(),
  ]);

  // Resolve buyer/seller from the denormalised ids, falling back to the
  // order row for legacy payments that predate denormalisation.
  const partyIds = docs.flatMap((d) =>
    [d.buyerId, d.sellerId].filter((id): id is ObjectId => Boolean(id)),
  );
  const missingOrderIds = docs
    .filter((d) => !d.buyerId || !d.sellerId)
    .map((d) => d.orderId);
  if (missingOrderIds.length) {
    const legacyOrders = await getDb()
      .collection<OrderDocument>('orders')
      .find(
        { _id: { $in: missingOrderIds } },
        { projection: { buyerId: 1, sellerId: 1 } },
      )
      .toArray();
    for (const legacy of legacyOrders) {
      partyIds.push(legacy.buyerId, legacy.sellerId);
    }
    const legacyById = new Map(
      legacyOrders.map((o) => [o._id.toHexString(), o]),
    );
    for (const doc of docs) {
      const legacy = legacyById.get(doc.orderId.toHexString());
      if (legacy) {
        doc.buyerId ??= legacy.buyerId;
        doc.sellerId ??= legacy.sellerId;
      }
    }
  }
  const userById = await fetchLedgerUsers(partyIds);

  const totalPaid = paidAgg[0]?.total ?? 0;
  const totalRefunded = refundAgg[0]?.total ?? 0;

  return {
    data: docs.map((payment) => {
      const buyerDoc = payment.buyerId
        ? userById.get(payment.buyerId.toHexString())
        : undefined;
      const sellerDoc = payment.sellerId
        ? userById.get(payment.sellerId.toHexString())
        : undefined;
      return {
        _id: payment._id,
        transactionId: payment.transactionId,
        orderId: payment.orderId,
        amount: payment.amount,
        amountFormatted: formatBdt(payment.amount),
        method: payment.method,
        status: payment.status,
        type: payment.type,
        buyer: buyerDoc
          ? {
              _id: buyerDoc._id,
              ...(buyerDoc.name !== undefined ? { name: buyerDoc.name } : {}),
              ...(buyerDoc.email !== undefined ? { email: buyerDoc.email } : {}),
            }
          : null,
        seller: sellerDoc
          ? {
              _id: sellerDoc._id,
              ...(sellerDoc.name !== undefined ? { name: sellerDoc.name } : {}),
              ...(sellerDoc.businessName !== undefined
                ? { businessName: sellerDoc.businessName }
                : {}),
            }
          : null,
        ...(payment.needsReconciliation && payment.status !== 'paid'
          ? { needsReconciliation: true }
          : {}),
        createdAt: payment.createdAt,
        // gatewayResponse intentionally never leaves this service in lists.
      };
    }),
    meta: {
      page: query.page,
      limit: query.limit,
      total,
      totalPages: total === 0 ? 0 : Math.ceil(total / query.limit),
    },
    summary: {
      totalPaid,
      totalRefunded,
      netRevenue: totalPaid - totalRefunded,
      count: total,
    },
  };
}

export interface Receipt {
  orderId: string;
  transactionId: string;
  amount: number;
  amountFormatted: string;
  method: string;
  paidAt: Date;
  listingTitle: string;
  buyerName: string | null;
  sellerName: string | null;
}

export async function getReceipt(
  orderId: string,
  viewer: { id: string; role: string },
): Promise<Receipt> {
  const order = await getDb()
    .collection<OrderDocument>('orders')
    .findOne({ _id: new ObjectId(orderId) });
  if (!order) throw new AppError('Order not found', 404);
  if (
    viewer.id !== order.buyerId.toHexString() &&
    viewer.role !== 'admin'
  ) {
    throw new AppError('You do not have access to this receipt', 403);
  }
  if (order.paymentStatus !== 'paid') {
    throw new AppError('Receipt is available only for paid orders', 409);
  }

  const payment = await payments().findOne({
    orderId: order._id,
    type: 'payment',
    status: 'paid',
  });
  if (!payment) {
    // Paid orders created by the settlement path always have this row;
    // treat its absence as an inconsistency, not a 200 with blanks.
    throw new AppError('Paid payment record not found', 404);
  }

  const users = await fetchLedgerUsers([order.buyerId, order.sellerId]);
  const buyer = users.get(order.buyerId.toHexString());
  const seller = users.get(order.sellerId.toHexString());

  return {
    orderId: order._id.toHexString(),
    transactionId: payment.transactionId,
    amount: payment.amount,
    amountFormatted: formatBdt(payment.amount),
    method: payment.method,
    paidAt: order.timeline.paidAt ?? payment.updatedAt ?? payment.createdAt,
    listingTitle: order.listingSnapshot.title,
    buyerName: buyer?.name ?? null,
    sellerName: seller?.businessName ?? seller?.name ?? null,
  };
}
