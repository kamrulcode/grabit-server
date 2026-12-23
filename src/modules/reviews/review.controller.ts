// Review HTTP handlers: request/response only, delegating to the service.
// Identity always comes from req.user (set by authenticate), never the payload.

import { catchAsync } from '../../utils/catch-async.js';
import { sendResponse } from '../../utils/api-response.js';
import {
  createReview,
  deleteReview,
  listAdminReviews,
  listMyReviews,
  listSellerReviews,
  listTestimonials,
  updateReview,
} from './review.service.js';
import type {
  AdminReviewsQuery,
  CreateReviewInput,
  MyReviewsQuery,
  SellerReviewsQuery,
  TestimonialsQuery,
  UpdateReviewInput,
} from './review.validation.js';

export const createReviewHandler = catchAsync(async (req, res) => {
  const data = await createReview(
    req.user?.id as string,
    req.body as CreateReviewInput,
  );
  sendResponse(res, 201, 'Review submitted. Thank you!', data);
});

export const getMyReviewsHandler = catchAsync(async (req, res) => {
  const { data, meta } = await listMyReviews(
    req.user?.id as string,
    req.query as unknown as MyReviewsQuery,
  );
  sendResponse(res, 200, 'Reviews retrieved successfully', data, meta);
});

export const getSellerReviewsHandler = catchAsync(async (req, res) => {
  const { data, meta, summary } = await listSellerReviews(
    req.params.sellerId as string,
    req.query as unknown as SellerReviewsQuery,
  );
  res.status(200).json({
    success: true,
    message: 'Reviews retrieved successfully',
    data,
    meta,
    summary,
  });
});

export const getTestimonialsHandler = catchAsync(async (req, res) => {
  const { data, meta } = await listTestimonials(
    req.query as unknown as TestimonialsQuery,
  );
  sendResponse(res, 200, 'Testimonials retrieved successfully', data, meta);
});

export const getAdminReviewsHandler = catchAsync(async (req, res) => {
  const { data, meta } = await listAdminReviews(
    req.query as unknown as AdminReviewsQuery,
  );
  sendResponse(res, 200, 'Reviews retrieved successfully', data, meta);
});

export const updateReviewHandler = catchAsync(async (req, res) => {
  const data = await updateReview(
    req.params.id as string,
    req.user?.id as string,
    req.body as UpdateReviewInput,
  );
  sendResponse(res, 200, 'Review updated successfully', data);
});

export const deleteReviewHandler = catchAsync(async (req, res) => {
  await deleteReview(req.params.id as string, {
    id: req.user?.id as string,
    role: req.user?.role ?? 'user',
  });
  sendResponse(res, 200, 'Review deleted successfully');
});
