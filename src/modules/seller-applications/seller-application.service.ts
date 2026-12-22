// Seller approval workflow business logic (docs/07 §3.8, docs/08 §4.1).
// Creating an application never changes the user's role — approval does.

import { ObjectId, type Collection } from 'mongodb';
import { getDb } from '../../config/db.js';
import { AppError } from '../../utils/app-error.js';
import type { CreateSellerApplicationInput } from './seller-application.validation.js';

export interface SellerApplicationDocument {
  _id: ObjectId;
  userId: ObjectId;
  businessName: string;
  businessDescription: string;
  nidOrDocument: string;
  status: 'pending' | 'approved' | 'rejected';
  source: 'registration' | 'upgrade' | 'admin_promotion';
  reviewedBy?: ObjectId;
  reviewedAt?: Date;
  rejectionReason?: string;
  createdAt: Date;
}

function applications(): Collection<SellerApplicationDocument> {
  return getDb().collection<SellerApplicationDocument>('sellerApplications');
}

export async function ensureSellerApplicationIndexes(): Promise<void> {
  // At most one pending application per user, enforced by the database.
  await applications().createIndex(
    { userId: 1, status: 1 },
    {
      unique: true,
      partialFilterExpression: { status: 'pending' },
    },
  );
  await applications().createIndex({ status: 1, createdAt: -1 });
}

export interface SellerApplicationRequester {
  id: string;
  role: string;
  sellerStatus: string | null;
}

export async function createSellerApplication(
  requester: SellerApplicationRequester,
  input: CreateSellerApplicationInput,
): Promise<SellerApplicationDocument> {
  const userOid = new ObjectId(requester.id);

  if (requester.role === 'admin') {
    throw new AppError('Administrators cannot apply to become sellers', 403);
  }
  if (
    requester.role === 'seller' &&
    (requester.sellerStatus === 'approved' ||
      requester.sellerStatus === 'suspended')
  ) {
    throw new AppError('Your account already has seller access', 403);
  }

  const pending = await applications().findOne(
    { userId: userOid, status: 'pending' },
    { projection: { _id: 1 } },
  );
  if (pending) {
    throw new AppError('A pending seller application already exists', 409);
  }

  const document: SellerApplicationDocument = {
    _id: new ObjectId(),
    userId: userOid,
    businessName: input.businessName,
    businessDescription: input.businessDescription,
    nidOrDocument: input.nidOrDocument,
    status: 'pending',
    // Registration-as-seller (Path A: the account was created seller/pending
    // by the Better Auth sign-up hook) vs an existing buyer upgrading (Path B).
    source: requester.role === 'seller' ? 'registration' : 'upgrade',
    createdAt: new Date(),
  };

  const result = await applications().insertOne(document);
  const created = await applications().findOne({ _id: result.insertedId });
  if (!created) {
    throw new AppError('Failed to submit seller application', 500);
  }
  return created;
}
