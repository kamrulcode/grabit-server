// Wishlist business logic (docs/07 §2/§3.1, docs/08 §10).
// Invariants enforced here:
//  - The wishlist is the `users.wishlist` ObjectId array — there is no
//    separate collection, and the owner is ALWAYS the token user: no
//    endpoint accepts a userId, so nobody can read or mutate another
//    user's saved list. Guests get 401 from the authenticate middleware.
//  - Saves use `$addToSet` semantics (idempotent, no duplicates) and
//    removals `$pull`.
//  - Reads populate listings and filter OUT soft-deleted ones; sold (or
//    otherwise not-approved) items stay visible but are flagged
//    unavailable rather than silently disappearing.
//  - Price-drop detection: when a listing's price decreases, every user
//    who saved it (except the seller) receives a `price_drop`
//    notification. Called from the listing edit path after the price
//    write has committed; failures here never fail the edit itself.
import { ObjectId } from 'mongodb';
import { getDb } from '../../config/db.js';
import { AppError } from '../../utils/app-error.js';
import type { ListingDocument } from '../listings/listing.service.js';

type UserCollectionName = 'users' | 'user';

interface WishlistUserDocument {
  _id: ObjectId;
  wishlist?: unknown[];
}

export interface WishlistListingResponse {
  _id: ObjectId;
  title: string;
  description: string;
  images: string[];
  price: number;
  priceFormatted: string;
  condition: string;
  location: string;
  status: string;
  isFeatured: boolean;
  views: number;
  isAvailable: boolean;
  unavailable: boolean;
  category: { _id: ObjectId; name: string; slug: string } | null;
  seller: { _id: ObjectId; name?: string; businessName?: string } | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface AddWishlistResponse extends WishlistListingResponse {
  listingId: string;
  isSaved: true;
}

function formatBdt(pricePoisha: number): string {
  return `৳ ${Math.round(pricePoisha / 100).toLocaleString('en-US')}`;
}

function userCollection(name: UserCollectionName) {
  return getDb().collection<WishlistUserDocument>(name);
}

interface FoundOwner {
  collection: UserCollectionName;
  user: WishlistUserDocument;
}

async function findWishlistOwner(
  userId: string,
): Promise<FoundOwner | null> {
  if (!ObjectId.isValid(userId)) return null;
  const oid = new ObjectId(userId);
  for (const name of ['users', 'user'] as const) {
    const user = await userCollection(name).findOne({ _id: oid });
    if (user) return { collection: name, user };
  }
  return null;
}

// Wishlist entries are ObjectIds, but tolerate hex strings seeded by
// other writers (Better Auth era data) when reading and removing.
function wishlistHexIds(user: WishlistUserDocument): string[] {
  if (!Array.isArray(user.wishlist)) return [];
  const seen = new Set<string>();
  for (const entry of user.wishlist) {
    const hex =
      entry instanceof ObjectId
        ? entry.toHexString()
        : typeof entry === 'string' && /^[0-9a-fA-F]{24}$/.test(entry)
          ? entry.toLowerCase()
          : null;
    if (hex) seen.add(hex);
  }
  return [...seen];
}

interface PartyDocument {
  _id: ObjectId;
  name?: string;
  businessName?: string;
}

async function buildListingResponses(
  listingDocs: ListingDocument[],
): Promise<Map<string, WishlistListingResponse>> {
  const byId = new Map<string, WishlistListingResponse>();
  if (listingDocs.length === 0) return byId;
  const db = getDb();

  const categoryIds = [...new Set(listingDocs.map((l) => l.categoryId.toHexString()))].map(
    (hex) => new ObjectId(hex),
  );
  const sellerIds = [...new Set(listingDocs.map((l) => l.sellerId.toHexString()))].map(
    (hex) => new ObjectId(hex),
  );

  const [categoryDocs, sellerDocs] = await Promise.all([
    db
      .collection<{ _id: ObjectId; name: string; slug: string }>('categories')
      .find({ _id: { $in: categoryIds } }, { projection: { name: 1, slug: 1 } })
      .toArray(),
    (async () => {
      const found = new Map<string, PartyDocument>();
      for (const name of ['users', 'user'] as const) {
        const missing = sellerIds.filter((id) => !found.has(id.toHexString()));
        if (missing.length === 0) break;
        for (const doc of await db
          .collection<PartyDocument>(name)
          .find({ _id: { $in: missing } })
          .toArray()) {
          found.set(doc._id.toHexString(), doc);
        }
      }
      return found;
    })(),
  ]);
  const categoryById = new Map(categoryDocs.map((c) => [c._id.toHexString(), c]));

  for (const listing of listingDocs) {
    const category = categoryById.get(listing.categoryId.toHexString());
    const seller = sellerDocs.get(listing.sellerId.toHexString());
    const isAvailable = listing.status === 'approved' && !listing.isDeleted;
    byId.set(listing._id.toHexString(), {
      _id: listing._id,
      title: listing.title,
      description: listing.description,
      images: listing.images,
      price: listing.price,
      priceFormatted: formatBdt(listing.price),
      condition: listing.condition,
      location: listing.location,
      status: listing.status,
      isFeatured: listing.isFeatured,
      views: listing.views,
      isAvailable,
      unavailable: !isAvailable,
      category: category
        ? { _id: category._id, name: category.name, slug: category.slug }
        : null,
      seller: seller
        ? {
            _id: seller._id,
            ...(seller.name !== undefined ? { name: seller.name } : {}),
            ...(seller.businessName !== undefined
              ? { businessName: seller.businessName }
              : {}),
          }
        : null,
      createdAt: listing.createdAt,
      updatedAt: listing.updatedAt,
    });
  }
  return byId;
}

// ---------------------------------------------------------------------------
// Read / add / remove / check (docs/08 §10)
// ---------------------------------------------------------------------------

export async function getWishlist(
  userId: string,
): Promise<WishlistListingResponse[]> {
  const owner = await findWishlistOwner(userId);
  if (!owner) throw new AppError('User not found', 404);

  const hexIds = wishlistHexIds(owner.user);
  if (hexIds.length === 0) return [];

  const docs = await getDb()
    .collection<ListingDocument>('listings')
    .find({ _id: { $in: hexIds.map((hex) => new ObjectId(hex)) } })
    .toArray();
  const byId = await buildListingResponses(
    docs.filter((d) => !d.isDeleted),
  );

  // Preserve the order items were saved in.
  return hexIds
    .map((hex) => byId.get(hex))
    .filter((entry): entry is WishlistListingResponse => Boolean(entry));
}

export async function addToWishlist(
  userId: string,
  listingId: string,
): Promise<AddWishlistResponse> {
  const listing = await getDb()
    .collection<ListingDocument>('listings')
    .findOne({ _id: new ObjectId(listingId) });
  if (!listing || listing.isDeleted) {
    throw new AppError('Listing not found', 404);
  }

  const owner = await findWishlistOwner(userId);
  if (!owner) throw new AppError('User not found', 404);

  const alreadySaved = wishlistHexIds(owner.user).includes(
    listing._id.toHexString(),
  );
  if (!alreadySaved) {
    // $addToSet: saving twice is a no-op, never a duplicate entry.
    await userCollection(owner.collection).updateOne(
      { _id: owner.user._id },
      { $addToSet: { wishlist: listing._id } },
    );
  }

  const byId = await buildListingResponses([listing]);
  const summary = byId.get(listing._id.toHexString()) as WishlistListingResponse;
  return {
    ...summary,
    listingId: listing._id.toHexString(),
    isSaved: true,
  };
}

export async function removeFromWishlist(
  userId: string,
  listingId: string,
): Promise<{ listingId: string; isSaved: false }> {
  const owner = await findWishlistOwner(userId);
  if (!owner) throw new AppError('User not found', 404);

  const oid = new ObjectId(listingId);
  const col = userCollection(owner.collection);
  await col.updateOne({ _id: owner.user._id }, { $pull: { wishlist: oid } });
  // Tolerate hex-string entries seeded by other writers.
  await col.updateOne(
    { _id: owner.user._id },
    { $pull: { wishlist: listingId.toLowerCase() } },
  );
  return { listingId, isSaved: false };
}

export async function checkWishlist(
  userId: string,
  listingId: string,
): Promise<{ listingId: string; isSaved: boolean; inWishlist: boolean }> {
  const owner = await findWishlistOwner(userId);
  const isSaved = owner
    ? wishlistHexIds(owner.user).includes(listingId.toLowerCase())
    : false;
  return { listingId, isSaved, inWishlist: isSaved };
}

// ---------------------------------------------------------------------------
// Price-drop detection + notification generation
// ---------------------------------------------------------------------------

export interface PriceDropNotificationInput {
  listingId: ObjectId;
  listingTitle: string;
  sellerId: ObjectId;
  oldPricePoisha: number;
  newPricePoisha: number;
}

export async function notifyWishlistPriceDrop(
  input: PriceDropNotificationInput,
): Promise<number> {
  if (input.newPricePoisha >= input.oldPricePoisha) return 0;

  const db = getDb();
  const recipients = new Map<string, ObjectId>();
  const hex = input.listingId.toHexString();
  for (const name of ['users', 'user'] as const) {
    const found = await db
      .collection<WishlistUserDocument>(name)
      .find({
        $or: [{ wishlist: input.listingId }, { wishlist: hex }],
      })
      .toArray();
    for (const user of found) {
      recipients.set(user._id.toHexString(), user._id);
    }
  }
  // Never notify the seller about their own price change.
  recipients.delete(input.sellerId.toHexString());

  const now = new Date();
  let sent = 0;
  for (const recipientId of recipients.values()) {
    try {
      await db.collection('notifications').insertOne({
        recipientId,
        type: 'price_drop',
        title: 'Price drop on a saved item',
        message: `The price of "${input.listingTitle}" dropped from ${formatBdt(input.oldPricePoisha)} to ${formatBdt(input.newPricePoisha)}.`,
        link: `/listings/${hex}`,
        relatedId: input.listingId,
        isRead: false,
        createdAt: now,
      });
      sent += 1;
    } catch (error) {
      console.error('Failed to emit price-drop notification:', error);
    }
  }
  return sent;
}
