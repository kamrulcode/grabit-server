// Multer memory-storage intake (docs/08 §14): files live only in RAM and are
// streamed straight to Cloudinary — nothing touches the ephemeral host disk.
// Multer enforces sizes/counts; the upload service additionally sniffs the
// real MIME type from the bytes, because headers/extensions can lie.

import type { NextFunction, Request, Response } from 'express';
import multer, { MulterError } from 'multer';
import { AppError } from '../utils/app-error.js';

const MB = 1024 * 1024;

function handleMulter(
  middleware: ReturnType<ReturnType<typeof multer>['single']>,
) {
  return (req: Request, res: Response, next: NextFunction): void => {
    middleware(req, res, (error: unknown) => {
      if (!error) {
        next();
        return;
      }
      if (error instanceof MulterError) {
        if (error.code === 'LIMIT_FILE_SIZE') {
          next(new AppError('File is too large', 413));
          return;
        }
        if (error.code === 'LIMIT_FILE_COUNT') {
          next(new AppError('Too many files', 422));
          return;
        }
        if (error.code === 'LIMIT_UNEXPECTED_FILE') {
          next(new AppError('Unexpected file field', 422));
          return;
        }
        next(new AppError('Invalid upload', 422));
        return;
      }
      // Everything else from memory storage is a broken multipart body.
      next(new AppError('Malformed upload request', 400));
    });
  };
}

function single(fieldName: string, maxFileSizeMb: number) {
  const instance = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: maxFileSizeMb * MB, files: 1 },
  });
  return handleMulter(instance.single(fieldName));
}

/** Avatar: one image, ≤ 2 MB. */
export const uploadAvatar = single('file', 2);

/**
 * Seller document: one image or PDF, ≤ 4 MB (service sniffs the type). Kept
 * under the ~4.5 MB request body cap of the serverless host.
 */
export const uploadDocument = single('file', 4);

/** Listing images: `images` (or `files`) fields, ≤ 8 files, ≤ 5 MB each. */
export const uploadListingImages = handleMulter(
  multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * MB, files: 8 },
  }).fields([
    { name: 'images', maxCount: 8 },
    { name: 'files', maxCount: 8 },
  ]),
);
