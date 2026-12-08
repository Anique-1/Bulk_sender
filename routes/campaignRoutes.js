const express = require('express');
const router = express.Router();
const queueService = require('../services/queueService');
const Campaign = require('../models/Campaign');
const Tracking = require('../models/Tracking');
const { getIsConnected } = require('../config/db');
const { getAccountAsync, listAccountsAsync, canSend } = require('../services/tokenService');

const MAX_RECIPIENTS = 10000;

const getProfileId = (req) => req.headers['x-profile-id'] || null;

/** A job may only be read/controlled by the Chrome profile that created it */
function ownsJob(job, profileId) {
  if (!job) return false;
  return (job.profileId || null) === (profileId || null);
}

/**
 * POST /api/campaign/start
 * Starts a new bulk email campaign — free & unlimited for everyone.
 */
router.post('/start', async (req, res) => {
  const { senderEmail, recipients, subjectTemplate, bodyTemplate, attachments, trackOpens, trackClicks } = req.body;
  const profileId = getProfileId(req);

  if (!senderEmail) {
    return res.status(400).json({ success: false, error: 'Sender email is required' });
  }
  if (!recipients || !Array.isArray(recipients) || recipients.length === 0) {
    return res.status(400).json({ success: false, error: 'Recipient list cannot be empty' });
  }
  if (recipients.length > MAX_RECIPIENTS) {
    return res.status(400).json({ success: false, error: `A single campaign can have at most ${MAX_RECIPIENTS} recipients.` });
  }
  if (!subjectTemplate) {
    return res.status(400).json({ success: false, error: 'Subject / Title is required' });
  }
  if (!bodyTemplate) {
    return res.status(400).json({ success: false, error: 'Message body is required' });
  }

  const cleanSender = senderEmail.toLowerCase().trim();

  try {
    // The sender must be connected in THIS Chrome profile
    const account = await getAccountAsync(cleanSender, profileId);
    if (!account) {
      return res.status(403).json({ success: false, error: `Sender ${cleanSender} is not connected in this browser. Please connect it in step 1.` });
    }
    if (!canSend(account)) {
      return res.status(403).json({
        success: false,
        needsReconnect: true,
        error: `${cleanSender} is connected without permission to send email. Remove it, connect it again with Google and tick "Send email on your behalf".`
      });
    }

    const job = queueService.createCampaign({
      senderEmail: cleanSender,
      recipients,
      subjectTemplate,
      bodyTemplate,
      attachments: Array.isArray(attachments) ? attachments : [],
      profileId,
      trackOpens: trackOpens !== false,
      trackClicks: trackClicks !== false
    });

    if (job.total === 0) {
      return res.status(400).json({ success: false, error: 'No valid recipient email addresses were found.' });
    }

    res.json({
      success: true,
      jobId: job.id,
      totalRecipients: job.total,
      attachmentsCount: job.attachments.length,
      message: 'Campaign scheduled successfully'
    });
  } catch (err) {
    console.error('Error starting campaign:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/campaign/history
 * Past campaigns for the accounts connected in this Chrome profile
 */
router.get('/history', async (req, res) => {
  const profileId = getProfileId(req);
  const senderEmail = (req.query.senderEmail || req.query.email || '').toLowerCase().trim();

  if (!getIsConnected() || !profileId) {
    return res.json({ success: true, campaigns: [] });
  }

  try {
    const ownEmails = (await listAccountsAsync(profileId)).map(a => a.email.toLowerCase());
    let emails = ownEmails;
    if (senderEmail) {
      if (!ownEmails.includes(senderEmail)) return res.json({ success: true, campaigns: [] });
      emails = [senderEmail];
    }
    if (emails.length === 0) return res.json({ success: true, campaigns: [] });

    const campaigns = await Campaign.find({ senderEmail: { $in: emails } })
      .sort({ createdAt: -1 })
      .limit(50)
      .select('-logs -bodyTemplate')
      .lean();

    // Opens & clicks per campaign (unique recipients who opened / clicked)
    const stats = await Tracking.aggregate([
      { $match: { jobId: { $in: campaigns.map(c => c.jobId) }, status: 'sent' } },
      { $group: {
        _id: '$jobId',
        tracked: { $sum: 1 },
        opened: { $sum: { $cond: [{ $gt: ['$openCount', 0] }, 1, 0] } },
        clicked: { $sum: { $cond: [{ $gt: ['$clickCount', 0] }, 1, 0] } },
        totalOpens: { $sum: '$openCount' },
        totalClicks: { $sum: '$clickCount' }
      } }
    ]);
    const byJob = Object.fromEntries(stats.map(s => [s._id, s]));
    for (const c of campaigns) {
      const s = byJob[c.jobId];
      c.tracking = s
        ? { tracked: s.tracked, opened: s.opened, clicked: s.clicked, totalOpens: s.totalOpens, totalClicks: s.totalClicks }
        : null;
    }
    return res.json({ success: true, campaigns });
  } catch (err) {
    console.warn('[CampaignRoutes] History fetch error:', err.message);
    return res.json({ success: true, campaigns: [] });
  }
});

/**
 * GET /api/campaign/stream/:jobId
 * Server-Sent Events (SSE) endpoint for live streaming of dispatch progress
 */
router.get('/stream/:jobId', async (req, res) => {
  const { jobId } = req.params;
  const profileId = req.query.profileId || getProfileId(req);
  const job = queueService.getCampaign(jobId);

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const sendInitial = (data) => res.write(`event: initial_state\ndata: ${JSON.stringify(data)}\n\n`);

  if (job && ownsJob(job, profileId)) {
    sendInitial({ jobId: job.id, status: job.status, total: job.total, sent: job.sent, failed: job.failed, error: job.error, logs: job.logs });
    queueService.addSseClient(jobId, res);
    return;
  }

  if (getIsConnected()) {
    try {
      const doc = await Campaign.findOne({ jobId }).lean();
      if (doc && ownsJob(doc, profileId)) {
        sendInitial({ jobId: doc.jobId, status: doc.status, total: doc.totalRecipients, sent: doc.sentCount, failed: doc.failedCount, error: doc.error, logs: doc.logs || [] });
      }
    } catch (e) { /* ignore */ }
  }
  res.end();
});

/**
 * GET /api/campaign/:jobId/status
 * Live in-memory state, falling back to MongoDB after a restart
 */
router.get('/:jobId/status', async (req, res) => {
  const { jobId } = req.params;
  const profileId = getProfileId(req);
  const memJob = queueService.getCampaign(jobId);

  if (memJob) {
    if (!ownsJob(memJob, profileId)) {
      return res.status(404).json({ success: false, error: 'Campaign job not found' });
    }
    return res.json({
      success: true,
      job: {
        id: jobId,
        status: memJob.status,
        total: memJob.total,
        sent: memJob.sent,
        failed: memJob.failed,
        error: memJob.error,
        logs: memJob.logs
      }
    });
  }

  if (getIsConnected()) {
    try {
      const doc = await Campaign.findOne({ jobId }).lean();
      if (doc && ownsJob(doc, profileId)) {
        // Not in memory any more but DB says running → the server restarted mid-campaign
        const interrupted = doc.status === 'running' || doc.status === 'pending' || doc.status === 'paused';
        return res.json({
          success: true,
          job: {
            id: jobId,
            status: interrupted ? 'stopped' : doc.status,
            total: doc.totalRecipients,
            sent: doc.sentCount || 0,
            failed: doc.failedCount || 0,
            error: interrupted ? 'The server restarted while this campaign was running. Remaining emails were not sent.' : doc.error,
            logs: doc.logs || []
          }
        });
      }
    } catch (e) { /* ignore */ }
  }

  res.status(404).json({ success: false, error: 'Campaign job not found' });
});

function controlRoute(action) {
  return (req, res) => {
    try {
      const existing = queueService.getCampaign(req.params.jobId);
      if (!ownsJob(existing, getProfileId(req))) {
        return res.status(404).json({ success: false, error: 'Campaign job not found' });
      }
      const job = queueService[action](req.params.jobId);
      res.json({ success: true, status: job.status });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  };
}

router.post('/:jobId/pause', controlRoute('pauseCampaign'));
router.post('/:jobId/resume', controlRoute('resumeCampaign'));
router.post('/:jobId/stop', controlRoute('stopCampaign'));

module.exports = router;
