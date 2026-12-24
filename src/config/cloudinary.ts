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
  deliveryType?: 'private';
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
      {
        folder: options.folder,
        resource_type: options.resourceType,
        ...(options.deliveryType ? { type: options.deliveryType } : {}),
      },
      (error, result) => {
        if (error || !result) {
          console.error('Cloudinary upload failed:', error?.message);
          reject(
            error?.http_code === 400
              ? new AppError('The file could not be processed', 422)
              : new AppError('Upload service unavailable', 502),
          );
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

const DOCUMENT_LINK_TTL_SECONDS = 10 * 60;

/** The parts of a delivery URL for an image or PDF; null for anything else. */
export function parseAssetUrl(storedUrl: string) {
  if (!URL.canParse(storedUrl)) return null;
  const match =
    /^\/([^/]+)\/image\/(upload|private)\/(?:s--[^/]+--\/)?(?:v\d+\/)?(.+)\.([A-Za-z0-9]+)$/.exec(
      new URL(storedUrl).pathname,
    );
  const [, cloudName, deliveryType, publicId, format] = match ?? [];
  if (!cloudName || !deliveryType || !publicId || !format) return null;
  return { cloudName, deliveryType, publicId, format };
}

// Turns the stored URL of a private asset into a short-lived download link.
// Anything that is not a private asset on this cloud is returned unchanged.
export function signDocumentUrl(storedUrl: string): string {
  if (!isCloudinaryConfigured) return storedUrl;
  const asset = parseAssetUrl(storedUrl);
  if (
    asset?.deliveryType !== 'private' ||
    asset.cloudName !== env.CLOUDINARY_CLOUD_NAME
  ) {
    return storedUrl;
  }
  return cloudinary.utils.private_download_url(
    decodeURIComponent(asset.publicId),
    asset.format,
    {
      resource_type: 'image',
      type: 'private',
      expires_at: Math.floor(Date.now() / 1000) + DOCUMENT_LINK_TTL_SECONDS,
    },
  );
}

export async function deleteCloudinaryAsset(
  publicId: string,
  deliveryType: 'upload' | 'private' = 'upload',
): Promise<boolean> {
  if (!isCloudinaryConfigured) {
    throw new AppError('Uploads are not configured', 503);
  }
  try {
    const result = await cloudinary.uploader.destroy(publicId, {
      resource_type: 'image',
      type: deliveryType,
    });
    return result.result === 'ok';
  } catch (error) {
    console.error(
      'Cloudinary delete failed:',
      (error as { message?: string })?.message,
    );
    throw new AppError('Upload service unavailable', 502);
  }
}
