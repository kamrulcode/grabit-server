// Seller-application HTTP handlers: request/response only.

import { catchAsync } from '../../utils/catch-async.js';
import { sendResponse } from '../../utils/api-response.js';
import { createSellerApplication } from './seller-application.service.js';
import type { CreateSellerApplicationInput } from './seller-application.validation.js';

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
