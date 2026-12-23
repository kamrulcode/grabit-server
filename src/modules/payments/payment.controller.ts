// Payment HTTP handlers (docs/08 §8).
//
// `init` is a normal authenticated API call. The success/fail/cancel/ipn
// callbacks are unauthenticated by design — authenticity comes from the
// service's signature check + validation-API call, never from headers.
// Browser callbacks (a form POST from the gateway the buyer's browser
// follows) get a 302 to the client result page; API/IPN callers get the
// JSON envelope. The distinction is the Accept header: a browser form
// navigation asks for text/html, programmatic callers do not.

import type { Request, Response } from 'express';
import { env } from '../../config/env.js';
import { catchAsync } from '../../utils/catch-async.js';
import { sendResponse } from '../../utils/api-response.js';
import { buildInvoicePdf } from './invoice-pdf.js';
import {
  getReceipt,
  handleCancelCallback,
  handleFailCallback,
  initPaymentSession,
  listPayments,
  parseGatewayCallback,
  verifyAndSettlePayment,
  type SettleResult,
} from './payment.service.js';
import type {
  InitPaymentInput,
  ListPaymentsQuery,
} from './payment.validation.js';

export const initPaymentHandler = catchAsync(async (req, res) => {
  const data = await initPaymentSession(
    req.user?.id as string,
    (req.body as InitPaymentInput).orderId,
  );
  sendResponse(res, 200, 'Payment session created', data);
});

export const listPaymentsHandler = catchAsync(async (req, res) => {
  const { data, meta, summary } = await listPayments(
    req.query as unknown as ListPaymentsQuery,
  );
  res.status(200).json({
    success: true,
    message: 'Transactions retrieved',
    data,
    meta,
    summary,
  });
});

export const getReceiptHandler = catchAsync(async (req, res) => {
  const data = await getReceipt(req.params.orderId as string, {
    id: req.user?.id as string,
    role: req.user?.role ?? 'user',
  });
  const wantsPdf =
    req.path.endsWith('/pdf') ||
    (req.query as Record<string, unknown>)?.format === 'pdf';
  if (wantsPdf) {
    const pdf = buildInvoicePdf({
      orderId: data.orderId,
      transactionId: data.transactionId,
      amountPoisha: data.amount,
      method: data.method,
      paidAt: data.paidAt,
      listingTitle: data.listingTitle,
      buyerName: data.buyerName,
      sellerName: data.sellerName,
    });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="invoice-${data.orderId}.pdf"`,
    );
    res.status(200).send(pdf);
    return;
  }
  sendResponse(res, 200, 'Receipt retrieved', data);
});

function wantsBrowserRedirect(req: Request): boolean {
  const accept = req.headers.accept ?? '';
  return accept.includes('text/html') && !accept.includes('application/json');
}

function clientPage(path: string, orderId: string): string {
  const origin = env.CLIENT_ORIGIN[0] ?? 'http://localhost:3000';
  return `${origin}${path}?orderId=${encodeURIComponent(orderId)}`;
}

const OUTCOME_MESSAGES: Record<SettleResult['outcome'], string> = {
  paid: 'Payment verified',
  already_paid: 'Payment verified',
  failed: 'Payment failed',
  amount_mismatch: 'Payment amount mismatch',
  order_conflict: 'Payment could not be settled for this order',
  cancelled: 'Payment cancelled',
};

function respondToCallback(
  req: Request,
  res: Response,
  result: SettleResult,
  kind: 'success' | 'fail' | 'cancel' | 'ipn',
): void {
  const paid =
    result.outcome === 'paid' || result.outcome === 'already_paid';
  const conflict =
    result.outcome === 'amount_mismatch' || result.outcome === 'order_conflict';
  const statusCode = conflict ? 409 : 200;

  if (kind !== 'ipn' && wantsBrowserRedirect(req)) {
    const page = paid
      ? '/payment/success'
      : result.outcome === 'cancelled'
        ? '/payment/cancel'
        : '/payment/fail';
    res.redirect(302, clientPage(page, result.orderId));
    return;
  }

  const data = {
    orderId: result.orderId,
    ...(result.promotionId ? { promotionId: result.promotionId } : {}),
    transactionId: result.transactionId,
    paymentStatus: result.paymentStatus,
    orderStatus: result.orderStatus,
  };
  if (conflict) {
    res.status(statusCode).json({
      success: false,
      message: OUTCOME_MESSAGES[result.outcome],
      data,
    });
    return;
  }
  sendResponse(res, statusCode, OUTCOME_MESSAGES[result.outcome], data);
}

export const paymentSuccessHandler = catchAsync(async (req, res) => {
  const result = await verifyAndSettlePayment(parseGatewayCallback(req.body));
  respondToCallback(req, res, result, 'success');
});

export const paymentIpnHandler = catchAsync(async (req, res) => {
  const result = await verifyAndSettlePayment(parseGatewayCallback(req.body));
  respondToCallback(req, res, result, 'ipn');
});

export const paymentFailHandler = catchAsync(async (req, res) => {
  const result = await handleFailCallback(parseGatewayCallback(req.body));
  respondToCallback(req, res, result, 'fail');
});

export const paymentCancelHandler = catchAsync(async (req, res) => {
  const result = await handleCancelCallback(parseGatewayCallback(req.body));
  respondToCallback(req, res, result, 'cancel');
});
