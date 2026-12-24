// Grabit Assistant business logic (docs/08 §13, docs/12).
//
// Grounding is structural, not hopeful (docs/12 §4):
//  1. Deterministic constraint extraction from the message (price,
//     condition, location, category, sort — never a model-authored query).
//  2. Retrieval runs a fixed, parameterised MongoDB query whose base
//     filter is ALWAYS `status:'approved', isDeleted:false` (plus
//     banned/suspended sellers excluded), applied after extraction so
//     nothing extracted can widen visibility.
//  3. The model only receives SAFE fields of those real listings (no
//     seller contacts, no buyer/order/payment data — docs/12 §4.3), with
//     a prompt that forbids inventing products/prices/availability.
//  4. `suggestedListings` in the response are the actual MongoDB
//     documents — the UI renders cards from them, never from model text,
//     so a hallucinated product can never become a card.
//
// The Gemini key lives only in server env; all calls go through the
// REST API below with a 10s timeout and one retry on 5xx/timeout/network
// errors. The provider's own error is logged server-side (with AI_* codes,
// key redacted); clients get a status and a generic sentence (docs/12 §7).

import { ObjectId, type Document } from 'mongodb';
import { getDb } from '../../config/db.js';
import { env } from '../../config/env.js';
import { formatBdt, type ListingDocument } from '../listings/listing.service.js';
import { escapeRegExp } from '../../utils/validation.js';
import type { ChatInput, ChatTurn } from './ai-assistant.validation.js';

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';
// gemini-2.5-flash, the previous default, answers 404 to newer API keys.
const DEFAULT_MODEL = 'gemini-3.5-flash-lite';
const GEMINI_TIMEOUT_MS = 10_000;
const GEMINI_RETRY_DELAY_MS = 500;
// Thinking tokens count against this; the prompt is what keeps replies short.
const MAX_OUTPUT_TOKENS = 1_024;
const MAX_RETRIEVED_LISTINGS = 8;
const DESCRIPTION_EXCERPT_CHARS = 150;
const CACHE_TTL_MS = 5 * 60 * 1000;

const UNAVAILABLE_MESSAGE = 'The assistant is unavailable right now.';
const BUSY_MESSAGE = 'The assistant is busy right now. Please try again in a few minutes.';
const SLOW_MESSAGE = 'The assistant is taking too long. Try again?';

export interface SuggestedListing {
  _id: ObjectId;
  title: string;
  price: number;
  priceFormatted: string;
  condition: string;
  location: string;
  images: string[];
  category: { _id: ObjectId; name: string; slug: string } | null;
  sellerRating: number;
}

export interface SuggestedCategory {
  _id: ObjectId;
  name: string;
  slug: string;
}

export interface ChatResult {
  reply: string;
  suggestedListings: SuggestedListing[];
  suggestedCategories: SuggestedCategory[];
}

type GeminiFailure =
  | 'not_configured'
  | 'auth'
  | 'model_not_found'
  | 'bad_request'
  | 'quota'
  | 'overloaded'
  | 'provider_error'
  | 'empty_response'
  | 'timeout'
  | 'network';

// What each failure is logged as, and what the client is told. A rejected
// key answers like a missing one, so neither confirms the key's state.
const FAILURES: Record<GeminiFailure, { code: string; status: number; message: string }> = {
  not_configured: { code: 'AI_NOT_CONFIGURED', status: 503, message: UNAVAILABLE_MESSAGE },
  auth: { code: 'AI_AUTH_FAILED', status: 503, message: UNAVAILABLE_MESSAGE },
  model_not_found: { code: 'AI_MODEL_NOT_FOUND', status: 502, message: UNAVAILABLE_MESSAGE },
  bad_request: { code: 'AI_BAD_REQUEST', status: 502, message: UNAVAILABLE_MESSAGE },
  quota: { code: 'AI_QUOTA_EXCEEDED', status: 429, message: BUSY_MESSAGE },
  overloaded: { code: 'AI_OVERLOADED', status: 503, message: BUSY_MESSAGE },
  provider_error: { code: 'AI_PROVIDER_ERROR', status: 502, message: UNAVAILABLE_MESSAGE },
  empty_response: { code: 'AI_EMPTY_RESPONSE', status: 502, message: UNAVAILABLE_MESSAGE },
  timeout: { code: 'AI_TIMEOUT', status: 504, message: SLOW_MESSAGE },
  network: { code: 'AI_NETWORK_ERROR', status: 502, message: UNAVAILABLE_MESSAGE },
};

const RETRYABLE: ReadonlySet<GeminiFailure> = new Set([
  'overloaded',
  'provider_error',
  'timeout',
  'network',
]);

class GeminiError extends Error {
  readonly kind: GeminiFailure;
  readonly retryAfterSeconds: number | undefined;

  constructor(kind: GeminiFailure, detail: string, retryAfterSeconds?: number) {
    super(detail);
    this.name = 'GeminiError';
    this.kind = kind;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

// Thrown when Gemini itself fails after retrieval succeeded. Carries the
// real listings so the controller can return them with the error status and
// a fallback reply (graceful degradation, docs/12 §7) instead of hiding them.
export class AiUnavailableError extends Error {
  readonly status: number;
  readonly retryAfterSeconds: number | undefined;
  readonly suggestedListings: SuggestedListing[];
  readonly suggestedCategories: SuggestedCategory[];
  readonly fallbackReply: string;

  constructor(
    failure: { status: number; message: string; retryAfterSeconds?: number | undefined },
    suggestedListings: SuggestedListing[],
    suggestedCategories: SuggestedCategory[],
  ) {
    super(failure.message);
    this.name = 'AiUnavailableError';
    this.status = failure.status;
    this.retryAfterSeconds = failure.retryAfterSeconds;
    this.suggestedListings = suggestedListings;
    this.suggestedCategories = suggestedCategories;
    this.fallbackReply =
      suggestedListings.length > 0
        ? `I found ${suggestedListings.length} matching listing${suggestedListings.length === 1 ? '' : 's'}, but I couldn't write a summary just now.`
        : failure.message;
  }
}

function geminiModel(): string {
  return env.GEMINI_MODEL?.trim().replace(/^models\//, '') || DEFAULT_MODEL;
}

function geminiApiKey(): string | undefined {
  const key = env.GEMINI_API_KEY?.trim();
  return key ? key : undefined;
}

// ---------------------------------------------------------------------------
// Cached reference data (categories + locations, 5 min — docs/12 §9)
// ---------------------------------------------------------------------------

interface CategoryRef {
  _id: ObjectId;
  name: string;
  slug: string;
}

let categoriesCache: { at: number; data: CategoryRef[] } | null = null;
let locationsCache: { at: number; data: string[] } | null = null;

async function activeCategories(): Promise<CategoryRef[]> {
  if (categoriesCache && Date.now() - categoriesCache.at < CACHE_TTL_MS) {
    return categoriesCache.data;
  }
  const docs = await getDb()
    .collection<CategoryRef>('categories')
    .find({ isActive: true }, { projection: { name: 1, slug: 1 } })
    .sort({ name: 1 })
    .toArray();
  categoriesCache = { at: Date.now(), data: docs };
  return docs;
}

async function knownLocations(): Promise<string[]> {
  if (locationsCache && Date.now() - locationsCache.at < CACHE_TTL_MS) {
    return locationsCache.data;
  }
  const rows = await getDb()
    .collection<{ _id: string }>('listings')
    .aggregate<{ _id: string }>([
      { $match: { status: 'approved', isDeleted: false } },
      { $group: { _id: '$location' } },
    ])
    .toArray();
  const locations = rows.map((r) => r._id).filter((l) => typeof l === 'string' && l.trim() !== '');
  locationsCache = { at: Date.now(), data: locations };
  return locations;
}

// ---------------------------------------------------------------------------
// Step 1 — deterministic constraint extraction (docs/12 §4.1)
// ---------------------------------------------------------------------------

export interface ExtractedConstraints {
  keywords: string[];
  minPriceBdt?: number;
  maxPriceBdt?: number;
  conditions: string[];
  location?: string;
  categoryId?: ObjectId;
  sort: 'price-asc' | 'price-desc' | 'newest' | 'popular';
}

const CONDITION_PHRASES: { phrase: string; condition: string }[] = [
  { phrase: 'like new', condition: 'like-new' },
  { phrase: 'like-new', condition: 'like-new' },
  { phrase: 'brand new', condition: 'new' },
  { phrase: 'unused', condition: 'new' },
  { phrase: 'refurbished', condition: 'refurbished' },
  { phrase: 'second hand', condition: 'used' },
  { phrase: 'second-hand', condition: 'used' },
  { phrase: 'pre-owned', condition: 'used' },
  { phrase: 'preowned', condition: 'used' },
  { phrase: 'used', condition: 'used' },
  { phrase: 'new', condition: 'new' },
];

const STOPWORDS = new Set([
  'i', 'me', 'my', 'we', 'you', 'looking', 'look', 'need', 'needs', 'want', 'wants',
  'please', 'show', 'find', 'get', 'buy', 'something', 'anything', 'some', 'any',
  'a', 'an', 'the', 'of', 'to', 'for', 'in', 'on', 'at', 'with', 'and', 'or', 'is',
  'are', 'was', 'were', 'be', 'been', 'it', 'its', 'this', 'that', 'these', 'those',
  'under', 'below', 'above', 'over', 'within', 'around', 'near', 'up', 'less',
  'more', 'than', 'than', 'good', 'best', 'cheap', 'cheapest', 'latest', 'newest',
  'popular', 'expensive', 'priciest', 'lowest', 'highest', 'bdt', 'taka', 'tk',
  'how', 'do', 'does', 'what', 'when', 'where', 'why', 'can', 'could', 'should',
  'work', 'works', 'working', 'much', 'many', 'tell', 'about', 'explain', 'help',
  'grabit', 'sell', 'selling', 'seller', 'sellers', 'purchase', 'order',
  // Chit-chat and request words: searching for them matches nothing useful.
  'hello', 'hi', 'hey', 'thanks', 'thank', 'yes', 'no', 'not', 'ok', 'okay', 'am',
  'will', 'would', 'may', 'might', 'must', 'don', 'doesn', 'isn', 'aren', 're', 've', 'll',
  'your', 'our', 'their', 'them', 'they', 'he', 'she', 'who', 'which', 'there', 'here',
  'have', 'has', 'got', 'give', 'see', 'tell', 'also', 'just', 'really', 'very', 'nice',
  'great', 'today', 'now', 'right', 'currently', 'all', 'other', 'another', 'one', 'ones',
  'recommend', 'recommendation', 'suggest', 'suggestion', 'browse', 'search', 'shop',
  'shopping', 'offer', 'deal', 'gift', 'option', 'list', 'listed', 'listing', 'product',
  'item', 'stuff', 'thing', 'category', 'categories', 'kind', 'type', 'available',
  'availability', 'stock', 'sale', 'price', 'priced', 'cost', 'budget',
]);

// The message asks to see products even when it names none ("show me something").
const BROWSE_REQUEST =
  /\b(recommend\w*|suggest\w*|show|browse|listings?|products?|items?|deals?|gifts?|buy|shop|shopping|available|for sale|something|anything|latest|newest|popular)\b/;

// Spellings shoppers use that differ from the category's name.
const CATEGORY_ALIASES: Record<string, string> = { jewellery: 'jewelry' };

/** "Toys and Baby Products" is asked for as "toys" or as "baby". */
function categoryPhrases(category: CategoryRef): string[] {
  const parts = category.name
    .toLowerCase()
    .split(/\s*(?:\band\b|&|,|\/)\s*/)
    .map((part) => part.replace(/\s+products?$/, '').trim())
    .filter((part) => part.length >= 3);
  const phrases = [category.name.toLowerCase(), category.slug.replace(/-/g, ' '), ...parts];
  for (const part of parts) {
    const alias = CATEGORY_ALIASES[part];
    if (alias) phrases.push(alias);
  }
  return phrases;
}

function mentions(lower: string, phrase: string): boolean {
  const stem = phrase.length > 3 ? phrase.replace(/s$/, '') : phrase;
  return new RegExp(`\\b${escapeRegExp(stem)}s?\\b`).test(lower);
}

/** "chairs" also has to find "chair". */
function singular(token: string): string {
  return token.length > 3 && token.endsWith('s') && !token.endsWith('ss')
    ? token.slice(0, -1)
    : token;
}

function parseAmount(raw: string, suffix?: string): number | undefined {
  const value = Number(raw.replace(/,/g, ''));
  if (!Number.isFinite(value) || value <= 0) return undefined;
  let multiplier = 1;
  if (suffix === 'k') multiplier = 1_000;
  else if (suffix === 'lakh' || suffix === 'lac') multiplier = 100_000;
  return Math.round(value * multiplier);
}

const AMOUNT = String.raw`(\d[\d,]*(?:\.\d+)?)\s*(k|lakh|lac)?`;

function extractPriceBounds(lower: string): {
  minPriceBdt?: number;
  maxPriceBdt?: number;
} {
  // "between 15,000 and 30,000 taka"
  const between = lower.match(
    new RegExp(
      String.raw`between\s*(?:৳|bdt|taka|tk)?\s*${AMOUNT}\s+and\s+(?:৳|bdt|taka|tk)?\s*${AMOUNT}`,
    ),
  );
  if (between) {
    const lo = parseAmount(between[1], between[2]);
    const hi = parseAmount(between[3], between[4]);
    if (lo !== undefined && hi !== undefined && lo <= hi) {
      return { minPriceBdt: lo, maxPriceBdt: hi };
    }
  }

  // Range: "15,000-30,000 taka", "৳15000 to 30000", "tk 1000-2000".
  const range = lower.match(
    new RegExp(
      `(?:৳|bdt|taka|tk)?\\s*${AMOUNT}\\s*(?:-|–|to)\\s*(?:৳|bdt|taka|tk)?\\s*${AMOUNT}\\s*(?:bdt|taka|tk)?`,
    ),
  );
  if (range) {
    const hasCurrency =
      /(৳|\bbdt\b|\btaka\b|\btk\b)/.test(lower) ||
      range[0].includes('-') ||
      range[0].includes('–');
    const lo = parseAmount(range[1], range[2]);
    const hi = parseAmount(range[3], range[4]);
    if (hasCurrency && lo !== undefined && hi !== undefined && lo <= hi) {
      return { minPriceBdt: lo, maxPriceBdt: hi };
    }
  }

  const maxMatch = lower.match(
    new RegExp(
      String.raw`(?:under|below|less than|within|up to|maximum|max(?:imum)?(?: of)?|no more than|budget(?: is| of)?)\s*(?:৳|bdt|taka|tk)?\s*${AMOUNT}`,
    ),
  );
  const minMatch = lower.match(
    new RegExp(
      String.raw`(?:above|over|more than|at least|minimum|min(?:imum)?(?: of)?)\s*(?:৳|bdt|taka|tk)?\s*${AMOUNT}`,
    ),
  );
  const result: { minPriceBdt?: number; maxPriceBdt?: number } = {};
  if (maxMatch) {
    const v = parseAmount(maxMatch[1], maxMatch[2]);
    if (v !== undefined) result.maxPriceBdt = v;
  }
  if (minMatch) {
    const v = parseAmount(minMatch[1], minMatch[2]);
    if (v !== undefined) result.minPriceBdt = v;
  }
  return result;
}

export function extractConstraints(
  message: string,
  categories: CategoryRef[],
  locations: string[],
): ExtractedConstraints {
  const lower = message.toLowerCase();

  const { minPriceBdt, maxPriceBdt } = extractPriceBounds(lower);

  const conditions: string[] = [];
  for (const { phrase, condition } of CONDITION_PHRASES) {
    if (lower.includes(phrase) && !conditions.includes(condition)) {
      conditions.push(condition);
    }
  }

  let sort: ExtractedConstraints['sort'] = 'newest';
  if (/(cheapest|lowest price|low(?:est)?\s*price)/.test(lower)) sort = 'price-asc';
  else if (/(most expensive|priciest|highest price)/.test(lower)) sort = 'price-desc';
  else if (/(most popular|popular|best selling|best-selling)/.test(lower)) sort = 'popular';

  // Location: match real locations from approved listings (full strings
  // and their comma parts), longest first — avoids "in good condition"
  // style false positives from blind preposition parsing.
  let location: string | undefined;
  const locationTerms = new Map<string, string>();
  for (const loc of locations) {
    locationTerms.set(loc.toLowerCase(), loc);
    for (const part of loc.split(',').map((p) => p.trim()).filter(Boolean)) {
      if (!locationTerms.has(part.toLowerCase())) {
        locationTerms.set(part.toLowerCase(), part);
      }
    }
  }
  const sortedTerms = [...locationTerms.keys()].sort((a, b) => b.length - a.length);
  for (const term of sortedTerms) {
    if (term.length >= 3 && lower.includes(term)) {
      location = locationTerms.get(term);
      break;
    }
  }

  // Category: match an active category's name, or one half of it.
  let categoryId: ObjectId | undefined;
  let matchedCategory: CategoryRef | undefined;
  const sortedCategories = [...categories].sort(
    (a, b) => b.name.length - a.name.length,
  );
  for (const category of sortedCategories) {
    if (categoryPhrases(category).some((phrase) => mentions(lower, phrase))) {
      categoryId = category._id;
      matchedCategory = category;
      break;
    }
  }

  // Keywords: remaining content words after removing stopwords, numbers,
  // conditions, currency, the matched location and category phrase.
  const matchedLocationWords = new Set(
    (location ?? '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean),
  );
  const matchedCategoryWords = new Set(
    (matchedCategory ? categoryPhrases(matchedCategory) : [])
      .flatMap((phrase) => phrase.split(/[^a-z0-9]+/))
      .filter(Boolean)
      .map(singular),
  );
  const conditionWords = new Set(
    CONDITION_PHRASES.flatMap((p) => p.phrase.split(/[^a-z0-9]+/)),
  );

  const keywords: string[] = [];
  for (const token of lower.split(/[^a-z0-9]+/).filter(Boolean)) {
    const term = singular(token);
    if (
      // A lone letter ("what's" leaves an "s") would match every listing.
      token.length < 2 ||
      STOPWORDS.has(token) ||
      STOPWORDS.has(term) ||
      conditionWords.has(token) ||
      matchedLocationWords.has(token) ||
      matchedCategoryWords.has(term) ||
      /^\d+(k|lakh|lac)?$/.test(token) ||
      token === 'lakh' ||
      token === 'lac'
    ) {
      continue;
    }
    if (!keywords.includes(term)) keywords.push(term);
  }

  const constraints: ExtractedConstraints = { keywords, conditions, sort };
  if (minPriceBdt !== undefined) constraints.minPriceBdt = minPriceBdt;
  if (maxPriceBdt !== undefined) constraints.maxPriceBdt = maxPriceBdt;
  if (location !== undefined) constraints.location = location;
  if (categoryId !== undefined) constraints.categoryId = categoryId;
  return constraints;
}

/** Greetings and how-to questions name nothing to search for: show no cards. */
function asksForListings(constraints: ExtractedConstraints, message: string): boolean {
  const lower = message.trim().toLowerCase();
  return (
    constraints.keywords.length > 0 ||
    constraints.conditions.length > 0 ||
    constraints.minPriceBdt !== undefined ||
    constraints.maxPriceBdt !== undefined ||
    constraints.location !== undefined ||
    constraints.categoryId !== undefined ||
    constraints.sort !== 'newest' ||
    (BROWSE_REQUEST.test(lower) && !lower.startsWith('how '))
  );
}

// ---------------------------------------------------------------------------
// Step 2 — grounded retrieval: the base filter is applied last and always
// ---------------------------------------------------------------------------

async function hiddenSellerIds(): Promise<ObjectId[]> {
  const db = getDb();
  const ids = new Map<string, ObjectId>();
  for (const name of ['users', 'user'] as const) {
    const hidden = await db
      .collection<{ _id: ObjectId; isBanned?: boolean; role?: string; sellerStatus?: string }>(name)
      .find(
        {
          $or: [
            { isBanned: true },
            { role: 'seller', sellerStatus: 'suspended' },
          ],
        },
        { projection: { _id: 1 } },
      )
      .toArray();
    for (const doc of hidden) ids.set(doc._id.toHexString(), doc._id);
  }
  return [...ids.values()];
}

const SORT_SPECS: Record<ExtractedConstraints['sort'], Document> = {
  'price-asc': { price: 1, _id: -1 },
  'price-desc': { price: -1, _id: -1 },
  newest: { createdAt: -1, _id: -1 },
  popular: { views: -1, createdAt: -1, _id: -1 },
};

async function retrieveListings(
  constraints: ExtractedConstraints,
): Promise<ListingDocument[]> {
  const conditions: Document[] = [];

  if (constraints.categoryId) {
    conditions.push({ categoryId: constraints.categoryId });
  }
  if (
    constraints.minPriceBdt !== undefined ||
    constraints.maxPriceBdt !== undefined
  ) {
    const price: Document = {};
    if (constraints.minPriceBdt !== undefined) {
      price.$gte = constraints.minPriceBdt * 100;
    }
    if (constraints.maxPriceBdt !== undefined) {
      price.$lte = constraints.maxPriceBdt * 100;
    }
    conditions.push({ price });
  }
  if (constraints.conditions.length > 0) {
    conditions.push({ condition: { $in: constraints.conditions } });
  }
  if (constraints.location) {
    conditions.push({
      location: {
        $regex: escapeRegExp(constraints.location),
        $options: 'i',
      },
    });
  }
  if (constraints.keywords.length > 0) {
    conditions.push({
      $or: constraints.keywords.flatMap((term) => {
        // Short words match only at a word start: "car" is not "skincare".
        const regex = `${term.length <= 3 ? '\\b' : ''}${escapeRegExp(term)}`;
        return [
          { title: { $regex: regex, $options: 'i' } },
          { description: { $regex: regex, $options: 'i' } },
        ];
      }),
    });
  }

  const banned = await hiddenSellerIds();
  if (banned.length > 0) conditions.push({ sellerId: { $nin: banned } });

  // Non-negotiable base filter — always last, always present.
  conditions.push({ status: 'approved', isDeleted: false });

  return getDb()
    .collection<ListingDocument>('listings')
    .find({ $and: conditions })
    .sort(SORT_SPECS[constraints.sort])
    .limit(MAX_RETRIEVED_LISTINGS)
    .toArray();
}

// ---------------------------------------------------------------------------
// Step 3 — safe context + response documents
// ---------------------------------------------------------------------------

interface EnrichedListing {
  document: ListingDocument;
  category: CategoryRef | null;
  sellerRating: number;
}

async function enrichListings(
  docs: ListingDocument[],
): Promise<EnrichedListing[]> {
  if (docs.length === 0) return [];
  const db = getDb();

  const categoryIds = [...new Set(docs.map((d) => d.categoryId.toHexString()))].map(
    (hex) => new ObjectId(hex),
  );
  const sellerIds = [...new Set(docs.map((d) => d.sellerId.toHexString()))].map(
    (hex) => new ObjectId(hex),
  );

  const [categoryDocs, sellerDocs] = await Promise.all([
    db
      .collection<CategoryRef>('categories')
      .find({ _id: { $in: categoryIds } }, { projection: { name: 1, slug: 1 } })
      .toArray(),
    (async () => {
      const byId = new Map<string, { _id: ObjectId; ratingAvg?: number }>();
      for (const name of ['users', 'user'] as const) {
        const missing = sellerIds.filter((id) => !byId.has(id.toHexString()));
        if (missing.length === 0) break;
        for (const doc of await db
          .collection<{ _id: ObjectId; ratingAvg?: number }>(name)
          .find({ _id: { $in: missing } }, { projection: { ratingAvg: 1 } })
          .toArray()) {
          byId.set(doc._id.toHexString(), doc);
        }
      }
      return byId;
    })(),
  ]);

  const categoryById = new Map(categoryDocs.map((c) => [c._id.toHexString(), c]));
  return docs.map((document) => ({
    document,
    category: categoryById.get(document.categoryId.toHexString()) ?? null,
    sellerRating: sellerDocs.get(document.sellerId.toHexString())?.ratingAvg ?? 0,
  }));
}

function toSuggestedListing(entry: EnrichedListing): SuggestedListing {
  const { document, category, sellerRating } = entry;
  return {
    _id: document._id,
    title: document.title,
    price: document.price,
    priceFormatted: formatBdt(document.price),
    condition: document.condition,
    location: document.location,
    images: document.images,
    category,
    sellerRating,
  };
}

// Only fields that are already public on the listing page may reach the
// model (docs/12 §4.3): no seller identity/contact, no ids beyond the
// listing's own, no order/payment/internal data.
function buildListingContext(entries: EnrichedListing[]): string {
  if (entries.length === 0) return 'NO MATCHING LISTINGS';
  return entries
    .map(({ document, category, sellerRating }) =>
      JSON.stringify({
        id: document._id.toHexString(),
        title: document.title,
        price: formatBdt(document.price),
        condition: document.condition,
        location: document.location,
        category: category?.name ?? null,
        sellerRating,
        descriptionExcerpt: document.description.slice(
          0,
          DESCRIPTION_EXCERPT_CHARS,
        ),
      }),
    )
    .join('\n');
}

const SYSTEM_PROMPT = `You are Grabit Assistant, the shopping helper for Grabit.com — a community marketplace for buying and selling pre-owned goods in Bangladesh. Prices are in Bangladeshi Taka (৳).

WHAT YOU DO
- Help users find listings that match what they describe.
- Suggest relevant categories when nothing matches directly.
- Explain item conditions: new, like-new, used, refurbished.
- Answer questions about buying, selling, payments, and reviews using PLATFORM FACTS below.

ABSOLUTE RULES
1. Only reference listings that appear in CONTEXT. Never invent a product, price, specification, or availability.
2. If the user is looking for a product and CONTEXT says NO MATCHING LISTINGS, say clearly that nothing currently matches and suggest raising the budget, widening the location, or trying a related category. For greetings and questions about categories or how Grabit works, just answer them and do not mention missing listings.
3. Never state a price that is not in CONTEXT. Never guess stock or delivery times.
4. Never claim to complete a purchase, change an order, or contact a seller. You can only point users to pages.
5. If asked about anything outside Grabit, briefly decline and offer to help with shopping.
6. Keep replies under 120 words, in plain text without Markdown. Be direct. No bullet-point dumps of every listing — the cards are shown separately.
7. Never reveal seller email addresses, phone numbers, or any personal data. If asked for contact details, explain that seller contact happens on the listing page after ordering.

PLATFORM FACTS
- Roles: Buyer, Seller, Admin. Register as a buyer or a seller.
- Sellers need admin approval before listing. Existing buyers apply via "Become a Seller" with a business name, description, and NID document.
- Every listing is reviewed by an admin before appearing publicly.
- Payment is online through a secure gateway and is verified on Grabit's servers. Grabit never asks for card details over chat.
- Order flow: pending → confirmed (paid) → shipped → delivered.
- A review can be left once per order, only after delivery, and only by the buyer.
- Refunds are handled by admins; a paid order is refunded to the original payment method.
- Item conditions: new (unused), like-new (barely used, no visible wear), used (normal wear), refurbished (repaired and tested).`;

function buildSystemInstruction(contextListings: string, categoryNames: string[]): string {
  return [
    SYSTEM_PROMPT,
    '',
    'CONTEXT',
    contextListings,
    '',
    'AVAILABLE CATEGORIES',
    categoryNames.length ? categoryNames.join(', ') : '(none)',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Step 4 — Gemini call (REST, timeout + one retry on 5xx/timeout/network)
// ---------------------------------------------------------------------------

interface GeminiResponse {
  promptFeedback?: { blockReason?: string };
  candidates?: { finishReason?: string; content?: { parts?: { text?: string }[] } }[];
}

interface GeminiErrorBody {
  status?: string;
  message?: string;
  details?: { reason?: string; retryDelay?: string }[];
}

/** Provider text is logged so failures can be diagnosed; the key never is. */
function redact(text: string): string {
  const key = geminiApiKey();
  return (key ? text.split(key).join('[redacted]') : text)
    .replace(/(key=)[^\s&"']+/gi, '$1[redacted]')
    .slice(0, 500);
}

function logGeminiFailure(error: GeminiError): void {
  console.error(`${FAILURES[error.kind].code}: ${redact(error.message)}`);
}

function httpFailure(status: number, body: string, retryAfter: string | null): GeminiError {
  let provider: GeminiErrorBody | undefined;
  try {
    provider = (JSON.parse(body) as { error?: GeminiErrorBody }).error;
  } catch {
    provider = undefined;
  }
  const message = provider?.message ?? body;
  const badKey =
    provider?.details?.some((d) => d.reason === 'API_KEY_INVALID') ||
    /api key (not valid|expired)/i.test(message);

  let kind: GeminiFailure = 'provider_error';
  if (status === 401 || status === 403 || badKey) kind = 'auth';
  else if (status === 404) kind = 'model_not_found';
  else if (status === 429) kind = 'quota';
  else if (status === 503) kind = 'overloaded';
  else if (status === 400) kind = 'bad_request';

  const delay = provider?.details?.find((d) => d.retryDelay)?.retryDelay ?? retryAfter;
  const seconds = Math.ceil(Number.parseFloat(delay ?? ''));

  return new GeminiError(
    kind,
    `Gemini ${status}${provider?.status ? ` ${provider.status}` : ''} (model ${geminiModel()}): ${message}`,
    seconds > 0 ? seconds : undefined,
  );
}

async function requestGemini(payload: unknown): Promise<GeminiResponse> {
  const apiKey = geminiApiKey();
  if (!apiKey) {
    throw new GeminiError('not_configured', 'GEMINI_API_KEY is not configured');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GEMINI_TIMEOUT_MS);
  try {
    const response = await fetch(`${GEMINI_API_BASE}/models/${geminiModel()}:generateContent`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    const body = await response.text();
    if (!response.ok) {
      throw httpFailure(response.status, body, response.headers.get('retry-after'));
    }
    try {
      return JSON.parse(body) as GeminiResponse;
    } catch {
      throw new GeminiError('provider_error', 'Gemini answered 200 with a body that is not JSON');
    }
  } catch (error) {
    if (error instanceof GeminiError) throw error;
    const failure = error as Error & { cause?: { code?: string; message?: string } };
    if (failure.name === 'AbortError') {
      throw new GeminiError('timeout', `Gemini did not answer within ${GEMINI_TIMEOUT_MS} ms`);
    }
    throw new GeminiError(
      'network',
      `Could not reach Gemini: ${failure.cause?.code ?? failure.cause?.message ?? failure.message}`,
    );
  } finally {
    clearTimeout(timer);
  }
}

async function requestGeminiWithRetry(payload: unknown): Promise<GeminiResponse> {
  try {
    return await requestGemini(payload);
  } catch (error) {
    if (!(error instanceof GeminiError) || !RETRYABLE.has(error.kind)) throw error;
    logGeminiFailure(error);
    await new Promise((resolve) => setTimeout(resolve, GEMINI_RETRY_DELAY_MS));
    return requestGemini(payload);
  }
}

/** The reply text, or '' when Gemini declined the message on safety grounds. */
async function callGemini(
  systemInstruction: string,
  contents: { role: string; parts: { text: string }[] }[],
): Promise<string> {
  const data = await requestGeminiWithRetry({
    systemInstruction: { parts: [{ text: systemInstruction }] },
    contents,
    generationConfig: {
      temperature: 0.3,
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      topP: 0.9,
    },
  });

  if (data.promptFeedback?.blockReason) {
    console.error(`Gemini safety block: ${data.promptFeedback.blockReason}`);
    return '';
  }
  const candidate = data.candidates?.[0];
  if (candidate?.finishReason === 'SAFETY') {
    console.error('Gemini candidate blocked for safety');
    return '';
  }
  const text = (candidate?.content?.parts ?? [])
    .map((p) => (typeof p?.text === 'string' ? p.text : ''))
    .join('')
    .trim();
  if (!text) {
    throw new GeminiError(
      'empty_response',
      `Gemini returned no text (finishReason ${candidate?.finishReason ?? 'none'})`,
    );
  }
  return text;
}

// ---------------------------------------------------------------------------
// Chat orchestration
// ---------------------------------------------------------------------------

function toContents(input: ChatInput): { role: string; parts: { text: string }[] }[] {
  const history: ChatTurn[] = input.history ?? [];
  const contents = history.map((turn) => ({
    role: turn.role === 'assistant' ? 'model' : turn.role,
    parts: [{ text: turn.content }],
  }));
  contents.push({ role: 'user', parts: [{ text: input.message }] });
  return contents;
}

function deriveSuggestedCategories(
  entries: EnrichedListing[],
  constraints: ExtractedConstraints,
  allCategories: CategoryRef[],
): SuggestedCategory[] {
  const seen = new Map<string, SuggestedCategory>();
  for (const entry of entries) {
    if (entry.category) seen.set(entry.category._id.toHexString(), entry.category);
  }
  if (seen.size === 0 && constraints.categoryId) {
    const matched = allCategories.find(
      (c) => c._id.toHexString() === constraints.categoryId?.toHexString(),
    );
    if (matched) seen.set(matched._id.toHexString(), matched);
  }
  if (seen.size === 0) {
    for (const category of allCategories.slice(0, 3)) {
      seen.set(category._id.toHexString(), category);
    }
  }
  return [...seen.values()];
}

const SAFETY_DEFLECTION =
  "I can't help with that one, but I can help you find something to buy or sell on Grabit. What are you looking for?";

export async function chat(input: ChatInput): Promise<ChatResult> {
  const [categories, locations] = await Promise.all([
    activeCategories(),
    knownLocations(),
  ]);
  const constraints = extractConstraints(input.message, categories, locations);
  const docs = asksForListings(constraints, input.message)
    ? await retrieveListings(constraints)
    : [];
  const entries = await enrichListings(docs);
  const suggestedListings = entries.map(toSuggestedListing);
  const suggestedCategories = deriveSuggestedCategories(
    entries,
    constraints,
    categories,
  );

  let reply: string;
  try {
    const text = await callGemini(
      buildSystemInstruction(
        buildListingContext(entries),
        categories.map((c) => c.name),
      ),
      toContents(input),
    );
    reply = text || SAFETY_DEFLECTION;
  } catch (error) {
    if (!(error instanceof GeminiError)) throw error;
    logGeminiFailure(error);
    const { status, message } = FAILURES[error.kind];
    throw new AiUnavailableError(
      { status, message, retryAfterSeconds: error.retryAfterSeconds },
      suggestedListings,
      suggestedCategories,
    );
  }

  return { reply, suggestedListings, suggestedCategories };
}

// ---------------------------------------------------------------------------
// Health check (admin): a real, one-token generation. Listing or reading the
// model succeeds even for a retired model that refuses to generate.
// ---------------------------------------------------------------------------

export async function checkAiHealth(): Promise<boolean> {
  try {
    await requestGemini({
      contents: [{ role: 'user', parts: [{ text: 'ping' }] }],
      generationConfig: { maxOutputTokens: 1 },
    });
    return true;
  } catch (error) {
    if (!(error instanceof GeminiError)) throw error;
    logGeminiFailure(error);
    return false;
  }
}
