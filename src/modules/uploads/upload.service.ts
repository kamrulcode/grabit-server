// Media intake business logic (docs/08 §14): MIME claimed by the client is
// ignored — types are sniffed from the file bytes, so a renamed executable
// cannot pass as an image. Everything goes to Cloudinary; nothing is
// written to local disk.

import type { UploadedAsset } from '../../config/cloudinary.js';
import { deleteCloudinaryAsset, uploadBuffer } from '../../config/cloudinary.js';
import { AppError } from '../../utils/app-error.js';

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

export async function uploadAvatar(file: UploadInputFile | undefined): Promise<UploadedAsset> {
  const input = requireFile(file);
  requireImage(input);
  return uploadBuffer(input.buffer, {
    folder: 'grabit/avatars',
    resourceType: 'image',
  });
}

export async function uploadListingImages(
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
        folder: 'grabit/listings',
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
  // Private, non-public folder: served only to admins through signed URLs
  // generated at read time (docs/08 §14) — never exposed publicly.
  return uploadBuffer(input.buffer, {
    folder: 'grabit/private/docs',
    resourceType: 'auto',
  });
}

export async function deleteUpload(
  publicId: string,
  isAdmin: boolean,
): Promise<{ publicId: string; deleted: boolean }> {
  // Private documents are never deletable by non-admins via this endpoint.
  if (!isAdmin && publicId.startsWith('grabit/private/')) {
    throw new AppError('Forbidden', 403);
  }
  const deleted = await deleteCloudinaryAsset(publicId);
  if (!deleted) {
    throw new AppError('Upload not found', 404);
  }
  return { publicId, deleted: true };
}
