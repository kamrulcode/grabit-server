// Sample marketplace listings for the existing categories and approved sellers.
//
//   npm run seed:listings               adds the samples that are missing
//   npm run seed:listings -- --dry-run  only reports what it would add
//
// Safe to run again: every sample has a fixed _id and is only ever inserted,
// so nothing is duplicated and later edits are left alone. It creates no users,
// orders or payments, and writes to the database named by MONGODB_URI and
// MONGODB_DB_NAME.

import { createHash } from 'node:crypto';
import { v2 as cloudinary } from 'cloudinary';
import { ObjectId } from 'mongodb';
import { isCloudinaryConfigured } from '../src/config/cloudinary.js';
import { connectDb, disconnectDb } from '../src/config/db.js';
import type { ListingDocument } from '../src/modules/listings/listing.service.js';
import { samples, type SampleImage } from './sample-listings.js';

const DRY_RUN = process.argv.includes('--dry-run');
const DAY_MS = 24 * 60 * 60 * 1000;

const sampleId = (key: string): ObjectId =>
  new ObjectId(
    createHash('sha1').update(`grabit-sample:${key}`).digest('hex').slice(0, 24),
  );

/**
 * A photo already in the Cloudinary account, or one of our drawings uploaded to
 * it once. `null` when this account has no such photo.
 */
async function imageUrl(key: string, image: SampleImage): Promise<string | null> {
  if ('cloudinaryId' in image) {
    try {
      const asset = await cloudinary.api.resource(image.cloudinaryId);
      return asset.secure_url as string;
    } catch (error) {
      const status = (error as { error?: { http_code?: number } }).error?.http_code;
      if (status === 404) return null;
      throw error;
    }
  }
  const asset = await cloudinary.uploader.upload(
    `data:image/svg+xml;base64,${Buffer.from(image.svg).toString('base64')}`,
    { public_id: `grabit/samples/${key}`, overwrite: false, format: 'png' },
  );
  return asset.secure_url;
}

async function seed(): Promise<void> {
  if (!isCloudinaryConfigured) {
    throw new Error('Cloudinary is not configured; listings need image URLs.');
  }
  const db = await connectDb();
  const listings = db.collection<ListingDocument>('listings');

  // Listings belong to sellers an admin has approved. None are invented here.
  const sellers = await db
    .collection('users')
    .find(
      { role: 'seller', sellerStatus: 'approved', isBanned: { $ne: true } },
      { projection: { _id: 1 } },
    )
    .sort({ _id: 1 })
    .toArray();
  if (sellers.length === 0) {
    throw new Error(
      'No approved seller exists. Approve a seller application first, then run this again.',
    );
  }

  const categories = new Map(
    (
      await db
        .collection<{ _id: ObjectId; slug: string }>('categories')
        .find({ isActive: true }, { projection: { slug: 1 } })
        .toArray()
    ).map((category) => [category.slug, category._id]),
  );

  let added = 0;
  let present = 0;
  const skipped: string[] = [];

  for (const [index, sample] of samples.entries()) {
    const categoryId = categories.get(sample.category);
    if (!categoryId) {
      skipped.push(`${sample.key}: no active category "${sample.category}"`);
      continue;
    }
    const _id = sampleId(sample.key);
    const sellerId = sellers[index % sellers.length]!._id;
    const existing = await listings.findOne(
      { $or: [{ _id }, { sellerId, title: sample.title }] },
      { projection: { _id: 1 } },
    );
    if (existing) {
      present += 1;
      continue;
    }
    if (DRY_RUN) {
      added += 1;
      continue;
    }

    const url = await imageUrl(sample.key, sample.image);
    if (!url) {
      skipped.push(`${sample.key}: its photo is not in this Cloudinary account`);
      continue;
    }
    const createdAt = new Date(Date.now() - sample.daysAgo * DAY_MS);
    const result = await listings.updateOne(
      { _id },
      {
        $setOnInsert: {
          _id,
          title: sample.title,
          description: sample.description,
          images: [url],
          price: sample.priceTaka * 100,
          categoryId,
          condition: sample.condition,
          location: sample.location,
          sellerId,
          status: 'approved',
          isFeatured: sample.featured === true,
          views: 0,
          isDeleted: false,
          createdAt,
          updatedAt: createdAt,
        },
      },
      { upsert: true },
    );
    added += result.upsertedCount;
  }

  console.log(
    `${DRY_RUN ? 'Dry run, would add' : 'Added'} ${added} listing(s) to "${db.databaseName}" for ${sellers.length} approved seller(s); ${present} already there.`,
  );
  for (const reason of skipped) console.warn(`Skipped ${reason}`);
}

try {
  await seed();
} catch (error) {
  console.error((error as Error).message ?? error);
  process.exitCode = 1;
} finally {
  await disconnectDb();
}
