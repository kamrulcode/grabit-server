// Promotion HTTP handlers. The seller identity comes from the token;
// listing ownership and plan pricing are enforced in the service.

import { catchAsync } from '../../utils/catch-async.js';
import { sendResponse } from '../../utils/api-response.js';
import {
  createPromotion,
  getPromotion,
  listMyPromotions,
} from './promotion.service.js';
import type {
  CreatePromotionInput,
  MyPromotionsQuery,
} from './promotion.validation.js';

export const createPromotionHandler = catchAsync(async (req, res) => {
  const body = req.body as CreatePromotionInput;
  const listingId = (req.params.id as string | undefined) ?? body.listingId;
  if (!listingId) {
    res.status(422).json({
      success: false,
      message: 'Validation failed',
      errors: [{ field: 'listingId', message: 'listingId is required' }],
    });
    return;
  }
  const data = await createPromotion(req.user?.id as string, {
    listingId,
    days: body.days,
  });
  sendResponse(res, 201, 'Promotion payment session created', data);
});

export const getMyPromotionsHandler = catchAsync(async (req, res) => {
  const { data, meta } = await listMyPromotions(
    req.user?.id as string,
    req.query as unknown as MyPromotionsQuery,
  );
  sendResponse(res, 200, 'Promotions retrieved successfully', data, meta);
});

export const getPromotionHandler = catchAsync(async (req, res) => {
  const data = await getPromotion(req.params.id as string, {
    id: req.user?.id as string,
    role: req.user?.role ?? 'user',
  });
  sendResponse(res, 200, 'Promotion retrieved successfully', data);
});
