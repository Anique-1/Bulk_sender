require('dotenv').config();
const { OAuth2Client } = require('google-auth-library');

function getOAuth2Client() {
  const clientId = (process.env.GOOGLE_CLIENT_ID || '').trim();
  const clientSecret = (process.env.GOOGLE_CLIENT_SECRET || '').trim();
  const redirectUri = (process.env.GOOGLE_REDIRECT_URI || 'http://localhost:5000/api/auth/google/callback').trim();

  if (!clientId || !clientSecret || clientId.includes('YOUR_GOOGLE_CLIENT_ID')) {
    console.warn('[GoogleAuth] Warning: GOOGLE_CLIENT_ID or GOOGLE_CLIENT_SECRET not configured in .env');
  }

  return new OAuth2Client(clientId, clientSecret, redirectUri);
}

// Scopes required for bulk sending and identifying sender account.
// Only gmail.send (a "sensitive" scope) is needed — SendEO never reads or drafts mail.
// gmail.compose was removed: it is a "restricted" scope that would require a paid
// CASA security assessment before Google will verify the app.
const SCOPES = [
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
  'openid'
];

module.exports = {
  getOAuth2Client,
  SCOPES
};
