const { EventEmitter } = require('events');

/**
 * Errors that will fail for EVERY recipient (account permission / login problems).
 * When one happens the campaign stops right away instead of failing the whole list.
 */
function accountProblem(err, message) {
  const status = err && (err.code || (err.response && err.response.status));
  const text = `${message || ''} ${(err && err.message) || ''}`.toLowerCase();
  if (text.includes('insufficient authentication scopes') || text.includes('insufficientpermissions') || text.includes('insufficient permission')) {
    return 'This Gmail account was connected without permission to send email. Remove it, connect it again with Google and tick "Send email on your behalf".';
  }
  if (text.includes('invalid_grant') || text.includes('token has been expired or revoked') || status === 401 || status === '401') {
    return 'Google signed this Gmail account out (access expired or was removed). Remove it and connect it again.';
  }
  if (text.includes('invalid login') || text.includes('authentication failed') || text.includes('username and password not accepted') || status === 'EAUTH') {
    return 'The email server rejected the password for this account. Remove it and connect it again with the correct password.';
  }
  return null;
}
const { v4: uuidv4 } = require('uuid');
const { sendGmailMessage, prepareAttachments } = require('./gmailService');
const { incrementSentCount } = require('./tokenService');
const { getIsConnected } = require('../config/db');
const Campaign = require('../models/Campaign');
const Tracking = require('../models/Tracking');
const { newTrackId, injectTracking } = require('./trackingService');

const DELAY_MS = 3000;                 // Safe 3s interval between emails
const JOB_RETENTION_MS = 6 * 60 * 60 * 1000; // Finished jobs stay in memory for 6h

const sleep = (ms) => new Promise(res => setTimeout(res, ms));

/** Plain-text version of an HTML email: keeps lines, list items, table rows and link targets */
function htmlToText(html) {
  return String(html || '')
    .replace(/<a\b[^>]*href="(https?:[^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (m, href, text) => {
      const label = text.replace(/<[^>]*>/g, '').trim();
      return label && label !== href ? `${label} (${href})` : href;
    })
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|blockquote|tr|table)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '• ').replace(/<\/li>/gi, '\n')
    .replace(/<\/(td|th)>/gi, '\t')
    .replace(/<[^>]*>?/gm, '')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n')
    .trim();
}

class CampaignQueueService extends EventEmitter {
  constructor() {
    super();
    this.jobs = new Map();       // jobId -> Job details & state
    this.sseClients = new Map(); // jobId -> Set of Express response objects
  }

  /**
   * Replace template variables like {{name}} or {{company}}
   */
  replacePlaceholders(template, data, escapeHtml = false) {
    if (!template) return '';
    return template.replace(/\{\{\s*([a-zA-Z0-9_ -]+?)\s*\}\}/gi, (match, key) => {
      const matchingKey = Object.keys(data).find(
        k => k.trim().toLowerCase() === key.trim().toLowerCase()
      );
      if (matchingKey && data[matchingKey] !== undefined && data[matchingKey] !== null) {
        const value = String(data[matchingKey]);
        // CSV values are plain text: escape them when inserted into the HTML body
        return escapeHtml
          ? value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
          : value;
      }
      return match;
    });
  }

  persist(jobId, update) {
    if (!getIsConnected()) return;
    Campaign.updateOne({ jobId }, update)
      .catch(e => console.warn('[QueueService] DB update warn:', e.message));
  }

  /**
   * Create and start a new bulk sending campaign
   */
  createCampaign({ senderEmail, recipients, subjectTemplate, bodyTemplate, attachments = [], profileId, trackOpens = true, trackClicks = true }) {
    const jobId = uuidv4();

    const seen = new Set();
    const normalizedRecipients = recipients.map((r) => {
      if (typeof r === 'string') {
        const email = r.trim();
        return { email, name: email.split('@')[0] };
      }
      const email = String(r.email || r.Email || r.EMAIL || '').trim();
      return {
        ...r,
        email,
        name: r.name || r.Name || r.NAME || (email ? email.split('@')[0] : '')
      };
    })
      // valid, single-line address, de-duplicated
      .filter(r => /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(r.email))
      .filter(r => {
        const key = r.email.toLowerCase();
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .map((r, index) => ({ ...r, index }));

    console.log(`[QueueService] Creating campaign: ${normalizedRecipients.length} recipients, sender: ${senderEmail}`);

    const job = {
      id: jobId,
      senderEmail,
      total: normalizedRecipients.length,
      sent: 0,
      failed: 0,
      status: 'pending',
      isLoopRunning: false,
      error: null,
      recipients: normalizedRecipients,
      subjectTemplate,
      bodyTemplate,
      attachments: Array.isArray(attachments) ? attachments : [],
      preparedAttachments: null,
      profileId: profileId || null,
      trackOpens: trackOpens !== false,
      trackClicks: trackClicks !== false,
      delayMs: DELAY_MS,
      currentIndex: 0,
      logs: [],
      createdAt: new Date().toISOString()
    };

    this.jobs.set(jobId, job);
    this.sseClients.set(jobId, new Set());

    if (getIsConnected()) {
      Campaign.create({
        jobId,
        senderEmail,
        profileId: job.profileId,
        subjectTemplate,
        bodyTemplate,
        attachments: job.attachments.map(a => ({
          url: a.secureUrl || a.url,
          filename: a.filename,
          resourceType: a.resourceType,
          size: a.bytes
        })),
        totalRecipients: job.total,
        trackOpens: job.trackOpens,
        trackClicks: job.trackClicks,
        status: 'pending'
      }).catch(err => console.warn('[QueueService] DB save campaign init:', err.message));
    }

    // Start after the client has a moment to connect
    setTimeout(() => this.processJob(jobId), 500);
    return job;
  }

  /**
   * Main queue loop. Guarded by `isLoopRunning` so pause→resume can never start a
   * second loop that would send duplicate emails.
   */
  async processJob(jobId) {
    const job = this.jobs.get(jobId);
    if (!job || job.isLoopRunning) return;
    if (job.status === 'stopped' || job.status === 'completed') return;

    job.isLoopRunning = true;
    job.status = 'running';
    this.emitEvent(jobId, 'status', { status: 'running', message: 'Campaign started' });
    this.persist(jobId, { $set: { status: 'running' } });

    try {
      // Download attachments ONCE for the whole campaign
      if (job.preparedAttachments === null) {
        try {
          job.preparedAttachments = await prepareAttachments(job.attachments);
        } catch (attErr) {
          job.error = attErr.message;
          job.status = 'stopped';
          console.error('[QueueService] Attachment error, campaign stopped:', attErr.message);
          return;
        }
      }

      while (job.currentIndex < job.recipients.length) {
        if (job.status !== 'running') break; // paused or stopped

        const recipient = job.recipients[job.currentIndex];
        const logEntry = {
          index: job.currentIndex + 1,
          email: recipient.email,
          name: recipient.name,
          timestamp: new Date().toISOString(),
          status: 'pending',
          error: null
        };

        let trackId = null;
        try {
          const personalizedSubject = this.replacePlaceholders(job.subjectTemplate, recipient);
          const personalizedBody = this.replacePlaceholders(job.bodyTemplate, recipient, true);

          // Gmail's default look (Arial 14px) so tables, lists and text match a normal Gmail email
          const styledBody = /^\s*<div style="font-family/i.test(personalizedBody)
            ? personalizedBody
            : `<div style="font-family: Arial, Helvetica, sans-serif; font-size: 14px; line-height: 1.5; color: #222222">${personalizedBody}</div>`;

          // Open / click tracking: invisible pixel + tracked links (needs MongoDB)
          let htmlBody = styledBody;
          if ((job.trackOpens || job.trackClicks) && getIsConnected()) {
            try {
              trackId = newTrackId();
              await Tracking.create({
                trackId,
                jobId,
                profileId: job.profileId,
                senderEmail: job.senderEmail,
                recipient: recipient.email,
                recipientName: recipient.name || '',
                subject: personalizedSubject,
                status: 'sending'
              });
              htmlBody = injectTracking(styledBody, trackId, { opens: job.trackOpens, clicks: job.trackClicks });
              logEntry.trackId = trackId;
            } catch (trackErr) {
              console.warn('[QueueService] Tracking disabled for this email:', trackErr.message);
              trackId = null;
              htmlBody = styledBody;
            }
          }

          const result = await sendGmailMessage({
            fromEmail: job.senderEmail,
            toEmail: recipient.email,
            subject: personalizedSubject,
            htmlBody,
            textBody: htmlToText(personalizedBody),
            attachments: job.preparedAttachments,
            profileId: job.profileId
          });

          if (trackId) {
            Tracking.updateOne({ trackId }, {
              $set: {
                status: 'sent',
                sentAt: new Date(),
                gmailMessageId: (result && result.id) || null,
                gmailThreadId: (result && result.threadId) || null,
                smtpMessageId: (result && result.messageId) || null
              }
            }).catch(e => console.warn('[QueueService] tracking update warn:', e.message));
          }

          job.sent++;
          logEntry.status = 'success';
          incrementSentCount(job.senderEmail, job.profileId)
            .catch(e => console.warn('[QueueService] incrementSentCount warn:', e.message));
        } catch (err) {
          job.failed++;
          logEntry.status = 'failed';
          const apiMsg = err.response && err.response.data && err.response.data.error;
          logEntry.error = (apiMsg && (apiMsg.message || apiMsg)) || err.message || 'Failed to send';
          if (typeof logEntry.error !== 'string') logEntry.error = JSON.stringify(logEntry.error);
          console.error(`[QueueService] ✗ Failed to send to ${recipient.email}:`, logEntry.error);
          if (trackId) Tracking.deleteOne({ trackId }).catch(() => {});

          const problem = accountProblem(err, logEntry.error);
          if (problem) {
            logEntry.error = problem;
            job.error = problem;
            job.status = 'stopped';
            console.error(`[QueueService] Campaign ${jobId} stopped: ${problem}`);
          }
        }

        job.logs.push(logEntry);
        job.currentIndex++;

        this.persist(jobId, {
          $set: { sentCount: job.sent, failedCount: job.failed },
          $push: { logs: logEntry }
        });

        this.emitEvent(jobId, logEntry.status === 'success' ? 'email_sent' : 'email_failed', {
          jobId,
          sent: job.sent,
          failed: job.failed,
          total: job.total,
          current: job.currentIndex,
          log: logEntry
        });

        if (job.currentIndex < job.recipients.length && job.status === 'running') {
          this.emitEvent(jobId, 'delay', {
            delayMs: job.delayMs,
            nextIndex: job.currentIndex + 1,
            total: job.total,
            sent: job.sent,
            failed: job.failed
          });
          await sleep(job.delayMs);
        }
      }

      if (job.status === 'running' && job.currentIndex >= job.recipients.length) {
        job.status = 'completed';
      }
    } catch (globalErr) {
      console.error('[QueueService] Critical process error:', globalErr);
      job.error = globalErr.message;
      job.status = 'stopped';
    } finally {
      job.isLoopRunning = false;
      this.finalize(jobId);
    }
  }

  /** Emits the right terminal/paused event and persists the final state */
  finalize(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) return;

    if (job.status === 'paused') {
      this.emitEvent(jobId, 'status', { status: 'paused', message: 'Campaign paused' });
      this.persist(jobId, { $set: { status: 'paused', sentCount: job.sent, failedCount: job.failed } });
      return;
    }

    // A loop that ended because the campaign was resumed while it was finishing a sleep
    // is handled by resumeCampaign — only finalize genuinely finished jobs.
    if (job.status !== 'completed' && job.status !== 'stopped') return;

    this.emitEvent(jobId, 'completed', {
      jobId,
      status: job.status,
      total: job.total,
      sent: job.sent,
      failed: job.failed,
      error: job.error,
      logs: job.logs
    });

    this.persist(jobId, {
      $set: {
        status: job.status,
        sentCount: job.sent,
        failedCount: job.failed,
        logs: job.logs,
        error: job.error,
        completedAt: new Date()
      }
    });

    // Free memory later — the record stays in MongoDB
    setTimeout(() => {
      this.jobs.delete(jobId);
      this.sseClients.delete(jobId);
    }, JOB_RETENTION_MS).unref();
  }

  pauseCampaign(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) throw new Error('Campaign job not found');
    if (job.status === 'running' || job.status === 'pending') {
      job.status = 'paused';
      this.emitEvent(jobId, 'status', { status: 'paused', message: 'Campaign paused' });
      this.persist(jobId, { $set: { status: 'paused' } });
    }
    return job;
  }

  resumeCampaign(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) throw new Error('Campaign job not found');
    if (job.status === 'paused') {
      job.status = 'running';
      this.emitEvent(jobId, 'status', { status: 'running', message: 'Campaign resumed' });
      this.persist(jobId, { $set: { status: 'running' } });
      // If the old loop is still alive (sleeping), it simply continues; otherwise start a new one
      if (!job.isLoopRunning) this.processJob(jobId);
    }
    return job;
  }

  stopCampaign(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) throw new Error('Campaign job not found');
    if (job.status === 'completed' || job.status === 'stopped') return job;
    job.status = 'stopped';
    this.emitEvent(jobId, 'status', { status: 'stopped', message: 'Campaign stopped' });
    // If no loop is running (e.g. paused), finalize right away; otherwise the loop finalizes
    if (!job.isLoopRunning) this.finalize(jobId);
    return job;
  }

  getCampaign(jobId) {
    return this.jobs.get(jobId);
  }

  addSseClient(jobId, res) {
    if (!this.sseClients.has(jobId)) {
      this.sseClients.set(jobId, new Set());
    }
    this.sseClients.get(jobId).add(res);

    res.on('close', () => {
      const clients = this.sseClients.get(jobId);
      if (clients) clients.delete(res);
    });
  }

  emitEvent(jobId, eventType, data) {
    const clients = this.sseClients.get(jobId);
    if (!clients || clients.size === 0) return;

    const payload = `event: ${eventType}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of clients) {
      try {
        client.write(payload);
        if (typeof client.flush === 'function') client.flush();
      } catch (err) {
        console.error('[QueueService] Error writing SSE event:', err);
      }
    }
  }
}

module.exports = new CampaignQueueService();
