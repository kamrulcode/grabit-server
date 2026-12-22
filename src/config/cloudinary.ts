// Cloudinary client configuration (docs/02 AD-08). Uploads always go through
// this backend (signed SDK upload from memory buffers) so credentials stay
// server-side and MIME/size rules are enforced before anything is stored.

import { v2 as cloudinary } from 'cloudinary';
import { env } from './env.js';
import { AppError } from '../utils/app-error.js';

export const isCloudinaryConfigured = Boolean(
  env.CLOUDINARY_CLOUD_NAME &&
    env.CLOUDINARY_API_KEY &&
    env.CLOUDINARY_API_SECRET,
);

if (isCloudinaryConfigured) {
  cloudinary.config({
    cloud_name: env.CLOUDINARY_CLOUD_NAME,
    api_key: env.CLOUDINARY_API_KEY,
    api_secret: env.CLOUDINARY_API_SECRET,
    secure: true,
  });
}

export interface UploadedAsset {
  url: string;
  publicId: string;
  width?: number;
  height?: number;
  format?: string;
}

interface UploadBufferOptions {
  folder: string;
  resourceType: 'image' | 'auto';
}

export async function uploadBuffer(
  buffer: Buffer,
  options: UploadBufferOptions,
): Promise<UploadedAsset> {
  if (!isCloudinaryConfigured) {
    throw new AppError('Uploads are not configured', 503);
  }

  return new Promise<UploadedAsset>((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      { folder: options.folder, resource_type: options.resourceType },
      (error, result) => {
        if (error || !result) {
          reject(error ?? new Error('Cloudinary upload failed'));
          return;
        }
        const asset: UploadedAsset = {
          url: result.secure_url,
          publicId: result.public_id,
        };
        if (result.width !== undefined) asset.width = result.width;
        if (result.height !== undefined) asset.height = result.height;
        if (result.format !== undefined) asset.format = result.format;
        resolve(asset);
      },
    );
    stream.end(buffer);
  });
}

export async function deleteCloudinaryAsset(publicId: string): Promise<boolean> {
  if (!isCloudinaryConfigured) {
    throw new AppError('Uploads are not configured', 503);
  }
  const result = await cloudinary.uploader.destroy(publicId, {
    resource_type: 'image',
  });
  return result.result === 'ok';
}
