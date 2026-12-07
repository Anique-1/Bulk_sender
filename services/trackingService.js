/**
 * Email open & link-click tracking (like Mailtrack):
 *  - opens:  an invisible 1x1 image <img src=".../t/o/<id>.gif"> is added to each email
 *  - clicks: every http(s) link is rewritten to ".../t/c/<id>?u=<url>&s=<signature>"
 * The recipient sees nothing; the sender sees ✓ / ✓✓ in SendEO and in Gmail (via the extension).
 */
const crypto = require('crypto');
const Tracking = require('../models/Tracking');

const MAX_EVENTS = 50;
const DUPLICATE_WINDOW_MS = 30 * 1000;   // the same proxy often fetches twice in a row
const SELF_WINDOW_MS = 2 * 60 * 1000;    // ignore opens while the sender looks at their own email

function baseUrl() {
  return (process.env.PUBLIC_API_URL || process.env.RENDER_EXTERNAL_URL || 'https://bulk-sender-yqev.onrender.com')
    .replace(/\/+$/, '');
}

function secret() {
  return process.env.TRACKING_SECRET || process.env.GOOGLE_CLIENT_SECRET || 'sendeo-tracking-dev-secret';
}

function newTrackId() {
  return crypto.randomBytes(12).toString('base64url'); // 16 url-safe chars, unguessable
}

/** Signature so /t/c can only redirect to links that were really in the email (no open redirect) */
function signLink(trackId, url) {
  return crypto.createHmac('sha256', secret()).update(`${trackId}|${url}`).digest('base64url').slice(0, 16);
}

function verifyLink(trackId, url, sig) {
  if (typeof sig !== 'string' || sig.length !== 16) return false;
  const expected = signLink(trackId, url);
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(sig));
}

const decodeEntities = (s) => s
  .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>');

function clickUrl(trackId, url) {
  return `${baseUrl()}/t/c/${trackId}?u=${encodeURIComponent(url)}&s=${signLink(trackId, url)}`;
}

function pixelUrl(trackId) {
  return `${baseUrl()}/t/o/${trackId}.gif`;
}

/**
 * Adds the open pixel and rewrites links in an HTML body.
 */
function injectTracking(html, trackId, { opens = true, clicks = true } = {}) {
  let out = html || '';

  if (clicks) {
    out = out.replace(/(<a\b[^>]*?\bhref\s*=\s*)(["'])(https?:\/\/[^"']+)\2/gi, (m, pre, quote, rawUrl) => {
      const url = decodeEntities(rawUrl);
      if (url.startsWith(baseUrl())) return m; // never double-wrap
      return `${pre}${quote}${clickUrl(trackId, url).replace(/&/g, '&amp;')}${quote}`;
    });
  }

  if (opens) {
    const pixel = `<img src="${pixelUrl(trackId)}" width="1" height="1" alt="" border="0" style="width:1px;height:1px;border:0;margin:0;padding:0;opacity:0" />`;
    out = /<\/body>/i.test(out) ? out.replace(/<\/body>/i, `${pixel}</body>`) : out + pixel;
  }

  return out;
}

/** Which mail client/proxy fetched the image (no IP addresses are stored) */
function detectClient(userAgent = '') {
  const ua = userAgent.toLowerCase();
  if (ua.includes('googleimageproxy') || ua.includes('ggpht')) return 'gmail';
  if (ua.includes('microsoft') || ua.includes('outlook')) return 'outlook';
  if (ua.includes('apple') || ua.includes('mac os') || ua.includes('iphone')) return 'apple';
  return 'other';
}

async function recordOpen(trackId, userAgent) {
  const doc = await Tracking.findOne({ trackId }).select('selfUntil lastOpenAt status').lean();
  if (!doc || doc.status === 'draft') return;  // drafts are never opened by recipients
  const now = new Date();
  if (doc.selfUntil && doc.selfUntil > now) return;                                 // sender viewing own email
  if (doc.lastOpenAt && now - new Date(doc.lastOpenAt) < DUPLICATE_WINDOW_MS) return; // duplicate fetch

  await Tracking.updateOne({ trackId }, {
    $inc: { openCount: 1 },
    $set: { lastOpenAt: now },
    $min: { firstOpenAt: now },
    $push: { opens: { $each: [{ at: now, via: detectClient(userAgent) }], $slice: -MAX_EVENTS } }
  });
  // $min ignores null, so set firstOpenAt explicitly the first time
  await Tracking.updateOne({ trackId, firstOpenAt: null }, { $set: { firstOpenAt: now } });
}

async function recordClick(trackId, url, userAgent) {
  const now = new Date();
  const doc = await Tracking.findOne({ trackId }).select('openCount').lean();
  if (!doc) return;
  const update = {
    $inc: { clickCount: 1 },
    $set: { lastClickAt: now },
    $push: { clicks: { $each: [{ at: now, url, via: detectClient(userAgent) }], $slice: -MAX_EVENTS } }
  };
  // A click proves the email was opened, even if images were blocked
  if (!doc.openCount) {
    update.$inc.openCount = 1;
    update.$set.firstOpenAt = now;
    update.$set.lastOpenAt = now;
    update.$push.opens = { $each: [{ at: now, via: 'click' }], $slice: -MAX_EVENTS };
  }
  await Tracking.updateOne({ trackId }, update);
}

/**
 * The extension saw the sender looking at their own sent email in Gmail:
 * remove opens from the last 2 minutes (they were the sender) and ignore the next 2 minutes.
 */
async function markSelfView(trackIds, isOwner) {
  const now = Date.now();
  const since = new Date(now - SELF_WINDOW_MS);
  const docs = await Tracking.find({ trackId: { $in: trackIds } });
  let changed = 0;
  for (const doc of docs) {
    if (!(await isOwner(doc))) continue;
    const keep = doc.opens.filter(o => o.at < since);
    const removed = doc.opens.length - keep.length;
    if (removed > 0) {
      doc.opens = keep;
      doc.openCount = Math.max(0, doc.openCount - removed);
      doc.lastOpenAt = keep.length ? keep[keep.length - 1].at : null;
      if (doc.openCount === 0) doc.firstOpenAt = null;
    }
    doc.selfUntil = new Date(now + SELF_WINDOW_MS);
    await doc.save();
    changed++;
  }
  return changed;
}

/** Public shape sent to the extension / web app */
function toSummary(doc) {
  return {
    trackId: doc.trackId,
    jobId: doc.jobId,
    senderEmail: doc.senderEmail,
    source: doc.source || 'campaign',
    recipients: doc.recipients || [],
    threadId: doc.gmailThreadId,
    recipient: doc.recipient,
    recipientName: doc.recipientName,
    subject: doc.subject,
    sentAt: doc.sentAt,
    openCount: doc.openCount || 0,
    firstOpenAt: doc.firstOpenAt,
    lastOpenAt: doc.lastOpenAt,
    opens: (doc.opens || []).slice(-10).reverse(),
    clickCount: doc.clickCount || 0,
    clicks: (doc.clicks || []).slice(-10).reverse(),
    clickLinks: clickLinksOf(doc.clicks || [])
  };
}

/** How many times each link was clicked (from the last 50 clicks), most-clicked first */
function clickLinksOf(clicks) {
  const byUrl = new Map();
  for (const c of clicks) {
    if (!c || !c.url) continue;
    const entry = byUrl.get(c.url) || { url: c.url, count: 0, lastAt: null };
    entry.count++;
    if (!entry.lastAt || new Date(c.at) > new Date(entry.lastAt)) entry.lastAt = c.at;
    byUrl.set(c.url, entry);
  }
  return [...byUrl.values()].sort((a, b) => b.count - a.count || new Date(b.lastAt) - new Date(a.lastAt)).slice(0, 10);
}

module.exports = {
  newTrackId,
  injectTracking,
  verifyLink,
  recordOpen,
  recordClick,
  markSelfView,
  toSummary,
  pixelUrl,
  clickUrl
};
