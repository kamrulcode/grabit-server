// Wishlist HTTP handlers: request/response only, delegating to the service.
// The wishlist owner always comes from req.user — never from the request.

import { catchAsync } from '../../utils/catch-async.js';
import { sendResponse } from '../../utils/api-response.js';
import {
  addToWishlist,
  checkWishlist,
  getWishlist,
  removeFromWishlist,
} from './wishlist.service.js';

export const getWishlistHandler = catchAsync(async (req, res) => {
  const data = await getWishlist(req.user?.id as string);
  sendResponse(res, 200, 'Wishlist retrieved successfully', data);
});

export const addToWishlistHandler = catchAsync(async (req, res) => {
  const data = await addToWishlist(
    req.user?.id as string,
    req.params.listingId as string,
  );
  sendResponse(res, 200, 'Listing saved to wishlist', data);
});

export const removeFromWishlistHandler = catchAsync(async (req, res) => {
  const data = await removeFromWishlist(
    req.user?.id as string,
    req.params.listingId as string,
  );
  sendResponse(res, 200, 'Listing removed from wishlist', data);
});

export const checkWishlistHandler = catchAsync(async (req, res) => {
  const data = await checkWishlist(
    req.user?.id as string,
    req.params.listingId as string,
  );
  sendResponse(res, 200, 'Wishlist checked successfully', data);
});
