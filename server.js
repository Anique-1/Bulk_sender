require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { connectDB, getIsConnected } = require('./config/db');
const { isCloudinaryConfigured } = require('./config/cloudinary');

const authRoutes = require('./routes/authRoutes');
const campaignRoutes = require('./routes/campaignRoutes');
const uploadRoutes = require('./routes/uploadRoutes');
const subscriptionRoutes = require('./routes/subscriptionRoutes');
const legalRoutes = require('./routes/legalRoutes');
const trackingRoutes = require('./routes/trackingRoutes');

const app = express();
const PORT = process.env.PORT || 5000;
const startedAt = Date.now();

// Connect to MongoDB (awaited before serving requests — see bottom of file)
const dbReady = connectDB();

/**
 * GET /ping (also /api/ping) — tiny keep-alive / uptime endpoint.
 * Registered first: no DB wait, no logging, so cron pingers get an instant answer.
 */
const pingHandler = (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.set('Access-Control-Allow-Origin', '*');
  res.json({
    status: 'alive',
    service: 'SendEO Backend',
    uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
    database: getIsConnected() ? 'connected' : 'not connected',
    time: new Date().toISOString()
  });
};
app.get(['/ping', '/api/ping'], pingHandler);
app.head(['/ping', '/api/ping'], (req, res) => res.status(200).end());

// Make sure no request is handled before the DB connection attempt has finished,
// otherwise early requests silently fall back to local JSON storage.
app.use(async (req, res, next) => {
  try { await dbReady; } catch (e) { /* connectDB never throws */ }
  next();
});

// Enable CORS for all Chrome Extension origins & localhost
app.use(cors({
  origin: '*',
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'x-signature', 'x-profile-id']
}));

app.use(express.json({
  limit: '25mb',
  verify: (req, res, buf) => {
    req.rawBody = buf;
  }
}));
app.use(express.urlencoded({ extended: true, limit: '25mb' }));

// Open-pixel & click-redirect endpoints (registered before the logger: they are hit a lot)
app.use('/', trackingRoutes.publicRouter);

// Request logger
app.use((req, res, next) => {
  console.log(`[${new Date().toLocaleTimeString()}] ${req.method} ${req.url}`);
  next();
});

// Legal Pages (for Chrome Web Store & Google OAuth Verification)
app.use('/', legalRoutes);
app.use('/api', legalRoutes);

// API Routes
app.use('/api/auth', authRoutes);
app.use('/api/campaign', campaignRoutes);
app.use('/api/upload', uploadRoutes);
app.use('/api/subscription', subscriptionRoutes);
app.use('/api/tracking', trackingRoutes.apiRouter);

// Health check endpoint
app.get('/', (req, res) => {
  res.json({
    status: 'online',
    service: 'SendEO Backend Platform',
    version: '2.0.0',
    database: {
      connected: getIsConnected(),
      type: getIsConnected() ? 'MongoDB Atlas' : 'Local JSON Fallback'
    },
    cloudinary: {
      configured: isCloudinaryConfigured()
    },
    pricing: 'Free & unlimited for everyone',
    endpoints: {
      authUrl: '/api/auth/google/url',
      accounts: '/api/auth/accounts',
      upload: '/api/upload',
      startCampaign: '/api/campaign/start',
      streamCampaign: '/api/campaign/stream/:jobId',
      campaignHistory: '/api/campaign/history'
    }
  });
});

// Global Error Handler
app.use((err, req, res, next) => {
  console.error('[Unhandled Error]', err);
  res.status(500).json({ success: false, error: err.message || 'Internal Server Error' });
});

if (!process.env.VERCEL) {
  dbReady.then(() => app.listen(PORT, () => {
    console.log(`===============================================`);
    console.log(`🚀 SendEO Backend Server running on port ${PORT}`);
    console.log(`👉 Health Check: http://localhost:${PORT}/`);
    console.log(`👉 MongoDB: ${getIsConnected() ? 'Connected' : 'JSON Fallback'}`);
    console.log(`👉 Cloudinary: ${isCloudinaryConfigured() ? 'Ready' : 'Pending Env Credentials'}`);
    console.log(`👉 Pricing: Free & unlimited`);
    console.log(`===============================================`);
    startKeepAlive();
  }));
}

/**
 * Self keep-alive: Render's free plan sleeps a service after 15 minutes without
 * traffic, which would also kill running campaigns. Every 10 minutes the server
 * pings its own public URL so it never goes idle.
 * URL: KEEP_ALIVE_URL, or RENDER_EXTERNAL_URL (set automatically by Render).
 * Disable with KEEP_ALIVE=false.
 */
function startKeepAlive() {
  const baseUrl = (process.env.KEEP_ALIVE_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/+$/, '');
  if (!baseUrl || process.env.KEEP_ALIVE === 'false') {
    console.log('👉 Keep-alive: off (no KEEP_ALIVE_URL / RENDER_EXTERNAL_URL)');
    return;
  }
  const intervalMs = Math.max(60, parseInt(process.env.KEEP_ALIVE_INTERVAL_SECONDS || '600', 10)) * 1000;
  const ping = async () => {
    try {
      const res = await fetch(`${baseUrl}/ping`, { signal: AbortSignal.timeout(20000) });
      if (!res.ok) console.warn(`[KeepAlive] ping returned HTTP ${res.status}`);
    } catch (err) {
      console.warn('[KeepAlive] ping failed:', err.message);
    }
  };
  setInterval(ping, intervalMs);
  console.log(`👉 Keep-alive: pinging ${baseUrl}/ping every ${intervalMs / 60000} min`);
}

module.exports = app;
