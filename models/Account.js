const mongoose = require('mongoose');

const AccountSchema = new mongoose.Schema({
  id: { type: String, required: true },
  email: { type: String, required: true, unique: true, lowercase: true, trim: true },
  name: { type: String, default: '' },
  picture: { type: String, default: '' },
  profileId: { type: String, default: null, index: true },      // browser profile that connected it last
  profileIds: { type: [String], default: [], index: true },     // every browser profile it is connected in (web app + extension)
  isConnected: { type: Boolean, default: true },
  type: { type: String, enum: ['oauth', 'smtp'], default: 'oauth' },

  // OAuth Tokens
  tokens: {
    access_token: { type: String },
    refresh_token: { type: String },
    expiry_date: { type: Number },
    token_type: { type: String },
    scope: { type: String }
  },

  // SMTP Settings (for manual accounts)
  smtp: {
    host: { type: String },
    port: { type: Number },
    secure: { type: Boolean },
    user: { type: String },
    pass: { type: String }
  },

  // Usage stats (informational only — SendEO is free & unlimited)
  usage: {
    totalSentAllTime: { type: Number, default: 0 },
    dailySentCount: { type: Number, default: 0 },
    lastSentDate: { type: String, default: null }
  },

  connectedAt: { type: Date, default: Date.now }
}, {
  timestamps: true
});

module.exports = mongoose.models.Account || mongoose.model('Account', AccountSchema);
