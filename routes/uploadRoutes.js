const express = require('express');
const router = express.Router();
const multer = require('multer');
const { uploadToCloudinary, deleteFromCloudinary, listRecentFiles } = require('../services/cloudinaryService');
const { isCloudinaryConfigured } = require('../config/cloudinary');
const { getIsConnected } = require('../config/db');
const Attachment = require('../models/Attachment');

const ALLOWED_TYPES = /^(application\/pdf|image\/(png|jpe?g|gif|webp))$/;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 } // 25 MB
});

const getProfileId = (req) => req.headers['x-profile-id'] || null;

/**
 * GET /api/upload/status
 */
router.get('/status', (req, res) => {
  res.json({ success: true, configured: isCloudinaryConfigured() });
});

/**
 * POST /api/upload
 * Upload a PDF or image to Cloudinary — free for everyone
 */
router.post('/', (req, res, next) => {
  upload.single('file')(req, res, (err) => {
    if (err) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({ success: false, error: 'File is too large. Maximum size is 25MB.' });
      }
      return res.status(400).json({ success: false, error: err.message || 'File upload error' });
    }
    next();
  });
}, async (req, res) => {
  try {
    const profileId = getProfileId(req);
    if (!profileId) {
      return res.status(400).json({ success: false, error: 'Missing browser profile id.' });
    }
    if (!req.file) {
      return res.status(400).json({ success: false, error: 'No file provided. Please select a file to upload.' });
    }
    if (!ALLOWED_TYPES.test(req.file.mimetype)) {
      return res.status(400).json({ success: false, error: 'Only PDF, PNG, JPG, GIF and WEBP files are supported.' });
    }
    if (!isCloudinaryConfigured()) {
      return res.status(503).json({ success: false, error: 'File storage is not configured on the server.' });
    }

    const uploadedFile = await uploadToCloudinary({
      buffer: req.file.buffer,
      originalname: req.file.originalname,
      mimetype: req.file.mimetype,
      uploaderEmail: (req.body.uploaderEmail || '').toLowerCase().trim(),
      profileId
    });

    res.json({ success: true, file: uploadedFile, message: 'File uploaded successfully' });
  } catch (err) {
    console.error('[Upload] Error uploading file to Cloudinary:', err);
    res.status(500).json({ success: false, error: err.message || 'Failed to upload file' });
  }
});

/**
 * GET /api/upload/list
 * Recent files uploaded from THIS browser profile
 */
router.get('/list', async (req, res) => {
  try {
    const profileId = getProfileId(req);
    if (!profileId) return res.json({ success: true, files: [] });
    const files = await listRecentFiles(profileId);
    res.json({ success: true, files });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * DELETE /api/upload/:publicId
 * Only the profile that uploaded a file can delete it
 */
router.delete('/:publicId(*)', async (req, res) => {
  try {
    const profileId = getProfileId(req);
    const publicId = req.params.publicId;

    if (!getIsConnected() || !profileId) {
      return res.status(403).json({ success: false, error: 'Not allowed to delete this file.' });
    }
    const owned = await Attachment.findOne({ publicId, profileId }).lean();
    if (!owned) {
      return res.status(404).json({ success: false, error: 'File not found.' });
    }

    const removed = await deleteFromCloudinary(publicId, owned.resourceType || 'image');
    res.json({ success: true, removed });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
