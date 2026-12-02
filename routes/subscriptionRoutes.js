/**
 * SendEO is now 100% free — no plans, quotas, promo codes, licenses or payments.
 *
 * These two read-only endpoints are kept only so that older versions of the
 * extension / web app (already installed by users) keep working: they report
 * every account as active with an effectively unlimited quota.
 */
const express = require('express');
const router = express.Router();
const { getUsageStats } = require('../services/tokenService');

const UNLIMITED = 999999;

router.get('/plans', (req, res) => {
  res.json({
    success: true,
    plans: [{
      id: 'free',
      name: 'Free Forever',
      price: 0,
      currency: 'USD',
      billing: 'Free & unlimited',
      accountLimit: UNLIMITED,
      limit: UNLIMITED,
      features: [
        'Unlimited Gmail / Workspace sender accounts',
        'Unlimited emails',
        'PDF & image attachments',
        'CSV mail merge with dynamic tags',
        'Live campaign progress'
      ]
    }]
  });
});

router.get('/status/:email', async (req, res) => {
  const cleanEmail = req.params.email.toLowerCase().trim();
  const stats = await getUsageStats(cleanEmail, req.headers['x-profile-id'] || null);

  res.json({
    success: true,
    email: cleanEmail,
    free: true,
    unlimited: true,
    totalSent: stats.totalSent,
    // Legacy fields understood by older clients
    plan: 'pro',
    status: 'active',
    isPro: true,
    isLimitEnded: false,
    sentToday: stats.totalSent,
    sent: stats.totalSent,
    limit: UNLIMITED,
    remaining: UNLIMITED,
    accountLimit: UNLIMITED,
    expiryDate: null
  });
});

module.exports = router;
