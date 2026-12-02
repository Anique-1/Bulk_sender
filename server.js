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

const app = express();
const PORT = process.env.PORT || 5000;

// Connect to MongoDB (awaited before serving requests — see bottom of file)
const dbReady = connectDB();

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
  }));
}

module.exports = app;
