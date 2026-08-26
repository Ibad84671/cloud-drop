'use strict';

/**
 * CloudDrop - POST /send-email
 *
 * Sends the canonical transfer link to a recipient via SES. The download link
 * is constructed server-side from FRONTEND_BASE_URL - never from input - and
 * the caller must hold the transfer's completion token.
 *
 * Disabled with a clear 503 until SES_SOURCE_EMAIL is configured, so the
 * feature degrades gracefully instead of erroring mysteriously.
 */

const crypto = require('node:crypto');

const { SESClient, SendEmailCommand } = require('@aws-sdk/client-ses');
const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, GetCommand } = require('@aws-sdk/lib-dynamodb');

const ses = new SESClient({});
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));

const CONFIG = {
  tableName: env('TABLE_NAME'),
  sourceEmail: process.env.SES_SOURCE_EMAIL || '',
  frontendBaseUrl: env('FRONTEND_BASE_URL'),
};

function env(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------
function corsHeaders() {
  return {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': process.env.ALLOWED_ORIGIN || '*',
    'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-Completion-Token',
    'Cache-Control': 'no-store',
  };
}

function ok(statusCode, data) {
  return { statusCode, headers: corsHeaders(), body: JSON.stringify({ success: true, data }) };
}

function fail(statusCode, code, message) {
  return { statusCode, headers: corsHeaders(), body: JSON.stringify({ success: false, error: { code, message } }) };
}

class HttpError extends Error {
  constructor(statusCode, code, message) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

/** Wraps a handler so unexpected errors never leak internals to clients. */
function withErrorHandling(name, handler) {
  return async (event) => {
    try {
      return await handler(event);
    } catch (err) {
      if (err instanceof HttpError) return fail(err.statusCode, err.code, err.message);
      console.error(`${name} failed`, { name: err?.name, message: err?.message });
      return fail(500, 'EMAIL_SEND_FAILED', 'Unable to send the transfer email. Please try again.');
    }
  };
}

function readJsonBody(event) {
  if (!event.body) return {};
  try {
    return typeof event.body === 'string' ? JSON.parse(event.body) : event.body;
  } catch {
    throw new HttpError(400, 'INVALID_REQUEST', 'Malformed request body.');
  }
}

/** Constant-time comparison so response timing cannot leak the token. */
function tokensMatch(provided, expected) {
  if (!provided || !expected) return false;
  const a = crypto.createHash('sha256').update(String(provided)).digest();
  const b = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}

// ---------------------------------------------------------------------------
// Email content
// ---------------------------------------------------------------------------
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Escapes untrusted values used inside the HTML email body. */
function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function formatExpiry(value) {
  if (!value) return 'soon';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'soon';
  return date.toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'UTC', timeZoneName: 'short' });
}

function buildEmail({ name, link, expiry, details }) {
  const safeName = escapeHtml(name);
  const safeLink = escapeHtml(link);
  const safeExpiry = escapeHtml(expiry);

  const text = [
    'Hello,',
    '',
    'A file transfer has been shared with you using CloudDrop.',
    '',
    'Your files are available through the secure link below:',
    '',
    link,
    '',
    'This transfer is temporary and will expire automatically.',
    '',
    'Transfer details:',
    ...details.map((line) => `- ${line}`),
    `- Expires: ${expiry}`,
    '',
    'CloudDrop',
    'Fast. Simple. Secure.',
  ].join('\n');

  // Table-based layout keeps the design intact across common email clients.
  const detailRows = details
    .map((line) => {
      const [label, ...rest] = line.split(': ');
      const value = rest.join(': ');
      return [
        '<tr>',
          `<td style="padding:6px 18px 6px 0;color:#6b7280;font-size:13px;white-space:nowrap">${escapeHtml(label)}</td>`,
          `<td style="padding:6px 0;color:#111827;font-size:13px;font-weight:bold">${escapeHtml(value)}</td>`,
        '</tr>',
      ].join('');
    })
    .join('');
  const expiryRow = [
    '<tr>',
      `<td style="padding:6px 18px 6px 0;color:#6b7280;font-size:13px;white-space:nowrap">Expires</td>`,
      `<td style="padding:6px 0;color:#111827;font-size:13px;font-weight:bold">${safeExpiry}</td>`,
    '</tr>',
  ].join('');

  const html = [
    '<div style="margin:0;padding:0;background-color:#f4f5f7">',
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f4f5f7;padding:24px 12px">',
    '<tr><td align="center">',
    '<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#ffffff;border-radius:14px;font-family:Arial,Helvetica,sans-serif;text-align:left">',
    '<tr><td style="padding:26px 32px 0">',
    '<span style="font-size:11px;font-weight:bold;letter-spacing:2px;color:#ff8c06;text-transform:uppercase">CloudDrop</span>',
    '<h2 style="margin:10px 0 12px;color:#111827;font-size:21px;line-height:1.3">A file was shared with you via CloudDrop</h2>',
    `<p style="margin:0 0 16px;color:#374151;font-size:14px;line-height:1.6">Hello,</p>`,
    `<p style="margin:0 0 16px;color:#374151;font-size:14px;line-height:1.6"><strong>${safeName}</strong> has been shared with you using CloudDrop.</p>`,
    `<p style="margin:0 0 20px;color:#374151;font-size:14px;line-height:1.6">Your files are available through the secure link below:</p>`,
    '</td></tr>',
    '<tr><td align="center" style="padding:0 32px 22px">',
    `<a href="${safeLink}" style="display:inline-block;background:#ff9418;color:#111827;padding:13px 30px;border-radius:10px;text-decoration:none;font-weight:bold;font-size:15px">Download files</a>`,
    '</td></tr>',
    '<tr><td style="padding:0 32px 22px">',
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f9fafb;border:1px solid #e5e7eb;border-radius:10px;padding:14px 18px">',
    detailRows,
    expiryRow,
    '</table>',
    `<p style="margin:16px 0 0;color:#6b7280;font-size:13px;line-height:1.6">Or copy this link into your browser:<br>${safeLink}</p>`,
    `<p style="margin:16px 0 0;color:#6b7280;font-size:13px;line-height:1.6">This transfer is temporary and will expire automatically.</p>`,
    '</td></tr>',
    '<tr><td style="padding:18px 32px 26px;border-top:1px solid #e5e7eb">',
    '<p style="margin:0;color:#9ca3af;font-size:12px"><strong style="color:#374151">CloudDrop</strong> &middot; Fast. Simple. Secure.</p>',
    '</td></tr>',
    '</table>',
    '</td></tr>',
    '</table>',
    '</div>',
  ].join('\n');

  return { text, html };
}

/** Human-readable byte size for the email summary. */
function humanSize(bytes) {
  const size = Number(bytes);
  if (!Number.isFinite(size) || size <= 0) return null;
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  if (size < 1024 * 1024 * 1024) return `${(size / 1024 / 1024).toFixed(1)} MB`;
  return `${(size / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------
exports.handler = withErrorHandling('send-email', async (event) => {
  // Feature flag first: a clear, actionable error instead of a send failure.
  if (!CONFIG.sourceEmail) {
    throw new HttpError(503, 'EMAIL_SHARING_DISABLED', 'Email sharing is not enabled on this deployment.');
  }

  const body = readJsonBody(event);
  const to = String(body.to ?? '').trim();
  const transferId = String(body.transferId ?? '').trim();
  const providedToken = String(body.completionToken ?? '').trim();

  if (!EMAIL_RE.test(to) || to.length > 254) {
    throw new HttpError(400, 'INVALID_EMAIL', 'Enter a valid recipient email address.');
  }
  if (!UUID_RE.test(transferId)) {
    throw new HttpError(400, 'INVALID_TRANSFER_ID', 'Invalid transfer ID.');
  }
  if (!providedToken || providedToken.length > 128) {
    throw new HttpError(401, 'INVALID_COMPLETION_TOKEN', 'A valid completion token is required to share this transfer.');
  }

  const { Item: item } = await ddb.send(new GetCommand({ TableName: CONFIG.tableName, Key: { transferId } }));
  if (!item) throw new HttpError(404, 'TRANSFER_NOT_FOUND', 'Transfer not found.');
  if (!item.completionToken || !tokensMatch(providedToken, item.completionToken)) {
    throw new HttpError(401, 'INVALID_COMPLETION_TOKEN', 'Invalid completion token.');
  }
  if (item.expiresAt && Date.parse(item.expiresAt) <= Date.now()) {
    throw new HttpError(410, 'TRANSFER_EXPIRED', 'This transfer has expired.');
  }
  if (item.status !== 'ready') {
    throw new HttpError(409, 'TRANSFER_NOT_READY', 'The transfer is not ready to share yet.');
  }

  // The URL is built server-side from trusted configuration only.
  const link = `${CONFIG.frontendBaseUrl.replace(/\/+$/, '')}/t/${encodeURIComponent(transferId)}`;
  const name = item.isBatch ? 'A CloudDrop transfer' : String(item.originalFileName || 'A CloudDrop transfer').slice(0, 180);
  const expiry = formatExpiry(item.expiresAt);

  const fileCount = item.isBatch && Array.isArray(item.files) ? item.files.length : 1;
  const totalSize = humanSize(item.totalSize ?? item.archiveSize ?? item.fileSize);
  const details = [`Files: ${fileCount}`];
  if (totalSize) details.push(`Total size: ${totalSize}`);

  const { text, html } = buildEmail({ name, link, expiry, details });

  await ses.send(
    new SendEmailCommand({
      Source: CONFIG.sourceEmail,
      Destination: { ToAddresses: [to] },
      Message: {
        Subject: { Data: 'A file was shared with you via CloudDrop', Charset: 'UTF-8' },
        Body: { Text: { Data: text, Charset: 'UTF-8' }, Html: { Data: html, Charset: 'UTF-8' } },
      },
    }),
  );

  return ok(200, { sent: true });
});
