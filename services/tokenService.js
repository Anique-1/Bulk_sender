const fs = require('fs');
const path = require('path');
const { getOAuth2Client } = require('../config/googleAuth');
const { getIsConnected } = require('../config/db');
const Account = require('../models/Account');

const DATA_DIR = process.env.VERCEL
  ? path.join('/tmp', 'data')
  : path.join(__dirname, '../data');
const ACCOUNTS_FILE = path.join(DATA_DIR, 'accounts.json');

// Ensure data directory exists
try {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
} catch (e) {
  console.warn('Directory check:', e.message);
}

const cleanEmailOf = (email) => (email || '').toLowerCase().trim();

/** MongoDB filter: accounts connected in this browser profile (one Gmail can be connected in several) */
const profileFilter = (profileId) => (profileId
  ? { $or: [{ profileId }, { profileIds: profileId }] }
  : { profileId: null });

/**
 * Returns the path to the accounts file for the given profileId.
 * Each Chrome profile gets its own isolated file: accounts_<profileId>.json
 * Falls back to the shared accounts.json if no profileId is given.
 */
function accountsFilePath(profileId) {
  if (profileId && typeof profileId === 'string' && profileId.length > 4) {
    // Sanitize profileId to prevent path traversal
    const safe = profileId.replace(/[^a-zA-Z0-9_-]/g, '');
    return path.join(DATA_DIR, `accounts_${safe}.json`);
  }
  return ACCOUNTS_FILE;
}

function loadAccounts(profileId) {
  const file = accountsFilePath(profileId);
  if (!fs.existsSync(file)) {
    return [];
  }
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    console.error('Error loading accounts:', err);
    return [];
  }
}

function saveAccounts(accounts, profileId) {
  const file = accountsFilePath(profileId);
  try {
    fs.writeFileSync(file, JSON.stringify(accounts, null, 2), 'utf8');
  } catch (err) {
    console.error('Error saving accounts:', err);
  }
}

/** Insert or replace one account in the profile's JSON cache */
function upsertLocalAccount(accountData, profileId) {
  const accounts = loadAccounts(profileId);
  const idx = accounts.findIndex(a => cleanEmailOf(a.email) === accountData.email);
  if (idx >= 0) accounts[idx] = accountData;
  else accounts.push(accountData);
  saveAccounts(accounts, profileId);
}

/** Converts a MongoDB Account doc into the plain shape used by the JSON cache */
function fromDbDoc(doc) {
  const plain = typeof doc.toObject === 'function' ? doc.toObject() : doc;
  return {
    id: plain.id,
    type: plain.type || (plain.smtp && plain.smtp.pass ? 'smtp' : 'oauth'),
    email: plain.email,
    name: plain.name,
    picture: plain.picture || '',
    profileId: plain.profileId || null,
    tokens: plain.tokens,
    smtp: plain.smtp && plain.smtp.pass ? plain.smtp : undefined,
    usage: plain.usage,
    connectedAt: plain.connectedAt
  };
}

async function syncAccountToDb(accountData, extraSet = {}) {
  if (!getIsConnected()) return;
  try {
    // Keep every browser profile this account is already connected in (older records only had profileId)
    const prev = await Account.findOne({ email: accountData.email }).select('profileId profileIds isConnected').lean();
    const profiles = new Set(prev && prev.isConnected ? [...(prev.profileIds || []), prev.profileId].filter(Boolean) : []);
    if (accountData.profileId) profiles.add(accountData.profileId);
    extraSet = { ...extraSet, profileIds: [...profiles] };

    await Account.findOneAndUpdate(
      { email: accountData.email },
      {
        $set: {
          id: accountData.id,
          type: accountData.type,
          name: accountData.name,
          picture: accountData.picture,
          profileId: accountData.profileId,
          isConnected: true,
          connectedAt: accountData.connectedAt,
          ...extraSet
        },
        $setOnInsert: { usage: { totalSentAllTime: 0, dailySentCount: 0 } }
      },
      { upsert: true, returnDocument: 'after' }
    );
    console.log(`[MongoDB] 🟢 Account synced: ${accountData.email} (profile: ${accountData.profileId || 'global'})`);
  } catch (dbErr) {
    console.warn('[MongoDB] Sync account error:', dbErr.message);
  }
}

/**
 * Save or update OAuth Google account tokens (MongoDB + JSON cache)
 */
async function saveAccount(profile, tokens, profileId) {
  const cleanEmail = cleanEmailOf(profile.email);
  const existing = await getAccountAsync(cleanEmail, profileId);

  const accountData = {
    id: profile.id || (existing && existing.id) || Date.now().toString(),
    type: 'oauth',
    email: cleanEmail,
    name: profile.name || (existing && existing.name) || cleanEmail.split('@')[0],
    picture: profile.picture || (existing && existing.picture) || '',
    profileId: profileId || null,
    tokens: {
      access_token: tokens.access_token,
      // Google only returns refresh_token on first consent — keep the old one otherwise
      refresh_token: tokens.refresh_token || (existing && existing.tokens ? existing.tokens.refresh_token : null),
      expiry_date: tokens.expiry_date,
      token_type: tokens.token_type,
      scope: tokens.scope
    },
    usage: (existing && existing.usage) || { totalSentAllTime: 0 },
    connectedAt: (existing && existing.connectedAt) || new Date().toISOString()
  };

  upsertLocalAccount(accountData, profileId);
  await syncAccountToDb(accountData, { tokens: accountData.tokens, smtp: {} });
  return accountData;
}

/**
 * Save manual business Gmail / Custom SMTP (using Password / App Password)
 */
async function saveManualAccount({ email, name, appPassword, host, port, secure, profileId }) {
  const cleanEmail = cleanEmailOf(email);
  // Already normalised by connectSmtp (Gmail App Password spaces removed, other passwords kept as typed)
  const cleanPass = appPassword || '';
  const existing = await getAccountAsync(cleanEmail, profileId);
  const smtpPort = port ? parseInt(port, 10) : 465;

  const accountData = {
    id: 'manual_' + Date.now().toString(),
    type: 'smtp',
    email: cleanEmail,
    name: name ? name.trim() : cleanEmail.split('@')[0],
    picture: '',
    profileId: profileId || null,
    smtp: {
      host: host ? host.trim() : 'smtp.gmail.com',
      port: smtpPort,
      secure: secure !== undefined ? Boolean(secure) : smtpPort === 465,
      user: cleanEmail,
      pass: cleanPass
    },
    usage: (existing && existing.usage) || { totalSentAllTime: 0 },
    connectedAt: new Date().toISOString()
  };

  upsertLocalAccount(accountData, profileId);
  await syncAccountToDb(accountData, { smtp: accountData.smtp, tokens: {} });
  return accountData;
}

const SEND_SCOPE = 'https://www.googleapis.com/auth/gmail.send';

/**
 * True when this account is allowed to send. Google's consent screen lets people untick
 * "Send email on your behalf" — the account then connects but every send fails with
 * "Request had insufficient authentication scopes".
 */
function canSend(a) {
  if (!a) return false;
  const type = a.type || (a.smtp ? 'smtp' : 'oauth');
  if (type === 'smtp') return true;
  const scope = a.tokens && a.tokens.scope;
  if (!scope) return true; // very old records didn't store the scope — let the send decide
  return String(scope).split(/\s+/).includes(SEND_SCOPE);
}

function toPublicAccount(a) {
  return {
    needsReconnect: !canSend(a),
    id: a.id,
    type: a.type || (a.smtp ? 'smtp' : 'oauth'),
    email: a.email,
    name: a.name,
    picture: a.picture,
    totalSent: (a.usage && a.usage.totalSentAllTime) || 0,
    connectedAt: a.connectedAt
  };
}

/**
 * List all connected accounts for a profileId (JSON cache, sync)
 */
function listAccounts(profileId) {
  return loadAccounts(profileId).map(toPublicAccount);
}

/**
 * List accounts for a profile, merging the JSON cache with MongoDB.
 * The JSON cache can be wiped on server restarts (Render / Vercel), MongoDB is the source of truth.
 */
async function listAccountsAsync(profileId) {
  const local = loadAccounts(profileId);
  if (getIsConnected() && profileId) {
    try {
      const dbAccounts = await Account.find({ ...profileFilter(profileId), isConnected: true }).lean();
      let changed = false;
      for (const doc of dbAccounts) {
        if (!local.some(a => cleanEmailOf(a.email) === doc.email)) {
          local.push(fromDbDoc(doc));
          changed = true;
        }
      }
      if (changed) saveAccounts(local, profileId);
    } catch (e) {
      console.warn('[TokenService] DB list error:', e.message);
    }
  }
  return local.map(toPublicAccount);
}

/**
 * Get account by email from the JSON cache, scoped to profileId (sync)
 */
function getAccount(email, profileId) {
  const cleanEmail = cleanEmailOf(email);
  return loadAccounts(profileId).find(a => cleanEmailOf(a.email) === cleanEmail);
}

/**
 * Get account by email, scoped to profileId — falls back to MongoDB and re-caches locally
 */
async function getAccountAsync(email, profileId) {
  const local = getAccount(email, profileId);
  if (local) return local;

  if (getIsConnected()) {
    try {
      const doc = await Account.findOne({ email: cleanEmailOf(email), ...profileFilter(profileId), isConnected: true }).lean();
      if (doc) {
        const account = fromDbDoc(doc);
        upsertLocalAccount(account, profileId);
        return account;
      }
    } catch (e) {
      console.warn('[TokenService] DB account lookup error:', e.message);
    }
  }
  return null;
}

/**
 * Delete account by email, scoped to profileId
 */
async function deleteAccount(email, profileId) {
  const cleanEmail = cleanEmailOf(email);
  let accounts = loadAccounts(profileId);
  const before = accounts.length;
  accounts = accounts.filter(a => cleanEmailOf(a.email) !== cleanEmail);
  saveAccounts(accounts, profileId);

  let dbRemoved = false;
  if (getIsConnected()) {
    try {
      // Remove only THIS browser profile; keep the account connected wherever else it is used
      const doc = await Account.findOne({ email: cleanEmail, ...profileFilter(profileId) });
      if (doc) {
        const remaining = (doc.profileIds || []).filter(p => p !== profileId);
        if (doc.profileId && doc.profileId !== profileId && !remaining.includes(doc.profileId)) remaining.push(doc.profileId);
        doc.profileIds = remaining;
        if (remaining.length === 0) {
          doc.isConnected = false;
          doc.profileId = null;
          doc.tokens = {};
          doc.smtp = {};
        } else if (doc.profileId === profileId) {
          doc.profileId = remaining[0];
        }
        await doc.save();
        dbRemoved = true;
      }
      console.log(`[MongoDB] 🗑️ Disconnected account in DB: ${cleanEmail} (profile: ${profileId || 'global'})`);
    } catch (e) {
      console.warn('[MongoDB] Delete error:', e.message);
    }
  }

  return accounts.length < before || dbRemoved;
}

/**
 * Get authorized OAuth2Client for a specific sender email (OAuth only)
 */
async function getAuthenticatedClient(email, profileId) {
  const account = await getAccountAsync(email, profileId);

  if (!account) {
    throw new Error(`Account ${email} is not connected.`);
  }

  if (account.type === 'smtp' || !account.tokens || !account.tokens.access_token) {
    throw new Error(`Account ${email} has no Google OAuth tokens. Please reconnect it.`);
  }

  const oauth2Client = getOAuth2Client();
  oauth2Client.setCredentials(account.tokens);

  oauth2Client.on('tokens', async (newTokens) => {
    const merged = {
      ...account.tokens,
      access_token: newTokens.access_token,
      expiry_date: newTokens.expiry_date
    };
    if (newTokens.refresh_token) merged.refresh_token = newTokens.refresh_token;
    account.tokens = merged;
    // Keep the refreshed token in the SAME profile (previously it was saved to the global file)
    await saveAccount({ email: account.email, name: account.name, picture: account.picture, id: account.id }, merged, profileId);
    console.log(`[TokenService] Access token refreshed for ${account.email}`);
  });

  return oauth2Client;
}

/**
 * Usage stats — SendEO is now completely free & unlimited, this is informational only.
 */
async function getUsageStats(email, profileId) {
  const cleanEmail = cleanEmailOf(email);
  let totalSent = 0;

  if (getIsConnected()) {
    try {
      const dbAcc = await Account.findOne({ email: cleanEmail }).lean();
      if (dbAcc && dbAcc.usage) totalSent = dbAcc.usage.totalSentAllTime || 0;
    } catch (e) {
      console.warn('[getUsageStats] DB query error:', e.message);
    }
  } else {
    const localAcc = getAccount(cleanEmail, profileId);
    if (localAcc && localAcc.usage) totalSent = localAcc.usage.totalSentAllTime || 0;
  }

  return { email: cleanEmail, totalSent, unlimited: true };
}

/**
 * Increment sent counter (stats only) in both MongoDB and the local JSON cache
 */
async function incrementSentCount(email, profileId) {
  const cleanEmail = cleanEmailOf(email);
  const todayStr = new Date().toISOString().split('T')[0];

  const accounts = loadAccounts(profileId);
  const acc = accounts.find(a => cleanEmailOf(a.email) === cleanEmail);
  if (acc) {
    acc.usage = acc.usage || {};
    acc.usage.totalSentAllTime = (acc.usage.totalSentAllTime || 0) + 1;
    acc.usage.lastSentDate = todayStr;
    saveAccounts(accounts, profileId);
  }

  if (getIsConnected()) {
    try {
      // Atomic increment — no read-modify-write race
      await Account.updateOne(
        { email: cleanEmail },
        { $inc: { 'usage.totalSentAllTime': 1 }, $set: { 'usage.lastSentDate': todayStr } }
      );
    } catch (err) {
      console.warn('[TokenService] DB increment usage error:', err.message);
    }
  }
}

module.exports = {
  saveAccount,
  saveManualAccount,
  listAccounts,
  listAccountsAsync,
  getAccount,
  getAccountAsync,
  deleteAccount,
  getAuthenticatedClient,
  getUsageStats,
  incrementSentCount,
  canSend,
  SEND_SCOPE
};
