// Seller approval workflow business logic (docs/07 §3.8, docs/08 §4.1).
// Creating an application never changes the user's role — approval does.

import { ObjectId, type ClientSession, type Collection, type Document } from 'mongodb';
import { parseAssetUrl, signDocumentUrl } from '../../config/cloudinary.js';
import { getDb } from '../../config/db.js';
import type { PaginationMeta } from '../../utils/api-response.js';
import { AppError } from '../../utils/app-error.js';
import { runInTransaction } from '../../utils/transaction.js';
import { escapeRegExp } from '../../utils/validation.js';
import {
  sendSellerApplicationApprovedEmail,
  sendSellerApplicationRejectedEmail,
} from '../notifications/email.service.js';
import type {
  CreateSellerApplicationInput,
  ListSellerApplicationsQuery,
  RejectSellerApplicationInput,
} from './seller-application.validation.js';

export interface SellerApplicationDocument {
  _id: ObjectId;
  userId: ObjectId;
  businessName: string;
  businessDescription: string;
  nidOrDocument: string;
  // Absent on applications filed before uploads recorded them.
  documentUrl?: string;
  documentPublicId?: string;
  documentFileName?: string;
  documentFileType?: string;
  status: 'pending' | 'approved' | 'rejected';
  source: 'registration' | 'upgrade' | 'admin_promotion';
  reviewedBy?: ObjectId;
  reviewedAt?: Date;
  rejectionReason?: string;
  createdAt: Date;
}

const DOCUMENT_MIME_TYPES: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  pdf: 'application/pdf',
};

// The id and type are read from the URL rather than taken from the request,
// so they cannot disagree with the file it points to.
function documentFields(url: string, fileName: string | undefined) {
  const asset = parseAssetUrl(url);
  const fileType = DOCUMENT_MIME_TYPES[asset?.format.toLowerCase() ?? ''];
  return {
    documentUrl: url,
    ...(asset ? { documentPublicId: asset.publicId } : {}),
    ...(fileName ? { documentFileName: fileName } : {}),
    ...(fileType ? { documentFileType: fileType } : {}),
  };
}

// Where the document is, and what it is called, goes only to an admin reading
// one application.
function withoutDocument({
  nidOrDocument,
  documentUrl,
  documentPublicId,
  documentFileName,
  documentFileType,
  ...rest
}: SellerApplicationDocument) {
  return rest;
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
    ...documentFields(input.nidOrDocument, input.documentFileName),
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

// ---------------------------------------------------------------------------
// Own status, admin queue, detail, approve/reject (docs/08 §4.2–4.6)
// ---------------------------------------------------------------------------

interface ApplicantSummary {
  _id: ObjectId;
  name?: string;
  email?: string;
  profileImage?: string;
}

type UserCollectionName = 'users' | 'user';

function userCollection(name: UserCollectionName) {
  return getDb().collection<Document & { _id: ObjectId }>(name);
}

async function fetchUsersByIds(ids: ObjectId[]): Promise<Map<string, Document & { _id: ObjectId }>> {
  const byId = new Map<string, Document & { _id: ObjectId }>();
  if (ids.length === 0) return byId;
  for (const doc of await userCollection('users').find({ _id: { $in: ids } }).toArray()) {
    byId.set(doc._id.toHexString(), doc);
  }
  const missing = ids.filter((id) => !byId.has(id.toHexString()));
  if (missing.length > 0) {
    for (const doc of await userCollection('user').find({ _id: { $in: missing } }).toArray()) {
      byId.set(doc._id.toHexString(), doc);
    }
  }
  return byId;
}

function toApplicantSummary(
  doc: (Document & { _id: ObjectId }) | undefined,
): ApplicantSummary | null {
  if (!doc) return null;
  const summary: ApplicantSummary = { _id: doc._id };
  if (typeof doc.name === 'string') summary.name = doc.name;
  if (typeof doc.email === 'string') summary.email = doc.email;
  const profileImage = doc.profileImage ?? doc.image;
  if (typeof profileImage === 'string') summary.profileImage = profileImage;
  return summary;
}

export type MySellerApplicationResponse = ReturnType<typeof withoutDocument>;

export async function getMySellerApplication(
  userId: string,
): Promise<MySellerApplicationResponse | null> {
  const application = await applications()
    .find({ userId: new ObjectId(userId) })
    .sort({ createdAt: -1 })
    .limit(1)
    .toArray()
    .then((rows) => rows[0] ?? null);
  // The applicant never gets their own document URL back (docs/08 §4.2).
  return application ? withoutDocument(application) : null;
}

export interface AdminSellerApplicationListItem
  extends MySellerApplicationResponse {
  applicant: ApplicantSummary | null;
}

export async function listSellerApplications(
  query: ListSellerApplicationsQuery,
): Promise<{ data: AdminSellerApplicationListItem[]; meta: PaginationMeta }> {
  const filter: Document = { status: query.status };

  if (query.search) {
    const regex = escapeRegExp(query.search);
    const searchFilter = {
      $or: [
        { name: { $regex: regex, $options: 'i' } },
        { email: { $regex: regex, $options: 'i' } },
      ],
    };
    const matchedIds = new Set<string>();
    for (const name of ['users', 'user'] as const) {
      const docs = await userCollection(name)
        .find(searchFilter, { projection: { _id: 1 } })
        .toArray();
      for (const doc of docs) matchedIds.add(doc._id.toHexString());
    }
    filter.userId = {
      $in: [...matchedIds].map((hex) => new ObjectId(hex)),
    };
  }

  const col = applications();
  const [docs, total] = await Promise.all([
    col
      .find(filter)
      .sort({ createdAt: 1 })
      .skip((query.page - 1) * query.limit)
      .limit(query.limit)
      .toArray(),
    col.countDocuments(filter),
  ]);

  const applicants = await fetchUsersByIds(docs.map((d) => d.userId));
  const data = docs.map((doc) => ({
    ...withoutDocument(doc),
    applicant: toApplicantSummary(applicants.get(doc.userId.toHexString())),
  }));

  return {
    data,
    meta: {
      page: query.page,
      limit: query.limit,
      total,
      totalPages: total === 0 ? 0 : Math.ceil(total / query.limit),
    },
  };
}

export async function getSellerApplicationById(id: string) {
  const oid = new ObjectId(id);
  const application = await applications().findOne({ _id: oid });
  if (!application) {
    throw new AppError('Seller application not found', 404);
  }

  const applicants = await fetchUsersByIds([application.userId]);
  const previousApplications = await applications()
    .find({ userId: application.userId, _id: { $ne: oid } })
    .sort({ createdAt: -1 })
    .limit(10)
    .toArray();

  return {
    ...application,
    nidOrDocument: signDocumentUrl(application.nidOrDocument),
    ...(application.documentUrl
      ? { documentUrl: signDocumentUrl(application.documentUrl) }
      : {}),
    applicant: toApplicantSummary(applicants.get(application.userId.toHexString())),
    previousApplications: previousApplications.map(withoutDocument),
  };
}

async function findUserIn(
  userId: ObjectId,
  session?: ClientSession,
): Promise<{ doc: Document & { _id: ObjectId }; collection: UserCollectionName } | null> {
  const sessionOption = session ? { session } : {};
  for (const name of ['users', 'user'] as const) {
    const doc = await userCollection(name).findOne({ _id: userId }, sessionOption);
    if (doc) return { doc, collection: name };
  }
  return null;
}

async function notifyApplicant(
  userId: ObjectId,
  type: 'seller_application_approved' | 'seller_application_rejected',
  title: string,
  message: string,
  link: string,
  relatedId: ObjectId,
  session?: ClientSession,
  now: Date = new Date(),
): Promise<void> {
  await getDb()
    .collection('notifications')
    .insertOne(
      {
        recipientId: userId,
        type,
        title,
        message,
        link,
        relatedId,
        isRead: false,
        createdAt: now,
      },
      session ? { session } : {},
    );
}

export interface ApproveSellerApplicationResult {
  application: {
    _id: ObjectId;
    status: string;
    reviewedBy: ObjectId;
    reviewedAt: Date;
  };
  user: { _id: ObjectId; role: string; sellerStatus: string };
}

export async function approveSellerApplication(
  id: string,
  adminId: string,
): Promise<ApproveSellerApplicationResult> {
  const oid = new ObjectId(id);
  const adminOid = new ObjectId(adminId);

  const result = await runInTransaction(async (session) => {
    const sessionOption = session ? { session } : {};
    const application = await applications().findOne(
      { _id: oid },
      sessionOption,
    );
    if (!application) {
      throw new AppError('Seller application not found', 404);
    }
    if (application.status !== 'pending') {
      throw new AppError('Seller application has already been reviewed', 409);
    }

    const foundUser = await findUserIn(application.userId, session);
    if (!foundUser) {
      throw new AppError('Applicant not found', 404);
    }

    const now = new Date();
    await applications().updateOne(
      { _id: oid },
      {
        $set: { status: 'approved', reviewedBy: adminOid, reviewedAt: now },
        $unset: { rejectionReason: '' },
      },
      sessionOption,
    );

    await userCollection(foundUser.collection).updateOne(
      { _id: application.userId },
      {
        $set: {
          role: 'seller',
          sellerStatus: 'approved',
          businessName: application.businessName,
          businessDescription: application.businessDescription,
          updatedAt: now,
        },
      },
      sessionOption,
    );

    await notifyApplicant(
      application.userId,
      'seller_application_approved',
      'Seller application approved',
      'Your seller application was approved. You can start listing items now.',
      '/dashboard/seller',
      application._id,
      session,
      now,
    );

    return {
      application: {
        _id: application._id,
        status: 'approved',
        reviewedBy: adminOid,
        reviewedAt: now,
      },
      user: {
        _id: application.userId,
        role: 'seller',
        sellerStatus: 'approved',
      },
    };
  });
  await sendSellerApplicationApprovedEmail(result.user._id);
  return result;
}

export async function rejectSellerApplication(
  id: string,
  adminId: string,
  input: RejectSellerApplicationInput,
): Promise<SellerApplicationDocument> {
  const oid = new ObjectId(id);
  const adminOid = new ObjectId(adminId);

  const updated = await runInTransaction(async (session) => {
    const sessionOption = session ? { session } : {};
    const application = await applications().findOne(
      { _id: oid },
      sessionOption,
    );
    if (!application) {
      throw new AppError('Seller application not found', 404);
    }
    if (application.status !== 'pending') {
      throw new AppError('Seller application has already been reviewed', 409);
    }

    const now = new Date();
    await applications().updateOne(
      { _id: oid },
      {
        $set: {
          status: 'rejected',
          reviewedBy: adminOid,
          reviewedAt: now,
          rejectionReason: input.reason,
        },
      },
      sessionOption,
    );

    // Path A (registration): the account already carries role=seller, so it
    // becomes seller/rejected and keeps buyer access. Path B: role stays
    // 'user' — deliberately untouched.
    if (application.source === 'registration') {
      const foundUser = await findUserIn(application.userId, session);
      if (foundUser) {
        await userCollection(foundUser.collection).updateOne(
          { _id: application.userId },
          { $set: { sellerStatus: 'rejected', updatedAt: now } },
          sessionOption,
        );
      }
    }

    await notifyApplicant(
      application.userId,
      'seller_application_rejected',
      'Seller application rejected',
      `Your seller application was rejected. Reason: ${input.reason}`,
      application.source === 'registration'
        ? '/dashboard/seller'
        : '/dashboard/user/become-seller',
      application._id,
      session,
      now,
    );

    const updated = await applications().findOne({ _id: oid }, sessionOption);
    if (!updated) {
      throw new AppError('Seller application not found', 404);
    }
    return updated;
  });
  await sendSellerApplicationRejectedEmail(updated.userId, input.reason);
  return updated;
}
