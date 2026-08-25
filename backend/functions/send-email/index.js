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

function buildEmail(name, link, expiry) {
  const safeName = escapeHtml(name);
  const safeLink = escapeHtml(link);
  const text = [
    'Files shared with you via CloudDrop',
    '',
    name,
    '',
    'Your files are ready to download.',
    `Download: ${link}`,
    '',
    `This link expires ${expiry}.`,
    '',
    'CloudDrop',
  ].join('\n');
  const html = [
    '<div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;margin:0 auto;padding:24px">',
    `<h2 style="margin:0 0 12px">Files shared with you via CloudDrop</h2>`,
    `<p style="margin:0 0 16px"><strong>${safeName}</strong></p>`,
    `<p style="margin:0 0 20px"><a href="${safeLink}" style="display:inline-block;background:#ff9418;color:#111827;padding:12px 22px;border-radius:10px;text-decoration:none;font-weight:bold">Download files</a></p>`,
    `<p style="color:#6b7280;font-size:13px;margin:0">Or copy this link into your browser:<br>${safeLink}</p>`,
    `<p style="color:#6b7280;font-size:13px;margin:16px 0 0">This link expires ${escapeHtml(expiry)}.</p>`,
    '</div>',
  ].join('\n');
  return { text, html };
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
  const name = item.isBatch ? 'CloudDrop transfer' : String(item.originalFileName || 'CloudDrop transfer').slice(0, 180);
  const expiry = formatExpiry(item.expiresAt);
  const { text, html } = buildEmail(name, link, expiry);

  await ses.send(
    new SendEmailCommand({
      Source: CONFIG.sourceEmail,
      Destination: { ToAddresses: [to] },
      Message: {
        Subject: { Data: 'Files shared with you via CloudDrop', Charset: 'UTF-8' },
        Body: { Text: { Data: text, Charset: 'UTF-8' }, Html: { Data: html, Charset: 'UTF-8' } },
      },
    }),
  );

  return ok(200, { sent: true });
});
