const express = require('express');
const router = express.Router();
const { getOAuth2Client, SCOPES } = require('../config/googleAuth');
const { saveAccount, saveManualAccount, listAccountsAsync, deleteAccount, canSend } = require('../services/tokenService');
const { connectSmtp } = require('../services/mailerService');

const escapeHtml = (v) => String(v == null ? '' : v)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/**
 * POST /api/auth/manual
 * Verifies & saves a manual business Gmail account using an App Password
 */
router.post('/manual', async (req, res) => {
  const { email, name, appPassword, host, port } = req.body;
  const profileId = req.headers['x-profile-id'] || null;

  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email).trim())) {
    return res.status(400).json({ success: false, error: 'Please enter a valid email address.' });
  }
  if (!appPassword || String(appPassword).trim().length < 4) {
    return res.status(400).json({ success: false, error: 'Please enter the mailbox password (or a Gmail App Password).' });
  }

  try {
    // Finds the right server/port (auto-detected when host is empty) and checks the login
    const smtp = await connectSmtp({
      email: String(email).trim(),
      pass: appPassword,
      host: host ? String(host).trim() : '',
      port: port ? parseInt(port, 10) : null
    });

    const account = await saveManualAccount({
      email,
      name,
      appPassword: smtp.pass,
      host: smtp.host,
      port: smtp.port,
      secure: smtp.secure,
      profileId
    });

    res.json({
      success: true,
      message: `${account.email} connected via ${smtp.host}:${smtp.port}${smtp.provider ? ` (${smtp.provider})` : ''}.`,
      smtp: { host: smtp.host, port: smtp.port, provider: smtp.provider || null },
      account: {
        id: account.id,
        type: account.type,
        email: account.email,
        name: account.name,
        connectedAt: account.connectedAt
      }
    });
  } catch (err) {
    console.error('Error verifying SMTP account:', err.message);
    res.status(400).json({
      success: false,
      error: err.userFacing ? err.message : `Could not connect: ${err.message}`
    });
  }
});

/**
 * GET /api/auth/google
 * Direct redirect endpoint to Google OAuth consent screen
 */
router.get('/google', (req, res) => {
  const profileId = req.query.profileId || req.headers['x-profile-id'] || null;
  try {
    const oauth2Client = getOAuth2Client();
    const authUrl = oauth2Client.generateAuthUrl({
      access_type: 'offline',
      prompt: 'consent',
      scope: SCOPES,
      state: profileId ? Buffer.from(JSON.stringify({ profileId })).toString('base64') : undefined
    });
    res.redirect(authUrl);
  } catch (err) {
    console.error('Error initiating Google OAuth redirect:', err);
    res.status(500).send(`Error starting Google OAuth: ${err.message}`);
  }
});

/**
 * GET /api/auth/google/url
 * Returns the Google OAuth authorization URL
 * Embeds the profileId in the OAuth state param so the callback can scope the account.
 */
router.get('/google/url', (req, res) => {
  const profileId = req.query.profileId || req.headers['x-profile-id'] || null;
  try {
    const oauth2Client = getOAuth2Client();
    const authUrl = oauth2Client.generateAuthUrl({
      access_type: 'offline', // Required to get refresh_token
      prompt: 'consent',     // Forces consent screen to ensure refresh token is issued
      scope: SCOPES,
      state: profileId ? Buffer.from(JSON.stringify({ profileId })).toString('base64') : undefined
    });

    res.json({ success: true, authUrl });
  } catch (err) {
    console.error('Error generating auth URL:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/auth/google/callback
 * Handles OAuth2 callback from Google, retrieves tokens & profile
 */
router.get('/google/callback', async (req, res) => {
  const { code, error, state: stateParam } = req.query;

  // Decode profileId from state param (set during /google/url)
  let profileId = null;
  if (stateParam) {
    try {
      const decoded = JSON.parse(Buffer.from(stateParam, 'base64').toString());
      profileId = decoded.profileId || null;
    } catch (e) {
      console.warn('[OAuth Callback] Could not decode state param:', e.message);
    }
  }

  if (error) {
    return res.status(400).send(`
      <!DOCTYPE html>
      <html>
      <head>
        <title>Authentication Failed</title>
        <style>
          body { font-family: 'DM Sans', -apple-system, 'Segoe UI', sans-serif; background: #FFF8EF; color: #26213F; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; }
          .card { background: #fff; padding: 2.5rem; border-radius: 18px; border: 2px solid #26213F; box-shadow: 5px 5px 0 #26213F; text-align: center; max-width: 400px; }
          h2 { color: #E5484D; margin-bottom: 0.5rem; }
          p { color: #5E5A78; font-size: 0.95rem; }
        </style>
      </head>
      <body>
        <div class="card">
          <h2>Authentication Cancelled</h2>
          <p>You did not approve the required permissions. You can close this window and try again.</p>
        </div>
      </body>
      </html>
    `);
  }

  if (!code) {
    return res.status(400).send('<h3>Missing authorization code</h3><p>Please start the connection again from the extension.</p>');
  }

  try {
    const oauth2Client = getOAuth2Client();
    const { tokens } = await oauth2Client.getToken(code);
    oauth2Client.setCredentials(tokens);

    // Fetch user profile info directly
    const userRes = await oauth2Client.request({
      url: 'https://www.googleapis.com/oauth2/v2/userinfo'
    });
    const profile = userRes.data;

    // Google's consent screen lets people untick "Send email on your behalf".
    // Without it every send fails with "insufficient authentication scopes", so don't save the account.
    if (!canSend({ type: 'oauth', tokens })) {
      console.warn(`[OAuth] ${profile.email} connected WITHOUT gmail.send (granted: ${tokens.scope})`);
      const retryUrl = `/api/auth/google${profileId ? `?profileId=${encodeURIComponent(profileId)}` : ''}`;
      return res.status(400).send(`
      <!DOCTYPE html>
      <html>
      <head>
        <title>Permission needed to send</title>
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <style>
          body { font-family: 'DM Sans', -apple-system, 'Segoe UI', sans-serif; background: #FFF8EF; color: #26213F; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 16px; box-sizing: border-box; }
          .card { background: #fff; padding: 2.25rem 2rem; border-radius: 18px; border: 2px solid #26213F; box-shadow: 5px 5px 0 #26213F; max-width: 460px; }
          h2 { color: #E5484D; margin: 0 0 0.6rem; }
          p, li { color: #5E5A78; font-size: 0.95rem; line-height: 1.55; }
          b { color: #26213F; }
          a.btn { display: inline-block; margin-top: 0.75rem; background: #FFD84D; color: #26213F; font-weight: 700; text-decoration: none; padding: 10px 18px; border-radius: 12px; border: 2px solid #26213F; box-shadow: 3px 3px 0 #26213F; }
        </style>
      </head>
      <body>
        <div class="card">
          <h2>Sending wasn't allowed</h2>
          <p><b>${escapeHtml(profile.email)}</b> was not connected, because Google didn't give SendEO permission to send email.</p>
          <ol>
            <li>Click <b>Try again</b> below and pick the same Google account.</li>
            <li>On the Google screen, <b>tick the box "Send email on your behalf"</b> (or click "Select all").</li>
            <li>Click <b>Continue</b>.</li>
          </ol>
          <p>SendEO can't read your inbox. It only sends the emails you write.</p>
          <a class="btn" href="${escapeHtml(retryUrl)}">Try again</a>
        </div>
      </body>
      </html>
    `);
    }

    // Save account & tokens scoped to the profileId
    await saveAccount(profile, tokens, profileId);
    console.log(`[OAuth] Account saved: ${profile.email} (profileId: ${profileId || 'global'})`);

    res.send(`
      <!DOCTYPE html>
      <html>
      <head>
        <title>Gmail Connected Successfully</title>
        <style>
          body { font-family: 'DM Sans', -apple-system, 'Segoe UI', sans-serif; background: #FFF8EF; color: #26213F; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; }
          .card { background: #fff; border: 2px solid #26213F; box-shadow: 6px 6px 0 #26213F; padding: 2.75rem 2.5rem; border-radius: 20px; text-align: center; max-width: 420px; }
          .avatar { width: 72px; height: 72px; border-radius: 18px; border: 2px solid #26213F; box-shadow: 3px 3px 0 #26213F; margin-bottom: 1.25rem; object-fit: cover; }
          h2 { margin: 0 0 0.4rem 0; font-size: 1.6rem; color: #26213F; }
          .email { font-size: 1.05rem; font-weight: 600; color: #5E5A78; margin-bottom: 1.25rem; }
          .badge { display: inline-flex; align-items: center; gap: 6px; background: #D6F5E5; color: #1E9E63; padding: 6px 14px; border-radius: 9999px; font-size: 0.85rem; font-weight: 700; margin-bottom: 1.25rem; }
          p { color: #5E5A78; font-size: 0.92rem; line-height: 1.5; margin: 0; }
        </style>
      </head>
      <body>
        <div class="card">
          ${profile.picture ? `<img src="${escapeHtml(profile.picture)}" class="avatar" alt="Avatar" />` : ''}
          <h2>Account Connected!</h2>
          <div class="email">${escapeHtml(profile.email)}</div>
          <div class="badge">✓ Ready for Bulk Sending</div>
          <p>Your Gmail account is now securely linked. You can close this tab and return to the Chrome Extension.</p>
        </div>
        <script>
          setTimeout(() => {
            if (window.opener) {
              window.close();
            }
          }, 3500);
        </script>
      </body>
      </html>
    `);
  } catch (err) {
    console.error('Error exchanging OAuth token:', err);
    res.status(500).send(`<h3>Authentication Error</h3><p>${escapeHtml(err.message)}</p>`);
  }
});

/**
 * GET /api/auth/accounts
 * Returns ONLY the accounts belonging to this Chrome profile (x-profile-id header)
 */
router.get('/accounts', async (req, res) => {
  const profileId = req.headers['x-profile-id'] || null;
  try {
    const accounts = await listAccountsAsync(profileId);
    res.json({ success: true, accounts });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * DELETE /api/auth/accounts/:email
 * Disconnect an account (scoped to this Chrome profile)
 */
router.delete('/accounts/:email', async (req, res) => {
  const profileId = req.headers['x-profile-id'] || null;
  try {
    const removed = await deleteAccount(req.params.email, profileId);
    res.json({ success: true, removed });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
