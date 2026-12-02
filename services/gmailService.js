const axios = require('axios');
const { getAccountAsync, getAuthenticatedClient } = require('./tokenService');
const { sendSmtpEmail } = require('./mailerService');

/**
 * Encodes a string or buffer to base64url format for Gmail API
 */
function base64UrlEncode(bufferOrStr) {
  const buf = Buffer.isBuffer(bufferOrStr) ? bufferOrStr : Buffer.from(bufferOrStr, 'utf8');
  return buf
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

/** Base64 encode and wrap at 76 chars (RFC 2045) */
function base64Wrapped(bufferOrStr) {
  const buf = Buffer.isBuffer(bufferOrStr) ? bufferOrStr : Buffer.from(bufferOrStr, 'utf8');
  return buf.toString('base64').replace(/.{1,76}/g, '$&\r\n').trim();
}

/** Remove CR/LF so user data can never inject extra MIME headers */
function headerSafe(value) {
  return String(value || '').replace(/[\r\n]+/g, ' ').trim();
}

/** RFC 2047 encoded-word for non-ASCII header values */
function encodeWord(value) {
  const safe = headerSafe(value);
  return /^[\x20-\x7E]*$/.test(safe) ? safe : `=?UTF-8?B?${Buffer.from(safe, 'utf8').toString('base64')}?=`;
}

function contentTypeFor(filename) {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.webp')) return 'image/webp';
  return 'application/octet-stream';
}

/**
 * Download an attachment from Cloudinary or a remote URL. Throws on failure so
 * an email is never sent silently without its attachment.
 */
async function fetchAttachmentBuffer(url) {
  let lastErr;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const response = await axios.get(url, { responseType: 'arraybuffer', timeout: 20000 });
      return Buffer.from(response.data);
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(`Could not download attachment (${url}): ${lastErr.message}`);
}

/**
 * Download every attachment once and return copies carrying a `buffer`.
 * The queue calls this once per campaign instead of once per recipient.
 */
async function prepareAttachments(attachments = []) {
  const prepared = [];
  for (const att of attachments || []) {
    const filename = headerSafe(att.filename || att.name || 'attachment.pdf').replace(/"/g, '');
    if (att.buffer) {
      prepared.push({ ...att, filename });
      continue;
    }
    const fileUrl = att.secureUrl || att.url || att.path;
    if (!fileUrl) continue;
    const buffer = await fetchAttachmentBuffer(fileUrl);
    prepared.push({ url: fileUrl, filename, buffer });
  }
  return prepared;
}

/**
 * Creates RFC 2822 raw email MIME string with full attachment support (PDF, Images, etc.)
 * Bodies are base64 encoded so UTF-8 text (Urdu, Arabic, emoji…) and long HTML lines are delivered intact.
 */
function createRawEmail({ from, to, subject, htmlBody, textBody, attachments = [] }) {
  const stamp = `${Date.now().toString(16)}${Math.random().toString(16).slice(2, 8)}`;
  const altBoundary = `=_alt_${stamp}`;
  const plain = textBody || htmlBody.replace(/<[^>]*>?/gm, '');

  const headers = [
    `From: ${from}`,
    `To: ${headerSafe(to)}`,
    `Subject: ${encodeWord(subject)}`,
    'MIME-Version: 1.0'
  ];

  const altPart = [
    `--${altBoundary}`,
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    base64Wrapped(plain),
    `--${altBoundary}`,
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    base64Wrapped(htmlBody),
    `--${altBoundary}--`
  ];

  if (!attachments || attachments.length === 0) {
    return [
      ...headers,
      `Content-Type: multipart/alternative; boundary="${altBoundary}"`,
      '',
      ...altPart
    ].join('\r\n');
  }

  const mixedBoundary = `=_mix_${stamp}`;
  const parts = [
    ...headers,
    `Content-Type: multipart/mixed; boundary="${mixedBoundary}"`,
    '',
    `--${mixedBoundary}`,
    `Content-Type: multipart/alternative; boundary="${altBoundary}"`,
    '',
    ...altPart
  ];

  for (const att of attachments) {
    if (!att.buffer) continue;
    const encodedName = encodeWord(att.filename);
    parts.push(
      '',
      `--${mixedBoundary}`,
      `Content-Type: ${contentTypeFor(att.filename)}; name="${encodedName}"`,
      'Content-Transfer-Encoding: base64',
      `Content-Disposition: attachment; filename="${encodedName}"`,
      '',
      base64Wrapped(att.buffer)
    );
  }

  parts.push('', `--${mixedBoundary}--`);
  return parts.join('\r\n');
}

/**
 * Unified dispatch function: supports BOTH OAuth accounts & Manual App Password accounts.
 * `attachments` should already be prepared (with buffers) via prepareAttachments().
 */
async function sendGmailMessage({ fromEmail, toEmail, subject, htmlBody, textBody, attachments = [], profileId }) {
  const account = await getAccountAsync(fromEmail, profileId);

  if (!account) {
    throw new Error(`Sender account ${fromEmail} is not connected. Please reconnect it.`);
  }

  const readyAttachments = await prepareAttachments(attachments);

  // Path A: Manual Business Gmail (App Password / SMTP)
  if (account.type === 'smtp') {
    if (!account.smtp || !account.smtp.pass) {
      throw new Error(`Sender ${fromEmail} has no saved App Password. Please re-add it.`);
    }
    return await sendSmtpEmail({
      fromName: account.name,
      fromEmail: account.email,
      pass: account.smtp.pass,
      host: account.smtp.host,
      port: account.smtp.port,
      secure: account.smtp.secure,
      toEmail: headerSafe(toEmail),
      subject: headerSafe(subject),
      htmlBody,
      textBody,
      attachments: readyAttachments
    });
  }

  // Path B: Google OAuth 2.0 (Gmail REST API)
  const auth = await getAuthenticatedClient(fromEmail, profileId);
  const fromHeader = account.name
    ? `${encodeWord(account.name.replace(/"/g, ''))} <${account.email}>`
    : account.email;

  const rawMime = createRawEmail({
    from: fromHeader,
    to: toEmail,
    subject,
    htmlBody,
    textBody,
    attachments: readyAttachments
  });

  const response = await auth.request({
    url: 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send',
    method: 'POST',
    data: { raw: base64UrlEncode(rawMime) }
  });

  return response.data;
}

module.exports = {
  sendGmailMessage,
  prepareAttachments,
  createRawEmail
};
