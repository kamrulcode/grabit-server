// Automated email notifications (docs/01 §6.7 optional extension).
//
// Delivery is best-effort by design (docs/10 §6 implementation rule):
// every send* helper catches its own failures, logs them, and returns
// false — an SMTP outage must never fail or roll back the business
// operation that triggered the email (approvals, payments and decisions
// have already committed when these run).
//
// Credentials come ONLY from backend env vars (SMTP_*). When SMTP is not
// configured, sends are skipped quietly and in-app notifications (the
// `notifications` collection) remain the record. No credential or SMTP
// detail ever reaches a client response.

import { ObjectId } from 'mongodb';
import nodemailer from 'nodemailer';
import { getDb } from '../../config/db.js';
import { env } from '../../config/env.js';
import { formatBdt } from '../listings/listing.service.js';

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

function smtpConfigured(): boolean {
  return Boolean(env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASS);
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function clientOrigin(): string {
  return (env.CLIENT_ORIGIN[0] ?? 'http://localhost:3000').replace(/\/$/, '');
}

export async function sendEmail(message: EmailMessage): Promise<boolean> {
  if (!smtpConfigured()) {
    console.warn(
      'Email skipped (SMTP not configured) for subject:',
      message.subject,
    );
    return false;
  }

  const port = env.SMTP_PORT ?? 587;
  try {
    const transporter = nodemailer.createTransport({
      host: env.SMTP_HOST,
      port,
      secure: port === 465,
      auth: { user: env.SMTP_USER, pass: env.SMTP_PASS },
    });
    await transporter.sendMail({
      from: env.SMTP_FROM ?? env.EMAIL_FROM ?? 'Grabit <no-reply@grabit.com>',
      to: message.to,
      subject: message.subject,
      text: message.text,
      ...(message.html ? { html: message.html } : {}),
    });
    return true;
  } catch (error) {
    // Log the failure class only — never credentials or SMTP banners in
    // anything user-visible. Server logs get the error for operators.
    console.error('Failed to send email:', error instanceof Error ? error.message : error);
    return false;
  }
}

async function findUserEmail(
  userId: ObjectId,
): Promise<{ name?: string; email?: string } | null> {
  for (const name of ['users', 'user'] as const) {
    const doc = await getDb()
      .collection<{ _id: ObjectId; name?: string; email?: string }>(name)
      .findOne({ _id: userId }, { projection: { name: 1, email: 1 } });
    if (doc) return doc;
  }
  return null;
}

function wrapHtml(title: string, paragraphs: string[], link?: string): string {
  const linkHtml = link
    ? `<p><a href="${escapeHtml(link)}">${escapeHtml(link)}</a></p>`
    : '';
  return `<!doctype html><html><body><h2>${escapeHtml(title)}</h2>${paragraphs
    .map((p) => `<p>${escapeHtml(p)}</p>`)
    .join('')}${linkHtml}<p>— Grabit</p></body></html>`;
}

async function sendToUser(
  userId: ObjectId,
  subject: string,
  text: string,
  html: string,
): Promise<boolean> {
  const user = await findUserEmail(userId).catch(() => null);
  if (!user?.email) {
    console.warn(`No email address on file for user ${userId.toHexString()}; skipping "${subject}"`);
    return false;
  }
  return sendEmail({ to: user.email, subject, text, html });
}

// --- Trigger-specific senders (all best-effort, never throw) ----------------

export async function sendListingApprovedEmail(
  sellerId: ObjectId,
  listingTitle: string,
  listingId: ObjectId,
): Promise<boolean> {
  const link = `${clientOrigin()}/listings/${listingId.toHexString()}`;
  const text = `Your listing "${listingTitle}" has been approved and is now live on the marketplace.\n${link}`;
  return sendToUser(
    sellerId,
    'Your Grabit listing was approved',
    text,
    wrapHtml('Listing approved', [text.split('\n')[0]], link),
  );
}

export async function sendListingRejectedEmail(
  sellerId: ObjectId,
  listingTitle: string,
  reason: string,
): Promise<boolean> {
  const link = `${clientOrigin()}/dashboard/seller/listings?status=rejected`;
  const text = `Your listing "${listingTitle}" was rejected. Reason: ${reason}\nYou can edit the listing and resubmit it for review.`;
  return sendToUser(
    sellerId,
    'Your Grabit listing was rejected',
    text,
    wrapHtml('Listing rejected', [text.split('\n')[0]], link),
  );
}

export async function sendSellerApplicationApprovedEmail(
  userId: ObjectId,
): Promise<boolean> {
  const link = `${clientOrigin()}/dashboard/seller`;
  const text =
    'Your seller application was approved. You can start listing items now.';
  return sendToUser(
    userId,
    'Your Grabit seller application was approved',
    text,
    wrapHtml('Seller application approved', [text], link),
  );
}

export async function sendSellerApplicationRejectedEmail(
  userId: ObjectId,
  reason: string,
): Promise<boolean> {
  const link = `${clientOrigin()}/dashboard/user/become-seller`;
  const text = `Your seller application was rejected. Reason: ${reason}`;
  return sendToUser(
    userId,
    'Your Grabit seller application was rejected',
    text,
    wrapHtml('Seller application rejected', [text], link),
  );
}

export async function sendPaymentSuccessEmail(
  buyerId: ObjectId,
  input: {
    orderId: ObjectId;
    listingTitle: string;
    amountPoisha: number;
    transactionId: string;
  },
): Promise<boolean> {
  // One buyer-facing email covering both named triggers: the payment
  // succeeded and the order is confirmed.
  const link = `${clientOrigin()}/dashboard/user/orders/${input.orderId.toHexString()}`;
  const amount = formatBdt(input.amountPoisha);
  const text = [
    `Payment successful — your order is confirmed.`,
    `Item: ${input.listingTitle}`,
    `Amount paid: ${amount}`,
    `Transaction ID: ${input.transactionId}`,
    `Order ID: ${input.orderId.toHexString()}`,
    link,
  ].join('\n');
  return sendToUser(
    buyerId,
    'Payment successful — your Grabit order is confirmed',
    text,
    wrapHtml(
      'Payment successful — order confirmed',
      [
        `Item: ${input.listingTitle}`,
        `Amount paid: ${amount}`,
        `Transaction ID: ${input.transactionId}`,
      ],
      link,
    ),
  );
}

export async function sendOrderPlacedEmail(
  sellerId: ObjectId,
  input: {
    orderId: ObjectId;
    listingTitle: string;
    amountPoisha: number;
  },
): Promise<boolean> {
  const link = `${clientOrigin()}/dashboard/seller/sales`;
  const text = `You received a new order for "${input.listingTitle}" (${formatBdt(input.amountPoisha)}). Please ship it soon.\n${link}`;
  return sendToUser(
    sellerId,
    'New Grabit order received',
    text,
    wrapHtml('New order received', [text.split('\n')[0]], link),
  );
}

export async function sendPaymentRefundedEmail(
  buyerId: ObjectId,
  input: {
    orderId: ObjectId;
    listingTitle: string;
    amountPoisha: number;
    reason: string;
  },
): Promise<boolean> {
  const link = `${clientOrigin()}/dashboard/user/orders/${input.orderId.toHexString()}`;
  const text = `Your payment for "${input.listingTitle}" (${formatBdt(input.amountPoisha)}) has been refunded. Reason: ${input.reason}`;
  return sendToUser(
    buyerId,
    'Your Grabit payment was refunded',
    text,
    wrapHtml('Payment refunded', [text], link),
  );
}

export async function sendPromotionActivatedEmail(
  sellerId: ObjectId,
  input: { listingTitle: string; listingId: ObjectId; expiresAt: Date },
): Promise<boolean> {
  const link = `${clientOrigin()}/listings/${input.listingId.toHexString()}`;
  const text = `Your listing "${input.listingTitle}" is now promoted and featured on Grabit until ${input.expiresAt.toISOString().slice(0, 10)}.`;
  return sendToUser(
    sellerId,
    'Your Grabit listing is now promoted',
    text,
    wrapHtml('Listing promoted', [text], link),
  );
}
