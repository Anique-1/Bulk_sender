const mongoose = require('mongoose');

/**
 * One document per tracked email (one recipient of one campaign).
 * Opens are recorded via an invisible 1x1 image, clicks via redirect links.
 */
const EventSchema = new mongoose.Schema({
  at: { type: Date, default: Date.now },
  via: { type: String, default: 'other' }, // 'gmail' | 'apple' | 'outlook' | 'other'
  url: { type: String }                    // clicks only
}, { _id: false });

const TrackingSchema = new mongoose.Schema({
  trackId: { type: String, required: true, unique: true },
  jobId: { type: String, index: true },
  profileId: { type: String, index: true },
  senderEmail: { type: String, lowercase: true, index: true },
  recipient: { type: String, lowercase: true },
  recipientName: { type: String, default: '' },
  subject: { type: String, default: '' },

  // Gmail ids (OAuth senders) — gmailThreadId matches Gmail web's data-legacy-thread-id
  gmailMessageId: { type: String, default: null },
  gmailThreadId: { type: String, default: null, index: true },
  smtpMessageId: { type: String, default: null },

  // 'draft' = created when a Gmail compose window opens, becomes 'sent' when the user clicks Send
  status: { type: String, enum: ['draft', 'sending', 'sent'], default: 'sending' },
  source: { type: String, enum: ['campaign', 'gmail'], default: 'campaign' },
  recipients: { type: [String], default: [] },         // all To/Cc/Bcc for emails written in Gmail
  expiresAt: { type: Date, default: null },            // drafts that are never sent are removed
  sentAt: { type: Date, default: Date.now },

  openCount: { type: Number, default: 0 },
  firstOpenAt: { type: Date, default: null },
  lastOpenAt: { type: Date, default: null },
  opens: { type: [EventSchema], default: [] },     // last 50

  clickCount: { type: Number, default: 0 },
  lastClickAt: { type: Date, default: null },
  clicks: { type: [EventSchema], default: [] },    // last 50

  // While the sender views their own sent email in Gmail, opens are ignored
  selfUntil: { type: Date, default: null }
}, { timestamps: true });

// MongoDB removes a document once expiresAt has passed (only set on unsent drafts)
TrackingSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
// Fast "all tracked emails of this sender" lookups for the Gmail check marks
TrackingSchema.index({ senderEmail: 1, status: 1, sentAt: -1 });

module.exports = mongoose.models.Tracking || mongoose.model('Tracking', TrackingSchema);
