const express = require('express');
const Tracking = require('../models/Tracking');
const { getIsConnected } = require('../config/db');
const { listAccountsAsync } = require('../services/tokenService');
const { verifyLink, recordOpen, recordClick, markSelfView, toSummary } = require('../services/trackingService');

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
async function ownershipChecker(profileId) {
  const ownEmails = new Set((await listAccountsAsync(profileId)).map(a => a.email.toLowerCase()));
  return (doc) => doc.profileId === profileId || ownEmails.has((doc.senderEmail || '').toLowerCase());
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

/** POST /api/tracking/self { trackIds: [...] } — the sender is viewing their own sent email */
apiRouter.post('/self', async (req, res) => {
  try {
    const trackIds = (Array.isArray(req.body.trackIds) ? req.body.trackIds : [])
      .map(String).filter(id => TRACK_ID_RE.test(id)).slice(0, 50);
    const isOwner = await ownershipChecker(req.profileId);
    const updated = await markSelfView(trackIds, async (doc) => isOwner(doc));
    res.json({ success: true, updated });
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
