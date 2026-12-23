// Dashboard analytics (docs/13): every figure is computed by a MongoDB
// aggregation pipeline ($match → $group/$facet → $project → $sort, with
// $lookup where parties/categories join) — never by loading documents and
// reducing them in JS. The only JS-side work is shaping pipeline output
// into the documented response objects (zero-filling absent buckets and
// filling empty months in trends), which docs/13 §3.2/§9 explicitly
// place in the service layer.
//
// Scopes always come from the token: buyerId/sellerId params do not exist
// here. Empty collections return zeroed defaults, never undefined (§9).
//
// Deliberately NOT implemented: the 60s response cache docs/13 §7 marks
// [R]. A cache would serve stale figures right after the mutations the
// dashboards exist to reflect; correctness wins over the recommendation.

import { ObjectId, type Document } from 'mongodb';
import { getDb } from '../../config/db.js';
import { formatBdt } from '../listings/listing.service.js';
import type { TrendsQuery } from './analytics.validation.js';

async function aggregate<T>(collection: string, pipeline: Document[]): Promise<T[]> {
  return getDb()
    .collection(collection)
    .aggregate<T & Document>(pipeline, { allowDiskUse: false })
    .toArray() as Promise<T[]>;
}

// Users live in `users` (app writes) or `user` (Better Auth's adapter);
// the auth middleware accepts either. Union both and collapse to one
// document per _id (the `users` copy wins) so counts never double.
const DEDUPE_USERS: Document[] = [
  { $unionWith: { coll: 'user' } },
  {
    $group: {
      _id: '$_id',
      role: { $first: '$role' },
      sellerStatus: { $first: '$sellerStatus' },
      isBanned: { $first: '$isBanned' },
      wishlist: { $first: '$wishlist' },
    },
  },
];

// --- Month helpers (gap-filling trend rows, docs/13 §3.2) -------------------

function monthKey(date: Date): string {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}

function monthWindow(count: number, end = new Date()): { keys: string[]; start: Date } {
  const keys: string[] = [];
  const cursor = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), 1));
  for (let i = 0; i < count; i += 1) {
    keys.unshift(monthKey(cursor));
    cursor.setUTCMonth(cursor.getUTCMonth() - 1);
  }
  const [y, m] = keys[0].split('-').map(Number);
  return { keys, start: new Date(Date.UTC(y, m - 1, 1)) };
}

function fillMonths<T extends { month: string }>(
  rows: T[],
  keys: string[],
  defaults: Omit<T, 'month'>,
): T[] {
  const byMonth = new Map(rows.map((r) => [r.month, r]));
  return keys.map((month) => byMonth.get(month) ?? ({ month, ...defaults } as T));
}

// --- Bucket shaping (pipeline output → zero-filled response objects) --------

function bucketCounts(
  rows: { key: string | null; count: number }[],
  keys: readonly string[],
): Record<string, number> {
  const out: Record<string, number> = Object.fromEntries(keys.map((k) => [k, 0]));
  for (const row of rows) {
    if (row.key !== null && row.key in out) out[row.key] = row.count;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Buyer dashboard (docs/13 §2.1)
// ---------------------------------------------------------------------------

export interface BuyerAnalytics {
  totalOrders: number;
  totalSpent: number;
  totalSpentFormatted: string;
  delivered: number;
  byStatus: { status: string; count: number }[];
  monthlySpend: { month: string; spent: number; orders: number }[];
  wishlistCount: number;
  recentOrders: {
    _id: ObjectId;
    amount: number;
    status: string;
    paymentStatus: string;
    createdAt: Date;
    listingTitle: string | null;
    listingImage: string | null;
  }[];
  recentReviews: {
    _id: ObjectId;
    rating: number;
    comment: string;
    createdAt: Date;
    listing: { _id: ObjectId; title: string } | null;
    seller: { _id: ObjectId; name: string } | null;
  }[];
}

interface BuyerFacet {
  totals: { totalOrders: number; totalSpent: number; delivered: number }[];
  byStatus: { status: string; count: number }[];
  monthlySpend: { month: string; spent: number; orders: number }[];
  recent: BuyerAnalytics['recentOrders'];
}

export async function getBuyerAnalytics(buyerId: string): Promise<BuyerAnalytics> {
  const buyerOid = new ObjectId(buyerId);
  const { keys, start } = monthWindow(6);

  const [facetRows, wishlistRows, recentReviewRows] = await Promise.all([
    aggregate<BuyerFacet>('orders', [
      { $match: { buyerId: buyerOid } },
      {
        $facet: {
          totals: [
            {
              $group: {
                _id: null,
                totalOrders: { $sum: 1 },
                totalSpent: {
                  $sum: {
                    $cond: [{ $eq: ['$paymentStatus', 'paid'] }, '$amount', 0],
                  },
                },
                delivered: {
                  $sum: { $cond: [{ $eq: ['$status', 'delivered'] }, 1, 0] },
                },
              },
            },
            { $project: { _id: 0, totalOrders: 1, totalSpent: 1, delivered: 1 } },
          ],
          byStatus: [
            { $group: { _id: '$status', count: { $sum: 1 } } },
            { $project: { _id: 0, status: '$_id', count: 1 } },
            { $sort: { count: -1 } },
          ],
          monthlySpend: [
            {
              $match: {
                paymentStatus: 'paid',
                createdAt: { $gte: start, $type: 'date' },
              },
            },
            {
              $group: {
                _id: {
                  $dateToString: { format: '%Y-%m', date: '$createdAt' },
                },
                spent: { $sum: '$amount' },
                orders: { $sum: 1 },
              },
            },
            { $sort: { _id: 1 } },
            { $project: { _id: 0, month: '$_id', spent: 1, orders: 1 } },
          ],
          recent: [
            { $sort: { createdAt: -1, _id: -1 } },
            { $limit: 5 },
            {
              $lookup: {
                from: 'listings',
                localField: 'listingId',
                foreignField: '_id',
                as: 'listing',
                pipeline: [{ $project: { title: 1, images: 1 } }],
              },
            },
            { $unwind: { path: '$listing', preserveNullAndEmptyArrays: true } },
            {
              $project: {
                _id: 1,
                amount: 1,
                status: 1,
                paymentStatus: 1,
                createdAt: 1,
                // Snapshot fallback keeps rows renderable after the
                // listing is edited or soft-deleted (docs/13 §2.1).
                listingTitle: {
                  $ifNull: ['$listing.title', '$listingSnapshot.title'],
                },
                listingImage: {
                  $ifNull: [
                    { $first: '$listing.images' },
                    '$listingSnapshot.image',
                  ],
                },
              },
            },
          ],
        },
      },
    ]),
    aggregate<{ count: number }>('users', [
      { $match: { _id: buyerOid } },
      { $project: { count: { $size: { $ifNull: ['$wishlist', []] } } } },
    ]),
    getDb()
      .collection('reviews')
      .find({ reviewerId: buyerOid })
      .sort({ createdAt: -1, _id: -1 })
      .limit(3)
      .toArray(),
  ]);

  let wishlistCount = wishlistRows[0]?.count ?? 0;
  if (wishlistRows.length === 0) {
    const alt = await aggregate<{ count: number }>('user', [
      { $match: { _id: buyerOid } },
      { $project: { count: { $size: { $ifNull: ['$wishlist', []] } } } },
    ]);
    wishlistCount = alt[0]?.count ?? 0;
  }

  const facet = facetRows[0];
  const totals = facet?.totals[0] ?? { totalOrders: 0, totalSpent: 0, delivered: 0 };

  // Recent reviews: populate listing/seller for the (at most 3) rows.
  const recentReviews: BuyerAnalytics['recentReviews'] = [];
  if (recentReviewRows.length > 0) {
    const db = getDb();
    const listingIds = recentReviewRows.map((r) => r.listingId as ObjectId);
    const sellerIds = recentReviewRows.map((r) => r.sellerId as ObjectId);
    const [listingDocs, sellerDocs] = await Promise.all([
      db
        .collection<{ _id: ObjectId; title: string }>('listings')
        .find({ _id: { $in: listingIds } }, { projection: { title: 1 } })
        .toArray(),
      db
        .collection<{ _id: ObjectId; name?: string; businessName?: string }>('users')
        .find({ _id: { $in: sellerIds } })
        .toArray(),
    ]);
    const listingById = new Map(listingDocs.map((l) => [l._id.toHexString(), l]));
    const sellerById = new Map(sellerDocs.map((s) => [s._id.toHexString(), s]));
    for (const review of recentReviewRows) {
      const listing = listingById.get((review.listingId as ObjectId).toHexString());
      const seller = sellerById.get((review.sellerId as ObjectId).toHexString());
      recentReviews.push({
        _id: review._id as ObjectId,
        rating: review.rating as number,
        comment: review.comment as string,
        createdAt: review.createdAt as Date,
        listing: listing ? { _id: listing._id, title: listing.title } : null,
        seller: seller
          ? { _id: seller._id, name: seller.businessName ?? seller.name ?? 'Grabit seller' }
          : null,
      });
    }
  }

  return {
    totalOrders: totals.totalOrders,
    totalSpent: totals.totalSpent,
    totalSpentFormatted: formatBdt(totals.totalSpent),
    delivered: totals.delivered,
    byStatus: facet?.byStatus ?? [],
    monthlySpend: fillMonths(facet?.monthlySpend ?? [], keys, { spent: 0, orders: 0 }),
    wishlistCount,
    recentOrders: facet?.recent ?? [],
    recentReviews,
  };
}

// ---------------------------------------------------------------------------
// Seller dashboard (docs/13 §3.1–§3.3, response shape docs/08 §12)
// ---------------------------------------------------------------------------

export interface SellerAnalytics {
  listings: {
    total: number;
    approved: number;
    pending: number;
    rejected: number;
    sold: number;
    active: number;
  };
  orders: { total: number; pendingShipments: number; delivered: number };
  revenue: {
    total: number;
    totalFormatted: string;
    thisMonth: number;
    refunded: number;
    net: number;
  };
  monthlyRevenue: {
    month: string;
    revenue: number;
    orders: number;
    avgOrderValue: number;
  }[];
  statusDistribution: { status: string; count: number }[];
  recentOrders: {
    _id: ObjectId;
    amount: number;
    status: string;
    paymentStatus: string;
    createdAt: Date;
    listingTitle: string | null;
    buyerName: string | null;
  }[];
  topListings: {
    _id: ObjectId;
    title: string;
    views: number;
    price: number;
    status: string;
  }[];
}

const LISTING_STATUS_KEYS = ['approved', 'pending', 'rejected', 'sold', 'active'] as const;

export async function getSellerAnalytics(sellerId: string): Promise<SellerAnalytics> {
  const sellerOid = new ObjectId(sellerId);
  const { keys, start } = monthWindow(6);
  const now = new Date();
  const thisMonthKey = monthKey(now);

  const [listingRows, orderRows, monthlyRows, recentRows, topRows] =
    await Promise.all([
      aggregate<{ status: string; count: number; totalViews: number }>('listings', [
        { $match: { sellerId: sellerOid, isDeleted: false } },
        {
          $group: {
            _id: '$status',
            count: { $sum: 1 },
            totalViews: { $sum: { $ifNull: ['$views', 0] } },
          },
        },
        { $project: { _id: 0, status: '$_id', count: 1, totalViews: 1 } },
        { $sort: { count: -1 } },
      ]),
      aggregate<{
        totalOrders: number;
        totalRevenue: number;
        refunded: number;
        pendingShipments: number;
        delivered: number;
      }>('orders', [
        { $match: { sellerId: sellerOid } },
        {
          $group: {
            _id: null,
            totalOrders: { $sum: 1 },
            totalRevenue: {
              $sum: { $cond: [{ $eq: ['$paymentStatus', 'paid'] }, '$amount', 0] },
            },
            refunded: {
              $sum: { $cond: [{ $eq: ['$paymentStatus', 'refunded'] }, '$amount', 0] },
            },
            pendingShipments: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $eq: ['$status', 'confirmed'] },
                      { $eq: ['$paymentStatus', 'paid'] },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },
            delivered: {
              $sum: { $cond: [{ $eq: ['$status', 'delivered'] }, 1, 0] },
            },
          },
        },
        {
          $project: {
            _id: 0,
            totalOrders: 1,
            totalRevenue: 1,
            refunded: 1,
            pendingShipments: 1,
            delivered: 1,
          },
        },
      ]),
      aggregate<SellerAnalytics['monthlyRevenue'][number]>('orders', [
        {
          $match: {
            sellerId: sellerOid,
            paymentStatus: 'paid',
            createdAt: { $gte: start, $type: 'date' },
          },
        },
        {
          $group: {
            _id: { $dateToString: { format: '%Y-%m', date: '$createdAt' } },
            revenue: { $sum: '$amount' },
            orders: { $sum: 1 },
            avgOrderValue: { $avg: '$amount' },
          },
        },
        { $sort: { _id: 1 } },
        {
          $project: {
            _id: 0,
            month: '$_id',
            revenue: 1,
            orders: 1,
            avgOrderValue: { $round: ['$avgOrderValue', 0] },
          },
        },
      ]),
      aggregate<SellerAnalytics['recentOrders'][number]>('orders', [
        { $match: { sellerId: sellerOid } },
        { $sort: { createdAt: -1, _id: -1 } },
        { $limit: 5 },
        {
          $lookup: {
            from: 'users',
            localField: 'buyerId',
            foreignField: '_id',
            as: 'buyer',
            pipeline: [{ $project: { name: 1 } }],
          },
        },
        {
          $lookup: {
            from: 'user',
            localField: 'buyerId',
            foreignField: '_id',
            as: 'buyerAlt',
            pipeline: [{ $project: { name: 1 } }],
          },
        },
        {
          $project: {
            _id: 1,
            amount: 1,
            status: 1,
            paymentStatus: 1,
            createdAt: 1,
            listingTitle: {
              $ifNull: ['$listingSnapshot.title', null],
            },
            buyerName: {
              $ifNull: [
                { $first: '$buyer.name' },
                { $first: '$buyerAlt.name' },
              ],
            },
          },
        },
      ]),
      aggregate<SellerAnalytics['topListings'][number]>('listings', [
        { $match: { sellerId: sellerOid, isDeleted: false } },
        { $sort: { views: -1, _id: -1 } },
        { $limit: 5 },
        {
          $project: {
            _id: 1,
            title: 1,
            views: { $ifNull: ['$views', 0] },
            price: 1,
            status: 1,
          },
        },
      ]),
    ]);

  const listingCounts = bucketCounts(
    listingRows.map((r) => ({ key: r.status, count: r.count })),
    LISTING_STATUS_KEYS,
  );
  const totals = listingRows.reduce((sum, r) => sum + r.count, 0);
  const orderTotals = orderRows[0] ?? {
    totalOrders: 0,
    totalRevenue: 0,
    refunded: 0,
    pendingShipments: 0,
    delivered: 0,
  };
  const monthlyRevenue = fillMonths(monthlyRows, keys, {
    revenue: 0,
    orders: 0,
    avgOrderValue: 0,
  });
  const thisMonth =
    monthlyRows.find((r) => r.month === thisMonthKey)?.revenue ?? 0;

  return {
    listings: {
      total: totals,
      approved: listingCounts.approved,
      pending: listingCounts.pending,
      rejected: listingCounts.rejected,
      sold: listingCounts.sold,
      active: listingCounts.active,
    },
    orders: {
      total: orderTotals.totalOrders,
      pendingShipments: orderTotals.pendingShipments,
      delivered: orderTotals.delivered,
    },
    revenue: {
      total: orderTotals.totalRevenue,
      totalFormatted: formatBdt(orderTotals.totalRevenue),
      thisMonth,
      refunded: orderTotals.refunded,
      net: orderTotals.totalRevenue - orderTotals.refunded,
    },
    monthlyRevenue,
    statusDistribution: listingRows.map((r) => ({
      status: r.status,
      count: r.count,
    })),
    recentOrders: recentRows,
    topListings: topRows,
  };
}

// ---------------------------------------------------------------------------
// Admin dashboard (docs/13 §4.1–§4.2)
// ---------------------------------------------------------------------------

export interface AdminAnalytics {
  users: { total: number; buyers: number; sellers: number; admins: number; banned: number };
  sellers: {
    total: number;
    pending: number;
    approved: number;
    rejected: number;
    suspended: number;
  };
  listings: {
    total: number;
    approved: number;
    pending: number;
    rejected: number;
    sold: number;
    active: number;
  };
  orders: {
    total: number;
    pending: number;
    confirmed: number;
    shipped: number;
    delivered: number;
    cancelled: number;
    refunded: number;
  };
  revenue: { total: number; totalFormatted: string; net: number; refunded: number };
  queue: { pendingApplications: number; pendingListings: number };
  sellerApplications: {
    total: number;
    pending: number;
    approved: number;
    rejected: number;
  };
}

const ORDER_STATUS_KEYS = [
  'pending',
  'confirmed',
  'shipped',
  'delivered',
  'cancelled',
  'refunded',
] as const;

interface AdminUserFacet {
  totals: { totalUsers: number; banned: number }[];
  byRole: { role: string | null; count: number }[];
  sellersByStatus: { sellerStatus: string | null; count: number }[];
}

export async function getAdminAnalytics(): Promise<AdminAnalytics> {
  const db = getDb();
  const [
    userFacetRows,
    listingRows,
    orderFacetRows,
    applicationRows,
    pendingApplications,
    pendingListings,
  ] = await Promise.all([
    aggregate<AdminUserFacet>('users', [
      ...DEDUPE_USERS,
      {
        $facet: {
          totals: [
            {
              $group: {
                _id: null,
                totalUsers: { $sum: 1 },
                banned: { $sum: { $cond: ['$isBanned', 1, 0] } },
              },
            },
          ],
          byRole: [
            { $group: { _id: '$role', count: { $sum: 1 } } },
            { $project: { _id: 0, role: '$_id', count: 1 } },
          ],
          sellersByStatus: [
            { $match: { role: 'seller' } },
            { $group: { _id: '$sellerStatus', count: { $sum: 1 } } },
            { $project: { _id: 0, sellerStatus: '$_id', count: 1 } },
          ],
        },
      },
    ]),
    aggregate<{ status: string; count: number }>('listings', [
      { $match: { isDeleted: false } },
      { $group: { _id: '$status', count: { $sum: 1 } } },
      { $project: { _id: 0, status: '$_id', count: 1 } },
      { $sort: { count: -1 } },
    ]),
    aggregate<{
      totals: { totalOrders: number; totalRevenue: number; refunded: number }[];
      byStatus: { status: string; count: number }[];
    }>('orders', [
      {
        $facet: {
          totals: [
            {
              $group: {
                _id: null,
                totalOrders: { $sum: 1 },
                totalRevenue: {
                  $sum: { $cond: [{ $eq: ['$paymentStatus', 'paid'] }, '$amount', 0] },
                },
                refunded: {
                  $sum: { $cond: [{ $eq: ['$paymentStatus', 'refunded'] }, '$amount', 0] },
                },
              },
            },
          ],
          byStatus: [
            { $group: { _id: '$status', count: { $sum: 1 } } },
            { $project: { _id: 0, status: '$_id', count: 1 } },
          ],
        },
      },
    ]),
    aggregate<{ status: string | null; count: number }>('sellerApplications', [
      { $group: { _id: '$status', count: { $sum: 1 } } },
      { $project: { _id: 0, status: '$_id', count: 1 } },
    ]),
    db.collection('sellerApplications').countDocuments({ status: 'pending' }),
    db.collection('listings').countDocuments({ status: 'pending', isDeleted: false }),
  ]);

  const userFacet = userFacetRows[0];
  const roleCounts = bucketCounts(
    (userFacet?.byRole ?? []).map((r) => ({ key: r.role, count: r.count })),
    ['admin', 'user', 'seller'],
  );
  const sellerStatusCounts = bucketCounts(
    (userFacet?.sellersByStatus ?? []).map((r) => ({
      key: r.sellerStatus,
      count: r.count,
    })),
    ['pending', 'approved', 'rejected', 'suspended'],
  );
  const userTotals = userFacet?.totals[0] ?? { totalUsers: 0, banned: 0 };

  const listingCounts = bucketCounts(
    listingRows.map((r) => ({ key: r.status, count: r.count })),
    LISTING_STATUS_KEYS,
  );
  const orderFacet = orderFacetRows[0];
  const orderTotals = orderFacet?.totals[0] ?? {
    totalOrders: 0,
    totalRevenue: 0,
    refunded: 0,
  };
  const orderCounts = bucketCounts(
    (orderFacet?.byStatus ?? []).map((r) => ({ key: r.status, count: r.count })),
    ORDER_STATUS_KEYS,
  );
  const applicationCounts = bucketCounts(
    applicationRows.map((r) => ({ key: r.status, count: r.count })),
    ['pending', 'approved', 'rejected'],
  );

  return {
    users: {
      total: userTotals.totalUsers,
      buyers: roleCounts.user,
      sellers: roleCounts.seller,
      admins: roleCounts.admin,
      banned: userTotals.banned,
    },
    sellers: {
      total: roleCounts.seller,
      pending: sellerStatusCounts.pending,
      approved: sellerStatusCounts.approved,
      rejected: sellerStatusCounts.rejected,
      suspended: sellerStatusCounts.suspended,
    },
    listings: {
      total: listingRows.reduce((s, r) => s + r.count, 0),
      approved: listingCounts.approved,
      pending: listingCounts.pending,
      rejected: listingCounts.rejected,
      sold: listingCounts.sold,
      active: listingCounts.active,
    },
    orders: {
      total: orderTotals.totalOrders,
      pending: orderCounts.pending,
      confirmed: orderCounts.confirmed,
      shipped: orderCounts.shipped,
      delivered: orderCounts.delivered,
      cancelled: orderCounts.cancelled,
      refunded: orderCounts.refunded,
    },
    revenue: {
      total: orderTotals.totalRevenue,
      totalFormatted: formatBdt(orderTotals.totalRevenue),
      net: orderTotals.totalRevenue - orderTotals.refunded,
      refunded: orderTotals.refunded,
    },
    queue: { pendingApplications, pendingListings },
    sellerApplications: {
      total: applicationRows.reduce((s, r) => s + r.count, 0),
      pending: applicationCounts.pending,
      approved: applicationCounts.approved,
      rejected: applicationCounts.rejected,
    },
  };
}

// ---------------------------------------------------------------------------
// Admin trends (docs/13 §4.3)
// ---------------------------------------------------------------------------

export interface AdminTrends {
  months: number;
  orders: { month: string; orders: number; revenue: number; delivered: number }[];
  listings: { month: string; created: number; approved: number }[];
}

export async function getAdminTrends(query: TrendsQuery): Promise<AdminTrends> {
  const { keys, start } = monthWindow(query.months);

  const [orderRows, listingRows] = await Promise.all([
    aggregate<AdminTrends['orders'][number]>('orders', [
      { $match: { createdAt: { $gte: start, $type: 'date' } } },
      {
        $group: {
          _id: { $dateToString: { format: '%Y-%m', date: '$createdAt' } },
          orders: { $sum: 1 },
          revenue: {
            $sum: { $cond: [{ $eq: ['$paymentStatus', 'paid'] }, '$amount', 0] },
          },
          delivered: {
            $sum: { $cond: [{ $eq: ['$status', 'delivered'] }, 1, 0] },
          },
        },
      },
      { $sort: { _id: 1 } },
      {
        $project: {
          _id: 0,
          month: '$_id',
          orders: 1,
          revenue: 1,
          delivered: 1,
        },
      },
    ]),
    aggregate<AdminTrends['listings'][number]>('listings', [
      {
        $match: {
          createdAt: { $gte: start, $type: 'date' },
          // Trends describe the live catalogue; soft-deleted listings
          // are excluded (stricter than the docs/13 §4.3 sketch).
          isDeleted: { $ne: true },
        },
      },
      {
        $group: {
          _id: { $dateToString: { format: '%Y-%m', date: '$createdAt' } },
          created: { $sum: 1 },
          approved: {
            $sum: { $cond: [{ $eq: ['$status', 'approved'] }, 1, 0] },
          },
        },
      },
      { $sort: { _id: 1 } },
      {
        $project: {
          _id: 0,
          month: '$_id',
          created: 1,
          approved: 1,
        },
      },
    ]),
  ]);

  return {
    months: query.months,
    orders: fillMonths(orderRows, keys, { orders: 0, revenue: 0, delivered: 0 }),
    listings: fillMonths(listingRows, keys, { created: 0, approved: 0 }),
  };
}

// ---------------------------------------------------------------------------
// Popular categories (docs/13 §4.4)
// ---------------------------------------------------------------------------

export interface PopularCategory {
  _id: ObjectId;
  name: string;
  slug: string;
  isActive: boolean;
  listingCount: number;
  approvedCount: number;
  totalViews: number;
  avgPrice: number;
}

export async function getPopularCategories(): Promise<PopularCategory[]> {
  return aggregate<PopularCategory>('categories', [
    {
      $lookup: {
        from: 'listings',
        localField: '_id',
        foreignField: 'categoryId',
        as: 'listings',
        pipeline: [
          { $match: { isDeleted: false } },
          { $project: { status: 1, price: 1, views: 1 } },
        ],
      },
    },
    {
      $project: {
        _id: 1,
        name: 1,
        slug: 1,
        isActive: { $ifNull: ['$isActive', false] },
        listingCount: { $size: '$listings' },
        approvedCount: {
          $size: {
            $filter: {
              input: '$listings',
              as: 'l',
              cond: { $eq: ['$$l.status', 'approved'] },
            },
          },
        },
        totalViews: { $sum: '$listings.views' },
        avgPrice: {
          $round: [{ $ifNull: [{ $avg: '$listings.price' }, 0] }, 0],
        },
      },
    },
    { $sort: { listingCount: -1, _id: 1 } },
    { $limit: 10 },
  ]);
}

// ---------------------------------------------------------------------------
// Revenue ledger (docs/13 §4.6)
// ---------------------------------------------------------------------------

export interface AdminRevenue {
  totalPaid: number;
  totalRefunded: number;
  netRevenue: number;
  netFormatted: string;
  count: number;
  paidCount: number;
  byMethod: { method: string; count: number; total: number }[];
  monthly: { month: string; revenue: number; transactions: number }[];
}

export async function getAdminRevenue(): Promise<AdminRevenue> {
  const [facetRows] = await Promise.all([
    aggregate<{
      summary: Omit<AdminRevenue, 'netFormatted' | 'byMethod' | 'monthly'>[];
      byMethod: AdminRevenue['byMethod'];
      monthly: AdminRevenue['monthly'];
    }>('payments', [
      {
        $facet: {
          // Totals are type-aware (see payments ledger): an original
          // payment flipped to `refunded` still counts as money taken,
          // and only the separate `type:'refund'` row counts as money
          // returned — §4.6's status-only sums would subtract a refund
          // twice once the refund row exists.
          summary: [
            {
              $group: {
                _id: null,
                totalPaid: {
                  $sum: {
                    $cond: [
                      {
                        $and: [
                          { $eq: ['$type', 'payment'] },
                          { $in: ['$status', ['paid', 'refunded']] },
                        ],
                      },
                      '$amount',
                      0,
                    ],
                  },
                },
                totalRefunded: {
                  $sum: {
                    $cond: [
                      {
                        $and: [
                          { $eq: ['$type', 'refund'] },
                          { $eq: ['$status', 'refunded'] },
                        ],
                      },
                      '$amount',
                      0,
                    ],
                  },
                },
                count: { $sum: 1 },
                paidCount: {
                  $sum: { $cond: [{ $eq: ['$status', 'paid'] }, 1, 0] },
                },
              },
            },
            {
              $project: {
                _id: 0,
                totalPaid: 1,
                totalRefunded: 1,
                count: 1,
                paidCount: 1,
                netRevenue: { $subtract: ['$totalPaid', '$totalRefunded'] },
              },
            },
          ],
          byMethod: [
            { $match: { status: 'paid' } },
            {
              $group: {
                _id: '$method',
                count: { $sum: 1 },
                total: { $sum: '$amount' },
              },
            },
            { $sort: { total: -1 } },
            { $project: { _id: 0, method: '$_id', count: 1, total: 1 } },
          ],
          monthly: [
            { $match: { status: 'paid', createdAt: { $type: 'date' } } },
            {
              $group: {
                _id: {
                  $dateToString: { format: '%Y-%m', date: '$createdAt' },
                },
                revenue: { $sum: '$amount' },
                transactions: { $sum: 1 },
              },
            },
            { $sort: { _id: 1 } },
            {
              $project: {
                _id: 0,
                month: '$_id',
                revenue: 1,
                transactions: 1,
              },
            },
          ],
        },
      },
    ]),
  ]);

  const facet = facetRows[0];
  const summary = facet?.summary[0] ?? {
    totalPaid: 0,
    totalRefunded: 0,
    netRevenue: 0,
    count: 0,
    paidCount: 0,
  };
  return {
    ...summary,
    netFormatted: formatBdt(summary.netRevenue),
    byMethod: facet?.byMethod ?? [],
    monthly: facet?.monthly ?? [],
  };
}

// ---------------------------------------------------------------------------
// Seller application statistics (docs/13 §4.5)
// ---------------------------------------------------------------------------

export interface SellerApplicationStats {
  byStatus: { status: string; count: number }[];
  monthlyTrend: {
    month: string;
    submitted: number;
    approved: number;
    rejected: number;
    approvalRate: number;
  }[];
  avgReviewTimeHours: number | null;
}

export async function getSellerApplicationStats(): Promise<SellerApplicationStats> {
  const [facetRows] = await aggregate<{
    byStatus: SellerApplicationStats['byStatus'];
    monthlyTrend: SellerApplicationStats['monthlyTrend'];
    avgReviewTimeHours: { avg: number | null }[];
  }>('sellerApplications', [
    {
      $facet: {
        byStatus: [
          { $group: { _id: '$status', count: { $sum: 1 } } },
          { $project: { _id: 0, status: '$_id', count: 1 } },
        ],
        monthlyTrend: [
          { $match: { createdAt: { $type: 'date' } } },
          {
            $group: {
              _id: {
                $dateToString: { format: '%Y-%m', date: '$createdAt' },
              },
              submitted: { $sum: 1 },
              approved: {
                $sum: { $cond: [{ $eq: ['$status', 'approved'] }, 1, 0] },
              },
              rejected: {
                $sum: { $cond: [{ $eq: ['$status', 'rejected'] }, 1, 0] },
              },
            },
          },
          { $sort: { _id: 1 } },
          {
            $project: {
              _id: 0,
              month: '$_id',
              submitted: 1,
              approved: 1,
              rejected: 1,
              approvalRate: {
                $cond: [
                  { $eq: ['$submitted', 0] },
                  0,
                  {
                    $round: [
                      { $multiply: [{ $divide: ['$approved', '$submitted'] }, 100] },
                      1,
                    ],
                  },
                ],
              },
            },
          },
        ],
        avgReviewTimeHours: [
          {
            $match: {
              reviewedAt: { $ne: null, $type: 'date' },
              createdAt: { $type: 'date' },
            },
          },
          {
            $project: {
              hours: {
                $divide: [{ $subtract: ['$reviewedAt', '$createdAt'] }, 3_600_000],
              },
            },
          },
          { $group: { _id: null, avg: { $avg: '$hours' } } },
          { $project: { _id: 0, avg: { $round: ['$avg', 1] } } },
        ],
      },
    },
  ]);

  const facet = facetRows;
  return {
    byStatus: facet?.byStatus ?? [],
    monthlyTrend: facet?.monthlyTrend ?? [],
    avgReviewTimeHours: facet?.avgReviewTimeHours[0]?.avg ?? null,
  };
}

// ---------------------------------------------------------------------------
// Public counters (docs/13 §5) — aggregates only, never revenue
// ---------------------------------------------------------------------------

export interface PublicAnalytics {
  verifiedSellers: number;
  activeListings: number;
  completedOrders: number;
  categories: number;
}

export async function getPublicAnalytics(): Promise<PublicAnalytics> {
  const countOf = async (collection: string, pipeline: Document[]) => {
    const rows = await aggregate<{ count: number }>(collection, [
      ...pipeline,
      { $group: { _id: null, count: { $sum: 1 } } },
      { $project: { _id: 0, count: 1 } },
    ]);
    return rows[0]?.count ?? 0;
  };

  const [verifiedSellers, activeListings, completedOrders, categories] =
    await Promise.all([
      countOf('users', [
        ...DEDUPE_USERS,
        { $match: { role: 'seller', sellerStatus: 'approved' } },
      ]),
      countOf('listings', [
        { $match: { status: 'approved', isDeleted: false } },
      ]),
      countOf('orders', [{ $match: { status: 'delivered' } }]),
      countOf('categories', [{ $match: { isActive: true } }]),
    ]);

  return { verifiedSellers, activeListings, completedOrders, categories };
}
