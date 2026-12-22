// User HTTP handlers: request/response only, delegating to the service.

import { catchAsync } from '../../utils/catch-async.js';
import { sendResponse } from '../../utils/api-response.js';
import {
  banUser,
  getMyProfile,
  getUserByIdForAdmin,
  listUsers,
  promoteUserToSeller,
  suspendUser,
  unbanUser,
  updateMyProfile,
} from './user.service.js';
import type {
  ListUsersQuery,
  PromoteToSellerInput,
  UpdateMyProfileInput,
} from './user.validation.js';

export const getMyProfileHandler = catchAsync(async (req, res) => {
  const data = await getMyProfile(req.user?.id as string);
  sendResponse(res, 200, 'Profile retrieved', data);
});

export const updateMyProfileHandler = catchAsync(async (req, res) => {
  const data = await updateMyProfile(
    req.user?.id as string,
    req.body as UpdateMyProfileInput,
  );
  sendResponse(res, 200, 'Profile updated successfully', data);
});

export const listUsersHandler = catchAsync(async (req, res) => {
  const { data, meta } = await listUsers(req.query as unknown as ListUsersQuery);
  sendResponse(res, 200, 'Users retrieved', data, meta);
});

export const getUserHandler = catchAsync(async (req, res) => {
  const data = await getUserByIdForAdmin(req.params.id as string);
  sendResponse(res, 200, 'User retrieved', data);
});

export const banUserHandler = catchAsync(async (req, res) => {
  const data = await banUser(req.user?.id as string, req.params.id as string);
  sendResponse(res, 200, 'User banned successfully', data);
});

export const unbanUserHandler = catchAsync(async (req, res) => {
  const data = await unbanUser(req.user?.id as string, req.params.id as string);
  sendResponse(res, 200, 'User unbanned successfully', data);
});

export const promoteToSellerHandler = catchAsync(async (req, res) => {
  const data = await promoteUserToSeller(
    req.user?.id as string,
    req.params.id as string,
    req.body as PromoteToSellerInput,
  );
  sendResponse(res, 200, 'User promoted to seller', data);
});

export const suspendUserHandler = catchAsync(async (req, res) => {
  const data = await suspendUser(req.params.id as string);
  sendResponse(res, 200, 'Seller suspended successfully', data);
});
