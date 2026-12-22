// Listing HTTP handlers: request/response only, delegating to the service.
// Identity always comes from req.user (set by authenticate), never the payload.

import { catchAsync } from '../../utils/catch-async.js';
import { sendResponse } from '../../utils/api-response.js';
import {
  adminListListings,
  approveListing,
  browseListings,
  createListing,
  deleteListing,
  featureListing,
  getListingById,
  getListingLocations,
  getMyListingCounts,
  getMyListings,
  rejectListing,
  updateListing,
} from './listing.service.js';
import type {
  AdminListingsQuery,
  BrowseListingsQuery,
  CreateListingInput,
  FeatureListingInput,
  MyListingsQuery,
  RejectListingInput,
  UpdateListingInput,
} from './listing.validation.js';

export const browseListingsHandler = catchAsync(async (req, res) => {
  const { data, meta } = await browseListings(req.query as unknown as BrowseListingsQuery);
  sendResponse(res, 200, 'Listings retrieved successfully', data, meta);
});

export const getListingLocationsHandler = catchAsync(async (_req, res) => {
  const data = await getListingLocations();
  sendResponse(res, 200, 'Locations retrieved', data);
});

export const getListingHandler = catchAsync(async (req, res) => {
  const requester = req.user
    ? { id: req.user.id, role: req.user.role }
    : null;
  const data = await getListingById(req.params.id as string, requester);
  sendResponse(res, 200, 'Listing retrieved', data);
});

export const getMyListingsHandler = catchAsync(async (req, res) => {
  const { data, meta } = await getMyListings(
    req.user?.id as string,
    req.query as unknown as MyListingsQuery,
  );
  sendResponse(res, 200, 'Listings retrieved successfully', data, meta);
});

export const getMyListingCountsHandler = catchAsync(async (req, res) => {
  const data = await getMyListingCounts(req.user?.id as string);
  sendResponse(res, 200, 'Listing counts retrieved', data);
});

export const createListingHandler = catchAsync(async (req, res) => {
  const data = await createListing(
    req.user?.id as string,
    req.body as CreateListingInput,
  );
  sendResponse(res, 201, 'Listing submitted for approval', data);
});

export const updateListingHandler = catchAsync(async (req, res) => {
  const { listing, submittedForApproval } = await updateListing(
    req.user?.id as string,
    req.params.id as string,
    req.body as UpdateListingInput,
  );
  sendResponse(
    res,
    200,
    submittedForApproval
      ? 'Listing updated and submitted for approval'
      : 'Listing updated successfully',
    listing,
  );
});

export const deleteListingHandler = catchAsync(async (req, res) => {
  const data = await deleteListing(
    { id: req.user?.id as string, role: req.user?.role ?? 'user' },
    req.params.id as string,
  );
  sendResponse(res, 200, 'Listing deleted successfully', data);
});

export const adminListListingsHandler = catchAsync(async (req, res) => {
  const { data, meta } = await adminListListings(
    req.query as unknown as AdminListingsQuery,
  );
  sendResponse(res, 200, 'Listings retrieved successfully', data, meta);
});

export const approveListingHandler = catchAsync(async (req, res) => {
  const data = await approveListing(req.params.id as string);
  sendResponse(res, 200, 'Listing approved and published', data);
});

export const rejectListingHandler = catchAsync(async (req, res) => {
  const data = await rejectListing(
    req.params.id as string,
    req.body as RejectListingInput,
  );
  sendResponse(res, 200, 'Listing rejected', data);
});

export const featureListingHandler = catchAsync(async (req, res) => {
  const data = await featureListing(
    req.params.id as string,
    req.body as FeatureListingInput,
  );
  sendResponse(res, 200, 'Listing featured status updated', data);
});
