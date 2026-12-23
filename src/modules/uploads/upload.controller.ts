// Upload HTTP handlers: unwrap multer files, delegate to the service.

import type { Request } from 'express';
import { catchAsync } from '../../utils/catch-async.js';
import { sendResponse } from '../../utils/api-response.js';
import {
  deleteUpload,
  uploadAvatar,
  uploadDocument,
  uploadListingImages,
  type UploadInputFile,
} from './upload.service.js';

function singleFile(req: Request): UploadInputFile | undefined {
  const file = req.file;
  return file ? { buffer: file.buffer, size: file.size } : undefined;
}

function listingFiles(req: Request): UploadInputFile[] {
  const files = req.files;
  if (!files || Array.isArray(files)) return [];
  const grouped = files as Record<string, Express.Multer.File[] | undefined>;
  return [...(grouped.images ?? []), ...(grouped.files ?? [])].map((file) => ({
    buffer: file.buffer,
    size: file.size,
  }));
}

export const uploadAvatarHandler = catchAsync(async (req, res) => {
  const data = await uploadAvatar(req.user?.id as string, singleFile(req));
  sendResponse(res, 201, 'Image uploaded', data);
});

export const uploadListingImagesHandler = catchAsync(async (req, res) => {
  const data = await uploadListingImages(
    req.user?.id as string,
    listingFiles(req),
  );
  sendResponse(res, 201, 'Images uploaded', data);
});

export const uploadDocumentHandler = catchAsync(async (req, res) => {
  const data = await uploadDocument(singleFile(req));
  sendResponse(res, 201, 'Document uploaded', data);
});

export const deleteUploadHandler = catchAsync(async (req, res) => {
  const data = await deleteUpload(req.params.publicId as string, {
    id: req.user?.id as string,
    isAdmin: req.user?.role === 'admin',
  });
  sendResponse(res, 200, 'Upload deleted', data);
});
