const express = require('express');
const Tracking = require('../models/Tracking');
const { getIsConnected } = require('../config/db');
const { listAccountsAsync } = require('../services/tokenService');
const { verifyLink, recordOpen, recordClick, markSelfView, toSummary, newTrackId, pixelUrl } = require('../services/trackingService');

const DRAFT_TTL_MS = 7 * 24 * 3600 * 1000;
const EMAIL_RE = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;

// 1x1 transparent GIF
const PIXEL = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
const TRACK_ID_RE = /^[A-Za-z0-9_-]{8,40}$/;

/* ------------------------------------------------------------------ */
/* Public endpoints hit by the recipient's mail client (no auth)       */
/* ------------------------------------------------------------------ */
const publicRouter = express.Router();

publicRouter.get('/t/o/:file', (req, res) => {
  const trackId = String(req.params.file || '').replace(/\.gif$/i, '');
  res.set({
    'Content-Type': 'image/gif',
    'Content-Length': PIXEL.length,
    'Cache-Control': 'no-store, no-cache, must-revalidate, private, max-age=0',
    Pragma: 'no-cache',
    Expires: '0'
  });
  res.end(PIXEL); // answer immediately, record in the background
  if (TRACK_ID_RE.test(trackId) && getIsConnected()) {
    recordOpen(trackId, req.get('user-agent')).catch(e => console.warn('[Tracking] open:', e.message));
  }
});

publicRouter.get('/t/c/:trackId', async (req, res) => {
  const { trackId } = req.params;
  const url = String(req.query.u || '');
  const sig = String(req.query.s || '');
  const validUrl = /^https?:\/\//i.test(url);

  if (!validUrl || !TRACK_ID_RE.test(trackId) || !verifyLink(trackId, url, sig)) {
    // Never redirect to a link we did not sign (prevents open-redirect abuse)
    return res.status(400).send('Invalid or expired link.');
  }
  res.redirect(302, url);
  if (getIsConnected()) {
    recordClick(trackId, url, req.get('user-agent')).catch(e => console.warn('[Tracking] click:', e.message));
  }
});

/* ------------------------------------------------------------------ */
/* Authenticated endpoints for the extension & web app (x-profile-id) */
/* ------------------------------------------------------------------ */
const apiRouter = express.Router();

/**
 * Who may see a tracked email: the browser profile that sent it, or any profile that has
 * the same sender account connected (so emails sent from the web app also show in Gmail
 * when the extension is connected to that Gmail account).
 */
// Connected accounts per browser profile, remembered briefly so every check-mark lookup
// doesn't re-read the account list (Gmail asks often).
const ownedCache = new Map(); // profileId -> { emails: Set, at }
const OWNED_TTL_MS = 60 * 1000;

async function ownedEmails(profileId) {
  const hit = ownedCache.get(profileId);
  if (hit && Date.now() - hit.at < OWNED_TTL_MS) return hit.emails;
  const emails = new Set((await listAccountsAsync(profileId)).map(a => a.email.toLowerCase()));
  ownedCache.set(profileId, { emails, at: Date.now() });
  if (ownedCache.size > 5000) ownedCache.delete(ownedCache.keys().next().value);
  return emails;
}

async function ownershipChecker(profileId) {
  const ownEmails = await ownedEmails(profileId);
  return (doc) => doc.profileId === profileId || ownEmails.has((doc.senderEmail || '').toLowerCase());
}

/** Group tracked emails by Gmail conversation (a thread can hold several tracked emails) */
function groupByThread(docs, isOwner) {
  const threads = {};
  for (const doc of docs) {
    if (!doc.gmailThreadId || !isOwner(doc)) continue;
    const t = threads[doc.gmailThreadId] || (threads[doc.gmailThreadId] = { emails: [], openCount: 0, clickCount: 0 });
    const summary = toSummary(doc);
    t.emails.push(summary);
    t.openCount += summary.openCount;
    t.clickCount += summary.clickCount;
  }
  return threads;
}

apiRouter.use((req, res, next) => {
  req.profileId = req.headers['x-profile-id'] || null;
  if (!req.profileId) return res.status(400).json({ success: false, error: 'Missing browser profile id.' });
  if (!getIsConnected()) return res.json({ success: true, items: [] });
  next();
});

/** POST /api/tracking/threads { threadIds: [...] } — status for Gmail conversations */
apiRouter.post('/threads', async (req, res) => {
  try {
    const threadIds = (Array.isArray(req.body.threadIds) ? req.body.threadIds : [])
      .map(String).filter(id => /^[0-9a-f]{8,24}$/i.test(id)).slice(0, 200);
    if (threadIds.length === 0) return res.json({ success: true, threads: {} });

    const isOwner = await ownershipChecker(req.profileId);
    const docs = await Tracking.find({ gmailThreadId: { $in: threadIds }, status: 'sent' })
      .sort({ sentAt: -1 }).lean();

    // A thread can contain several tracked emails (follow-ups): combine them
    const threads = {};
    for (const doc of docs) {
      if (!isOwner(doc)) continue;
      const t = threads[doc.gmailThreadId] || (threads[doc.gmailThreadId] = { emails: [], openCount: 0, clickCount: 0 });
      const summary = toSummary(doc);
      t.emails.push(summary);
      t.openCount += summary.openCount;
      t.clickCount += summary.clickCount;
    }
    res.json({ success: true, threads });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/tracking/self { trackIds: [...], viewerEmail }
 * Gmail is showing these tracked emails. Only when the Gmail account viewing them IS the sender
 * do we ignore the open — a recipient reading the email in the same browser is a real open.
 */
apiRouter.post('/self', async (req, res) => {
  try {
    const trackIds = (Array.isArray(req.body.trackIds) ? req.body.trackIds : [])
      .map(String).filter(id => TRACK_ID_RE.test(id)).slice(0, 50);
    const viewerEmail = String(req.body.viewerEmail || '').toLowerCase().trim();
    if (!viewerEmail) return res.json({ success: true, updated: 0 });
    const isOwner = await ownershipChecker(req.profileId);
    const updated = await markSelfView(trackIds, async (doc) => isOwner(doc) && doc.senderEmail === viewerEmail);
    res.json({ success: true, updated });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/tracking/sent?email=&limit=500
 * Everything the extension needs to draw check marks for this Gmail account in ONE request
 * (fetched when Gmail opens and cached in the browser, so ticks show instantly).
 */
apiRouter.get('/sent', async (req, res) => {
  try {
    const email = String(req.query.email || '').toLowerCase().trim();
    const limit = Math.min(1000, Math.max(1, parseInt(req.query.limit, 10) || 500));
    const isOwner = await ownershipChecker(req.profileId);
    if (!email || !isOwner({ senderEmail: email })) return res.json({ success: true, threads: {} });
    const docs = await Tracking.find({ senderEmail: email, status: 'sent', gmailThreadId: { $ne: null } })
      .sort({ sentAt: -1 }).limit(limit).lean();
    res.json({ success: true, threads: groupByThread(docs, isOwner), serverTime: new Date().toISOString() });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/** GET /api/tracking/status?email= — is this Gmail account connected to SendEO in this browser? */
apiRouter.get('/status', async (req, res) => {
  try {
    const email = String(req.query.email || '').toLowerCase().trim();
    const accounts = await listAccountsAsync(req.profileId);
    res.json({
      success: true,
      email,
      connected: Boolean(email) && accounts.some(a => a.email.toLowerCase() === email),
      accounts: accounts.map(a => a.email)
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/tracking/compose/start { senderEmail }
 * Called when a Gmail compose window opens: returns a tracking id + pixel URL that the
 * extension inserts into the email when the user clicks Send. Unsent drafts expire after 7 days.
 */
apiRouter.post('/compose/start', async (req, res) => {
  try {
    const senderEmail = String(req.body.senderEmail || '').toLowerCase().trim();
    const accounts = await listAccountsAsync(req.profileId);
    if (!accounts.some(a => a.email.toLowerCase() === senderEmail)) {
      return res.status(403).json({ success: false, error: 'This Gmail account is not connected to SendEO.' });
    }
    const trackId = newTrackId();
    await Tracking.create({
      trackId,
      profileId: req.profileId,
      senderEmail,
      source: 'gmail',
      status: 'draft',
      expiresAt: new Date(Date.now() + DRAFT_TTL_MS)
    });
    res.json({ success: true, trackId, pixelUrl: pixelUrl(trackId) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/** POST /api/tracking/compose/sent { trackId, recipients, subject } — the user clicked Send in Gmail */
apiRouter.post('/compose/sent', async (req, res) => {
  try {
    const trackId = String(req.body.trackId || '');
    const recipients = (Array.isArray(req.body.recipients) ? req.body.recipients : [])
      .map(r => String(r).toLowerCase().trim()).filter(r => EMAIL_RE.test(r)).slice(0, 100);
    const subject = String(req.body.subject || '').slice(0, 500);
    const doc = await Tracking.findOne({ trackId, profileId: req.profileId, source: 'gmail' });
    if (!doc) return res.status(404).json({ success: false, error: 'Unknown tracking id.' });
    doc.status = 'sent';
    doc.sentAt = new Date();
    doc.expiresAt = null;
    doc.recipients = recipients;
    doc.recipient = recipients[0] || '';
    doc.subject = subject;
    await doc.save();
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/tracking/link { trackId, threadId, viewerEmail }
 * Attach the SENDER's Gmail conversation id to an email. Conversation ids differ per mailbox,
 * so a recipient's view must never overwrite it.
 */
apiRouter.post('/link', async (req, res) => {
  try {
    const trackId = String(req.body.trackId || '');
    const threadId = String(req.body.threadId || '').toLowerCase();
    const viewerEmail = String(req.body.viewerEmail || '').toLowerCase().trim();
    if (!/^[0-9a-f]{8,24}$/.test(threadId)) return res.status(400).json({ success: false, error: 'Bad thread id.' });
    const isOwner = await ownershipChecker(req.profileId);
    const doc = await Tracking.findOne({ trackId, status: 'sent' });
    if (!doc || !isOwner(doc)) return res.status(404).json({ success: false, error: 'Unknown tracking id.' });
    if (viewerEmail !== doc.senderEmail) return res.json({ success: true, linked: false }); // recipient's mailbox
    if (doc.gmailThreadId !== threadId) {
      doc.gmailThreadId = threadId;
      await doc.save();
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/** GET /api/tracking/campaign/:jobId — per-recipient opens & clicks for one campaign */
apiRouter.get('/campaign/:jobId', async (req, res) => {
  try {
    const isOwner = await ownershipChecker(req.profileId);
    const docs = await Tracking.find({ jobId: req.params.jobId, status: 'sent' }).sort({ sentAt: 1 }).lean();
    const items = docs.filter(isOwner).map(toSummary);
    res.json({ success: true, items });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/** GET /api/tracking/recent?since=ISO — latest opens/clicks (for notifications) */
apiRouter.get('/recent', async (req, res) => {
  try {
    const since = req.query.since ? new Date(req.query.since) : new Date(Date.now() - 24 * 3600 * 1000);
    const isOwner = await ownershipChecker(req.profileId);
    const docs = await Tracking.find({
      status: 'sent',
      $or: [{ lastOpenAt: { $gt: since } }, { lastClickAt: { $gt: since } }]
    }).sort({ lastOpenAt: -1 }).limit(50).lean();
    res.json({ success: true, items: docs.filter(isOwner).map(toSummary) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = { publicRouter, apiRouter };
