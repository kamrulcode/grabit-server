// Order HTTP handlers: request/response only, delegating to the service.
// Identity always comes from req.user (set by authenticate), never the payload.

import { catchAsync } from '../../utils/catch-async.js';
import { sendResponse } from '../../utils/api-response.js';
import {
  cancelOrder,
  createOrder,
  deliverOrder,
  getOrderById,
  listAdminOrders,
  listMyOrders,
  listSellerOrders,
  refundOrder,
  shipOrder,
  type Viewer,
} from './order.service.js';
import type {
  AdminOrdersQuery,
  CancelOrderInput,
  CreateOrderInput,
  MyOrdersQuery,
  RefundOrderInput,
  SellerOrdersQuery,
  ShipOrderInput,
} from './order.validation.js';

function viewerOf(req: { user?: { id: string; role: 'admin' | 'user' | 'seller' } }): Viewer {
  return { id: req.user?.id as string, role: req.user?.role ?? 'user' };
}

export const createOrderHandler = catchAsync(async (req, res) => {
  const data = await createOrder(
    req.user?.id as string,
    req.body as CreateOrderInput,
  );
  sendResponse(res, 201, 'Order created. Proceed to payment.', data);
});

export const getMyOrdersHandler = catchAsync(async (req, res) => {
  const { data, meta } = await listMyOrders(
    req.user?.id as string,
    req.query as unknown as MyOrdersQuery,
  );
  sendResponse(res, 200, 'Orders retrieved successfully', data, meta);
});

export const getSellerOrdersHandler = catchAsync(async (req, res) => {
  const { data, meta, summary } = await listSellerOrders(
    req.user?.id as string,
    req.query as unknown as SellerOrdersQuery,
  );
  res.status(200).json({
    success: true,
    message: 'Orders retrieved successfully',
    data,
    meta,
    summary,
  });
});

export const getAdminOrdersHandler = catchAsync(async (req, res) => {
  const { data, meta, summary } = await listAdminOrders(
    req.query as unknown as AdminOrdersQuery,
  );
  res.status(200).json({
    success: true,
    message: 'Orders retrieved successfully',
    data,
    meta,
    summary,
  });
});

export const getOrderHandler = catchAsync(async (req, res) => {
  const data = await getOrderById(req.params.id as string, viewerOf(req));
  sendResponse(res, 200, 'Order retrieved successfully', data);
});

export const shipOrderHandler = catchAsync(async (req, res) => {
  const data = await shipOrder(
    req.params.id as string,
    req.user?.id as string,
    (req.body ?? {}) as ShipOrderInput,
  );
  sendResponse(res, 200, 'Order marked as shipped', data);
});

export const deliverOrderHandler = catchAsync(async (req, res) => {
  const data = await deliverOrder(req.params.id as string, viewerOf(req));
  sendResponse(res, 200, 'Order marked as delivered', data);
});

export const cancelOrderHandler = catchAsync(async (req, res) => {
  const data = await cancelOrder(
    req.params.id as string,
    viewerOf(req),
    (req.body ?? {}) as CancelOrderInput,
  );
  sendResponse(res, 200, 'Order cancelled', data);
});

export const refundOrderHandler = catchAsync(async (req, res) => {
  const data = await refundOrder(
    req.params.id as string,
    req.body as RefundOrderInput,
  );
  sendResponse(res, 200, 'Order refunded', data);
});
