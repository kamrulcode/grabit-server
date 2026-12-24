// User business logic (docs/07 §3.1, docs/08 §3).
// Role changes happen only here, server-side: promote/suspend/ban are admin
// actions, and promotion writes the user update, the audit application row,
// and the notification atomically (docs/08 §4.5 pattern, docs/03 §5.5).

import { ObjectId, type ClientSession, type Collection, type Document } from 'mongodb';
import { getDb } from '../../config/db.js';
import type { PaginationMeta } from '../../utils/api-response.js';
import { AppError } from '../../utils/app-error.js';
import { runInTransaction } from '../../utils/transaction.js';
import { escapeRegExp } from '../../utils/validation.js';
import { sendSellerApplicationApprovedEmail } from '../notifications/email.service.js';
import type {
  ListUsersQuery,
  PromoteToSellerInput,
  UpdateMyProfileInput,
} from './user.validation.js';

export interface UserDocument {
  _id: ObjectId;
  name?: string;
  email?: string;
  image?: string;
  profileImage?: string;
  phone?: string;
  address?: string;
  role?: string;
  sellerStatus?: string;
  businessName?: string;
  businessDescription?: string;
  isBanned?: boolean;
  wishlist?: unknown;
  ratingAvg?: number;
  ratingCount?: number;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface UserProfileResponse {
  _id: ObjectId;
  name?: string;
  email?: string;
  profileImage?: string;
  phone?: string;
  address?: string;
  role: string;
  sellerStatus: string | null;
  businessName?: string;
  businessDescription?: string;
  isBanned: boolean;
  wishlistCount: number;
  ratingAvg: number;
  ratingCount: number;
  createdAt?: Date;
  updatedAt?: Date;
}

type UserCollectionName = 'users' | 'user';

interface FoundUser {
  user: UserDocument;
  collection: UserCollectionName;
}

function userCollection(name: UserCollectionName): Collection<UserDocument> {
  return getDb().collection<UserDocument>(name);
}

async function findUser(
  id: string,
  session?: ClientSession,
): Promise<FoundUser | null> {
  if (!ObjectId.isValid(id)) return null;
  const oid = new ObjectId(id);
  for (const name of ['users', 'user'] as const) {
    const user = await userCollection(name).findOne(
      { _id: oid },
      session ? { session } : {},
    );
    if (user) return { user, collection: name };
  }
  return null;
}

export async function ensureUserIndexes(): Promise<void> {
  const col = userCollection('users');
  await col.createIndex({ role: 1, sellerStatus: 1 });
  await col.createIndex({ name: 'text', email: 'text' });
}

export function toProfileResponse(user: UserDocument): UserProfileResponse {
  const role =
    user.role === 'admin' || user.role === 'seller' ? user.role : 'user';
  const response: UserProfileResponse = {
    _id: user._id,
    role,
    sellerStatus:
      role === 'seller' && user.sellerStatus ? user.sellerStatus : null,
    isBanned: user.isBanned ?? false,
    wishlistCount: Array.isArray(user.wishlist) ? user.wishlist.length : 0,
    ratingAvg: user.ratingAvg ?? 0,
    ratingCount: user.ratingCount ?? 0,
  };
  if (user.name !== undefined) response.name = user.name;
  if (user.email !== undefined) response.email = user.email;
  const profileImage = user.profileImage ?? user.image;
  if (profileImage !== undefined) response.profileImage = profileImage;
  if (user.phone !== undefined) response.phone = user.phone;
  if (user.address !== undefined) response.address = user.address;
  if (user.businessName !== undefined) response.businessName = user.businessName;
  if (user.businessDescription !== undefined) {
    response.businessDescription = user.businessDescription;
  }
  if (user.createdAt !== undefined) response.createdAt = user.createdAt;
  if (user.updatedAt !== undefined) response.updatedAt = user.updatedAt;
  return response;
}

export async function getMyProfile(userId: string): Promise<UserProfileResponse> {
  const found = await findUser(userId);
  if (!found) throw new AppError('User not found', 404);
  return toProfileResponse(found.user);
}

export async function updateMyProfile(
  userId: string,
  input: UpdateMyProfileInput,
): Promise<UserProfileResponse> {
  const found = await findUser(userId);
  if (!found) throw new AppError('User not found', 404);

  // Explicit allowlist (docs/08 §3.2): role/toggles in the body never reach
  // this object — the validation schema already stripped them. Business
  // fields are accepted only for sellers.
  const updates: Partial<UserDocument> = { updatedAt: new Date() };
  if (input.name !== undefined) updates.name = input.name;
  if (input.phone !== undefined) updates.phone = input.phone;
  if (input.address !== undefined) updates.address = input.address;
  if (input.profileImage !== undefined) {
    // Better Auth reads `image`; keep both views of the avatar in step.
    updates.profileImage = input.profileImage;
    updates.image = input.profileImage;
  }
  if (found.user.role === 'seller') {
    if (input.businessName !== undefined) updates.businessName = input.businessName;
    if (input.businessDescription !== undefined) {
      updates.businessDescription = input.businessDescription;
    }
  }

  await userCollection(found.collection).updateOne(
    { _id: found.user._id },
    { $set: updates },
  );
  return toProfileResponse({ ...found.user, ...updates });
}

export interface AdminUserListItem extends UserProfileResponse {
  orderCount: number;
}

const SORT_SPECS: Record<string, Document> = {
  createdAt: { createdAt: 1 },
  '-createdAt': { createdAt: -1 },
  name: { name: 1 },
  '-name': { name: -1 },
};

export async function listUsers(
  query: ListUsersQuery,
): Promise<{ data: AdminUserListItem[]; meta: PaginationMeta }> {
  const filter: Document = { role: query.role ?? 'user' };
  if (query.sellerStatus) filter.sellerStatus = query.sellerStatus;
  if (query.isBanned !== undefined) filter.isBanned = query.isBanned;
  if (query.search) {
    const regex = escapeRegExp(query.search);
    filter.$or = [
      { name: { $regex: regex, $options: 'i' } },
      { email: { $regex: regex, $options: 'i' } },
    ];
  }

  const sort = SORT_SPECS[query.sort] as Document;
  const loadPage = async (name: UserCollectionName) => {
    const col = userCollection(name);
    const [docs, total] = await Promise.all([
      col
        .find(filter)
        .sort(sort)
        .skip((query.page - 1) * query.limit)
        .limit(query.limit)
        .toArray(),
      col.countDocuments(filter),
    ]);
    return { docs, total };
  };

  let { docs, total } = await loadPage('users');
  if (total === 0) {
    ({ docs, total } = await loadPage('user'));
  }

  const ids = docs.map((d) => d._id);
  const countRows = ids.length
    ? await getDb()
        .collection('orders')
        .aggregate<{ _id: ObjectId; count: number }>([
          { $match: { buyerId: { $in: ids } } },
          { $group: { _id: '$buyerId', count: { $sum: 1 } } },
        ])
        .toArray()
    : [];
  const orderCountById = new Map(
    countRows.map((row) => [row._id.toHexString(), row.count]),
  );

  return {
    data: docs.map((doc) => ({
      ...toProfileResponse(doc),
      orderCount: orderCountById.get(doc._id.toHexString()) ?? 0,
    })),
    meta: {
      page: query.page,
      limit: query.limit,
      total,
      totalPages: total === 0 ? 0 : Math.ceil(total / query.limit),
    },
  };
}

export async function getUserByIdForAdmin(id: string) {
  const found = await findUser(id);
  if (!found) throw new AppError('User not found', 404);
  const oid = found.user._id;
  const db = getDb();

  const [orderCount, spentRows, listingCount, salesCount, reviewCount, recentOrders] =
    await Promise.all([
      db.collection('orders').countDocuments({ buyerId: oid }),
      db
        .collection('orders')
        .aggregate<{ totalSpent: number }>([
          { $match: { buyerId: oid, paymentStatus: 'paid' } },
          { $group: { _id: null, totalSpent: { $sum: '$amount' } } },
        ])
        .toArray(),
      db.collection('listings').countDocuments({
        sellerId: oid,
        isDeleted: { $ne: true },
      }),
      db.collection('orders').countDocuments({ sellerId: oid }),
      db.collection('reviews').countDocuments({ sellerId: oid }),
      db
        .collection('orders')
        .find({ buyerId: oid })
        .sort({ createdAt: -1 })
        .limit(10)
        .toArray(),
    ]);

  return {
    ...toProfileResponse(found.user),
    stats: {
      orderCount,
      totalSpent: spentRows[0]?.totalSpent ?? 0,
      listingCount,
      salesCount,
      reviewCount,
    },
    recentOrders,
  };
}

async function setBanned(
  adminId: string,
  targetId: string,
  banned: boolean,
): Promise<{ _id: ObjectId; isBanned: boolean }> {
  const found = await findUser(targetId);
  if (!found) throw new AppError('User not found', 404);

  if (banned && targetId === adminId) {
    throw new AppError('You cannot ban your own account', 403);
  }
  if (banned && found.user.role === 'admin') {
    throw new AppError('Administrators cannot be banned', 403);
  }
  if ((found.user.isBanned ?? false) === banned) {
    throw new AppError(banned ? 'User is already banned' : 'User is not banned', 409);
  }

  await userCollection(found.collection).updateOne(
    { _id: found.user._id },
    { $set: { isBanned: banned, updatedAt: new Date() } },
  );
  return { _id: found.user._id, isBanned: banned };
}

export const banUser = (adminId: string, targetId: string) =>
  setBanned(adminId, targetId, true);
export const unbanUser = (adminId: string, targetId: string) =>
  setBanned(adminId, targetId, false);

export async function suspendUser(
  targetId: string,
): Promise<{ _id: ObjectId; role: string; sellerStatus: string }> {
  const found = await findUser(targetId);
  if (!found) throw new AppError('User not found', 404);
  if (found.user.role !== 'seller' || found.user.sellerStatus !== 'approved') {
    throw new AppError('Only approved sellers can be suspended', 409);
  }

  await userCollection(found.collection).updateOne(
    { _id: found.user._id },
    { $set: { sellerStatus: 'suspended', updatedAt: new Date() } },
  );
  return { _id: found.user._id, role: 'seller', sellerStatus: 'suspended' };
}

export async function promoteUserToSeller(
  adminId: string,
  targetId: string,
  input: PromoteToSellerInput,
): Promise<{ _id: ObjectId; role: string; sellerStatus: string }> {
  const adminOid = new ObjectId(adminId);

  const result = await runInTransaction(async (session) => {
    const found = await findUser(targetId, session);
    if (!found) throw new AppError('User not found', 404);
    // Also the reinstatement path for suspended or rejected sellers
    // (docs/08 §3.7).
    const canPromote =
      found.user.role !== 'admin' &&
      (found.user.role !== 'seller' ||
        found.user.sellerStatus === 'suspended' ||
        found.user.sellerStatus === 'rejected');
    if (!canPromote) {
      throw new AppError('User is already a seller or an administrator', 409);
    }

    const now = new Date();
    const userUpdate: Document = {
      role: 'seller',
      sellerStatus: 'approved',
      updatedAt: now,
    };
    if (input.businessName !== undefined) userUpdate.businessName = input.businessName;
    if (input.businessDescription !== undefined) {
      userUpdate.businessDescription = input.businessDescription;
    }

    const sessionOption = session ? { session } : {};
    await userCollection(found.collection).updateOne(
      { _id: found.user._id },
      { $set: userUpdate },
      sessionOption,
    );

    // An application still waiting for review is settled by this promotion.
    await getDb()
      .collection('sellerApplications')
      .updateMany(
        { userId: found.user._id, status: 'pending' },
        { $set: { status: 'approved', reviewedBy: adminOid, reviewedAt: now } },
        sessionOption,
      );

    const applicationId = new ObjectId();
    await getDb()
      .collection('sellerApplications')
      .insertOne(
        {
          _id: applicationId,
          userId: found.user._id,
          businessName: input.businessName ?? found.user.businessName ?? '',
          businessDescription:
            input.businessDescription ?? found.user.businessDescription ?? '',
          nidOrDocument: '',
          status: 'approved',
          source: 'admin_promotion',
          reviewedBy: adminOid,
          reviewedAt: now,
          createdAt: now,
        },
        sessionOption,
      );

    await getDb()
      .collection('notifications')
      .insertOne(
        {
          recipientId: found.user._id,
          type: 'seller_application_approved',
          title: 'Seller account approved',
          message:
            'An administrator promoted your account to a seller. You can start listing items now.',
          link: '/dashboard/seller',
          relatedId: applicationId,
          isRead: false,
          createdAt: now,
        },
        sessionOption,
      );

    return {
      _id: found.user._id,
      role: 'seller' as const,
      sellerStatus: 'approved' as const,
    };
  });
  await sendSellerApplicationApprovedEmail(result._id);
  return result;
}
