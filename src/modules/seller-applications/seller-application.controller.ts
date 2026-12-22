// Seller-application HTTP handlers: request/response only.

import { catchAsync } from '../../utils/catch-async.js';
import { sendResponse } from '../../utils/api-response.js';
import {
  approveSellerApplication,
  createSellerApplication,
  getMySellerApplication,
  getSellerApplicationById,
  listSellerApplications,
  rejectSellerApplication,
} from './seller-application.service.js';
import type {
  CreateSellerApplicationInput,
  ListSellerApplicationsQuery,
  RejectSellerApplicationInput,
} from './seller-application.validation.js';

export const createSellerApplicationHandler = catchAsync(async (req, res) => {
  const application = await createSellerApplication(
    {
      id: req.user?.id as string,
      role: req.user?.role ?? 'user',
      sellerStatus: req.user?.sellerStatus ?? null,
    },
    req.body as CreateSellerApplicationInput,
  );
  sendResponse(res, 201, 'Application submitted. An admin will review it shortly.', {
    _id: application._id,
    status: application.status,
    createdAt: application.createdAt,
  });
});

export const getMySellerApplicationHandler = catchAsync(async (req, res) => {
  const data = await getMySellerApplication(req.user?.id as string);
  sendResponse(res, 200, 'Seller application retrieved', data);
});

export const listSellerApplicationsHandler = catchAsync(async (req, res) => {
  const { data, meta } = await listSellerApplications(
    req.query as unknown as ListSellerApplicationsQuery,
  );
  sendResponse(res, 200, 'Seller applications retrieved', data, meta);
});

export const getSellerApplicationHandler = catchAsync(async (req, res) => {
  const data = await getSellerApplicationById(req.params.id as string);
  sendResponse(res, 200, 'Seller application retrieved', data);
});

export const approveSellerApplicationHandler = catchAsync(async (req, res) => {
  const data = await approveSellerApplication(
    req.params.id as string,
    req.user?.id as string,
  );
  sendResponse(res, 200, 'Seller application approved', data);
});

export const rejectSellerApplicationHandler = catchAsync(async (req, res) => {
  const application = await rejectSellerApplication(
    req.params.id as string,
    req.user?.id as string,
    req.body as RejectSellerApplicationInput,
  );
  sendResponse(res, 200, 'Seller application rejected', {
    _id: application._id,
    status: application.status,
    reviewedBy: application.reviewedBy,
    reviewedAt: application.reviewedAt,
    rejectionReason: application.rejectionReason,
  });
});
