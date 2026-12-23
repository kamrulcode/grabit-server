// Analytics HTTP handlers: request/response only. Every figure comes from
// aggregation pipelines in the service — nothing is computed here (or in
// the frontend) from raw documents.

import { catchAsync } from '../../utils/catch-async.js';
import { sendResponse } from '../../utils/api-response.js';
import {
  getAdminAnalytics,
  getAdminRevenue,
  getAdminTrends,
  getBuyerAnalytics,
  getPopularCategories,
  getPublicAnalytics,
  getSellerAnalytics,
  getSellerApplicationStats,
} from './analytics.service.js';
import type { TrendsQuery } from './analytics.validation.js';

export const getBuyerAnalyticsHandler = catchAsync(async (req, res) => {
  const data = await getBuyerAnalytics(req.user?.id as string);
  sendResponse(res, 200, 'Buyer analytics retrieved', data);
});

export const getSellerAnalyticsHandler = catchAsync(async (req, res) => {
  const data = await getSellerAnalytics(req.user?.id as string);
  sendResponse(res, 200, 'Seller analytics retrieved', data);
});

export const getAdminAnalyticsHandler = catchAsync(async (_req, res) => {
  const data = await getAdminAnalytics();
  sendResponse(res, 200, 'Admin analytics retrieved', data);
});

export const getAdminTrendsHandler = catchAsync(async (req, res) => {
  const data = await getAdminTrends(req.query as unknown as TrendsQuery);
  sendResponse(res, 200, 'Monthly trends retrieved', data);
});

export const getPopularCategoriesHandler = catchAsync(async (_req, res) => {
  const data = await getPopularCategories();
  sendResponse(res, 200, 'Popular categories retrieved', data);
});

export const getAdminRevenueHandler = catchAsync(async (_req, res) => {
  const data = await getAdminRevenue();
  sendResponse(res, 200, 'Revenue analytics retrieved', data);
});

export const getSellerApplicationStatsHandler = catchAsync(async (_req, res) => {
  const data = await getSellerApplicationStats();
  sendResponse(res, 200, 'Seller application statistics retrieved', data);
});

export const getPublicAnalyticsHandler = catchAsync(async (_req, res) => {
  const data = await getPublicAnalytics();
  sendResponse(res, 200, 'Public analytics retrieved', data);
});
