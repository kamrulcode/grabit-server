// Media intake business logic (docs/08 §14): MIME claimed by the client is
// ignored — types are sniffed from the file bytes, so a renamed executable
// cannot pass as an image. Everything goes to Cloudinary; nothing is
// written to local disk.

import type { UploadedAsset } from '../../config/cloudinary.js';
import { deleteCloudinaryAsset, uploadBuffer } from '../../config/cloudinary.js';
import { getDb } from '../../config/db.js';
import { AppError } from '../../utils/app-error.js';
import { escapeRegExp } from '../../utils/validation.js';

export interface UploadInputFile {
  buffer: Buffer;
  size: number;
}

type SniffedType = 'jpeg' | 'png' | 'webp' | 'pdf';

export function sniffFileType(buffer: Buffer): SniffedType | null {
  if (
    buffer.length >= 3 &&
    buffer[0] === 0xff &&
    buffer[1] === 0xd8 &&
    buffer[2] === 0xff
  ) {
    return 'jpeg';
  }
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'png';
  }
  if (
    buffer.length >= 12 &&
    buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'webp';
  }
  if (
    buffer.length >= 5 &&
    buffer.toString('ascii', 0, 5) === '%PDF-'
  ) {
    return 'pdf';
  }
  return null;
}

function requireFile(file: UploadInputFile | undefined): UploadInputFile {
  if (!file) {
    throw new AppError('No file was uploaded', 422, [
      { field: 'file', message: 'A file is required' },
    ]);
  }
  return file;
}

function requireImage(file: UploadInputFile): void {
  const type = sniffFileType(file.buffer);
  if (type === null || type === 'pdf') {
    throw new AppError('Unsupported file type', 422, [
      {
        field: 'file',
        message: 'Only JPEG, PNG, or WebP images are supported',
      },
    ]);
  }
}

export async function uploadAvatar(
  userId: string,
  file: UploadInputFile | undefined,
): Promise<UploadedAsset> {
  const input = requireFile(file);
  requireImage(input);
  return uploadBuffer(input.buffer, {
    folder: `grabit/avatars/${userId}`,
    resourceType: 'image',
  });
}

export async function uploadListingImages(
  userId: string,
  files: UploadInputFile[],
): Promise<UploadedAsset[]> {
  if (files.length === 0) {
    throw new AppError('No files were uploaded', 422, [
      { field: 'images', message: 'At least one image is required' },
    ]);
  }
  if (files.length > 8) {
    throw new AppError('Too many files', 422, [
      { field: 'images', message: 'At most 8 images are allowed' },
    ]);
  }
  for (const file of files) requireImage(file);
  return Promise.all(
    files.map((file) =>
      uploadBuffer(file.buffer, {
        folder: `grabit/listings/${userId}`,
        resourceType: 'image',
      }),
    ),
  );
}

export async function uploadDocument(
  file: UploadInputFile | undefined,
): Promise<UploadedAsset> {
  const input = requireFile(file);
  if (sniffFileType(input.buffer) === null) {
    throw new AppError('Unsupported file type', 422, [
      {
        field: 'file',
        message: 'Only JPEG, PNG, WebP images or PDF documents are supported',
      },
    ]);
  }
  // Private delivery type: the stored URL does not open by itself. Admins get
  // an expiring link generated at read time (docs/08 §14).
  return uploadBuffer(input.buffer, {
    folder: 'grabit/private/docs',
    resourceType: 'auto',
    deliveryType: 'private',
  });
}

// Removing an asset must not break a live listing or the order history that
// shows it (docs/07 §3.4).
async function assertAssetUnused(publicId: string): Promise<void> {
  const url = { $regex: `/${escapeRegExp(publicId)}(\\.[A-Za-z0-9]+)?$` };
  const db = getDb();
  const using = await db
    .collection('listings')
    .find({ images: url }, { projection: { isDeleted: 1 } })
    .toArray();
  if (using.some((listing) => !listing.isDeleted)) {
    throw new AppError(
      'This image is still used by a listing. Remove it from the listing first.',
      409,
    );
  }
  const orders = await db.collection('orders').countDocuments({
    $or: [
      { 'listingSnapshot.image': url },
      { listingId: { $in: using.map((listing) => listing._id) } },
    ],
  });
  if (orders > 0) {
    throw new AppError('This image is part of an order record and is kept', 409);
  }
}

export async function deleteUpload(
  publicId: string,
  requester: { id: string; isAdmin: boolean },
): Promise<{ publicId: string; deleted: boolean }> {
  // Non-admins may delete only what sits in their own folder. That also keeps
  // private documents, which are not stored per user, admin-only.
  const ownFolders = [
    `grabit/avatars/${requester.id}/`,
    `grabit/listings/${requester.id}/`,
  ];
  if (
    !requester.isAdmin &&
    !ownFolders.some((folder) => publicId.startsWith(folder))
  ) {
    throw new AppError('Forbidden', 403);
  }
  await assertAssetUnused(publicId);
  // Documents uploaded before they became private keep the 'upload' type.
  const deleted = publicId.startsWith('grabit/private/docs/')
    ? (await deleteCloudinaryAsset(publicId, 'private')) ||
      (await deleteCloudinaryAsset(publicId))
    : await deleteCloudinaryAsset(publicId);
  if (!deleted) {
    throw new AppError('Upload not found', 404);
  }
  return { publicId, deleted: true };
}
