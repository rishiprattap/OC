/**
 * Offstage Creators — Admin Events Management Routes
 * Handles creating, updating, duplicating, activating, and deleting events.
 */
const express = require('express');
const router = express.Router();
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const { run, get, all, getEventBySlug } = require('../db');
const config = require('../config');
const ticketingDb = require('../services/ticketingDb');
const storageService = require('../services/storage');

const isVercel = Boolean(process.env.VERCEL || process.env.NOW_REGION);
const uploadDir = isVercel ? path.join('/tmp', 'uploads', 'event-assets') : path.join(__dirname, '..', '..', 'uploads', 'event-assets');
if (!isVercel && !fs.existsSync(uploadDir)) {
  try { fs.mkdirSync(uploadDir, { recursive: true }); } catch (_) {}
}

const storage = isVercel
  ? multer.memoryStorage()
  : multer.diskStorage({
      destination: (req, file, cb) => {
        if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
        cb(null, uploadDir);
      },
      filename: (req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase() || '.png';
        const safeName = path.basename(file.originalname, ext).replace(/[^a-zA-Z0-9_-]/g, '').substring(0, 30) || 'asset';
        const assetType = String(req.body.assetType || req.query.assetType || 'asset').replace(/[^a-zA-Z0-9_-]/g, '');
        cb(null, `${assetType}-${Date.now()}-${Math.random().toString(36).substring(2, 8)}-${safeName}${ext}`);
      }
    });

const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB limit
  fileFilter: (req, file, cb) => {
    const mime = (file.mimetype || '').toLowerCase();
    const ext = path.extname(file.originalname).toLowerCase();
    const assetType = String(req.body.assetType || req.query.assetType || '').toLowerCase();

    // PDF only allowed for receipt_template / document
    if (mime === 'application/pdf' || ext === '.pdf') {
      if (['receipt_template', 'receipt', 'document', 'instructions'].includes(assetType)) {
        return cb(null, true);
      }
      return cb(new Error('PDF files are only permitted for payment receipt templates.'));
    }

    if (['image/jpeg', 'image/png', 'image/webp', 'image/jpg', 'image/gif'].includes(mime)) {
      return cb(null, true);
    }

    return cb(new Error('Invalid file format. Only JPEG, PNG, WebP, GIF (and PDF for receipts) are allowed.'));
  }
});

function formatFileSize(bytes) {
  if (!bytes || bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
}

function processUploadedFile(file, assetType) {
  let fileUrl;
  if (isVercel || file.buffer) {
    const mimeType = file.mimetype || 'image/jpeg';
    fileUrl = `data:${mimeType};base64,${file.buffer.toString('base64')}`;
  } else {
    fileUrl = `/uploads/event-assets/${file.filename}`;
  }

  return {
    url: fileUrl,
    filename: file.filename || file.originalname,
    originalName: file.originalname,
    size: file.size,
    sizeFormatted: formatFileSize(file.size),
    mimeType: file.mimetype,
    assetType
  };
}

// Middleware to ensure admin auth
function requireAdmin(req, res, next) {
  const secretHeader = (req.headers['x-admin-secret'] || req.headers['x-admin-key'] || '').trim();
  const expectedSecret = (config.ADMIN_SECRET || '').trim();
  const passwordHeader = (req.headers['x-admin-password'] || '').trim();
  const expectedPassword = (config.ADMIN_PASSWORD || '').trim();

  const isSecretMatch = (expectedSecret && secretHeader === expectedSecret) ||
                        (expectedPassword && (secretHeader === expectedPassword || passwordHeader === expectedPassword));

  if ((req.session && req.session.adminAuthenticated) || isSecretMatch) {
    if (!req.session) req.session = {};
    if (!req.session.adminAuthenticated) {
      req.session.adminAuthenticated = true;
      req.session.adminEmail = config.ADMIN_EMAIL || 'admin@offstagecreators.com';
    }
    return next();
  }
  return res.status(401).json({ success: false, error: 'Unauthorized. Please log in as admin.' });
}

router.use(requireAdmin);

// Ensure no-cache on all admin event endpoints so changes reflect immediately
router.use((req, res, next) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  next();
});

function resolveEventMedia(evt) {
  if (!evt) return {
    bannerUrl: '/assets/event-poster.png',
    posterUrl: '/assets/event-poster.png',
    banner: '/assets/event-poster.png',
    poster: '/assets/event-poster.png',
    image: '/assets/event-poster.png',
    coverImage: '/assets/event-poster.png',
    poster_url: '/assets/event-poster.png',
    banner_url: '/assets/event-poster.png'
  };

  const isBroken = (u) => !u || typeof u !== 'string' || u.trim() === '' || u.includes('/assets/poster.jpeg');
  const rawPoster = isBroken(evt.poster_url || evt.posterUrl) ? null : String(evt.poster_url || evt.posterUrl).trim();
  const rawBanner = isBroken(evt.banner_url || evt.bannerUrl) ? null : String(evt.banner_url || evt.bannerUrl).trim();
  const defaultAsset = (evt.slug === 'delhi-adhure-musafir-2026') ? '/assets/adhure-musafir-poster.png' : '/assets/event-poster.png';

  const banner = rawBanner || rawPoster || defaultAsset;
  const poster = rawPoster || rawBanner || defaultAsset;

  return {
    bannerUrl: banner,
    posterUrl: poster,
    banner,
    poster,
    image: banner,
    coverImage: banner,
    poster_url: poster,
    banner_url: banner
  };
}

function slugify(text) {
  return String(text || '')
    .toLowerCase()
    .trim()
    .replace(/[^\w\s-]/g, '')
    .replace(/[\s_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function validateExternalUrl(url) {
  if (!url || typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!/^https?:\/\/[^\s$.?#].[^\s]*$/i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch (_) {
    return false;
  }
}

// GET /api/admin/events — List all events with registration count & breakdown
router.get('/', async (req, res) => {
  try {
    const events = await all(`SELECT * FROM events ORDER BY is_active DESC, id DESC`);
    
    // Attach registration + ticket booking counts for each event
    const results = await Promise.all(events.map(async (evt) => {
      const [totalReg, pendingReg, approvedReg, ticketing, ticketBookingSummary] = await Promise.all([
        get(`SELECT COUNT(*) as c FROM registrations WHERE event_id = ?`, [evt.slug]),
        get(`SELECT COUNT(*) as c FROM registrations WHERE event_id = ? AND reg_status = 'PENDING_VERIFICATION'`, [evt.slug]),
        get(`SELECT COUNT(*) as c FROM registrations WHERE event_id = ? AND reg_status = 'APPROVED'`, [evt.slug]),
        ticketingDb.getEventTicketingConfig(evt.slug).catch(() => null),
        ticketingDb.listBookingsAdmin({ eventSlug: evt.slug, page: 1, limit: 1 }).catch(() => null)
      ]);
      const tStats = (ticketBookingSummary && ticketBookingSummary.stats) ? ticketBookingSummary.stats : {
        totalBookings: 0,
        awaitingPayments: 0,
        paymentsUnderReview: 0,
        approvedBookings: 0,
        rejectedBookings: 0,
        expiredRegistrations: 0
      };

      let allowedCategories = [];
      try {
        allowedCategories = typeof evt.allowed_categories === 'string'
          ? JSON.parse(evt.allowed_categories)
          : (evt.allowed_categories || []);
      } catch (_) {}

      const media = resolveEventMedia(evt);
      const dateStr = evt.event_date || '';
      const timeStr = evt.start_time ? (evt.end_time ? `${evt.start_time} – ${evt.end_time}` : evt.start_time) : (evt.time || '');
      const venueStr = evt.venue_name || '';

      return {
        id: evt.id,
        slug: evt.slug,
        name: evt.name,
        title: evt.title,
        subtitle: evt.subtitle || '',
        description: evt.description || '',
        shortDescription: evt.short_description || '',
        eventType: evt.event_type || 'ONLINE',
        status: evt.status,
        isActive: Boolean(evt.is_active),
        isPublished: Boolean(evt.is_published),
        date: dateStr,
        eventDate: dateStr,
        time: timeStr,
        startTime: evt.start_time || '',
        endTime: evt.end_time || '',
        timezone: evt.timezone || 'IST (GMT+5:30)',
        venue: venueStr,
        venueName: venueStr,
        venueAddress: evt.venue_address || '',
        city: evt.city || '',
        state: evt.state || '',
        fee: Number(evt.fee || 79),
        currency: evt.currency || 'INR',
        upiId: evt.upi_id || 'rishiprattap@fam',
        posterUrl: media.posterUrl,
        bannerUrl: media.bannerUrl,
        poster_url: media.poster_url,
        banner_url: media.banner_url,
        banner: media.banner,
        poster: media.poster,
        image: media.image,
        coverImage: media.coverImage,
        receiptTemplateUrl: evt.receipt_template_url || '',
        receipt_template_url: evt.receipt_template_url || '',
        qrAssetPath: evt.qr_asset_path || '/assets/payment-qr.jpeg',
        paymentInstructions: evt.payment_instructions || '',
        logoUrl: evt.logo_url || '/assets/logo.png',
        venueImageUrl: evt.venue_image_url || '',
        regEnabled: Boolean(evt.reg_enabled),
        regButtonText: evt.reg_button_text || 'REGISTER AS PERFORMER',
        maxRegistrations: Number(evt.max_registrations || 0),
        registrationProvider: evt.registration_provider || 'internal',
        externalRegistrationUrl: evt.external_registration_url || '',
        externalPlatformName: evt.external_platform_name || '',
        externalPlatformNotes: evt.external_platform_notes || '',
        externalOpenNewTab: evt.external_open_new_tab !== 0,
        allowedCategories,
        registrationCount: Number(totalReg?.c || 0) + Number(tStats.totalBookings || 0),
        pendingCount: Number(pendingReg?.c || 0) + Number(tStats.paymentsUnderReview || 0),
        approvedCount: Number(approvedReg?.c || 0) + Number(tStats.approvedBookings || 0),
        ticketBookingCount: Number(tStats.totalBookings || 0),
        ticketUnderReviewCount: Number(tStats.paymentsUnderReview || 0),
        ticketAwaitingPaymentCount: Number(tStats.awaitingPayments || 0),
        ticketApprovedCount: Number(tStats.approvedBookings || 0),
        ticketExpiredCount: Number(tStats.expiredRegistrations || 0),
        ticketing,
        stats: {
          total: Number(totalReg?.c || 0) + Number(tStats.totalBookings || 0),
          pending: Number(pendingReg?.c || 0) + Number(tStats.paymentsUnderReview || 0),
          approved: Number(approvedReg?.c || 0) + Number(tStats.approvedBookings || 0)
        },
        createdAt: evt.created_at,
        updatedAt: evt.updated_at
      };
    }));

    return res.json({ success: true, count: results.length, events: results });
  } catch (err) {
    console.error('[Admin Events] List error:', err);
    return res.status(500).json({ success: false, error: 'Failed to load events.' });
  }
});

// POST /api/admin/events/upload — Upload media asset (banner, poster, QR, receipt template, gallery, logo, venue)
router.post('/upload', (req, res) => {
  upload.any()(req, res, async (err) => {
    if (err) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ success: false, error: 'File size exceeds limit. Please upload an image under 3MB.' });
      }
      return res.status(400).json({ success: false, error: err.message || 'File upload failed.' });
    }

    try {
      if (!req.files || req.files.length === 0) {
        return res.status(400).json({ success: false, error: 'No file uploaded. Please select a file.' });
      }

      // On serverless hosting (Vercel), enforce max 2.5MB per file to avoid base64 response payload limits
      if (isVercel) {
        for (const f of req.files) {
          if (f.size > 2.5 * 1024 * 1024) {
            return res.status(413).json({
              success: false,
              error: `File "${f.originalname}" is too large (${formatFileSize(f.size)}). On serverless hosting, files must be under 2.5MB. Please compress the image.`
            });
          }
        }
      }

      const assetType = String(req.body.assetType || req.query.assetType || 'asset').toLowerCase();
      const eventId = String(req.body.eventId || req.body.slug || req.query.eventId || '').trim();

      if (assetType === 'ticket_qr' && req.files.length === 1) {
        const f = req.files[0];
        const buffer = f.buffer || fs.readFileSync(f.path);
        const savedQr = await storageService.savePublicEventQr({ ...f, buffer }, eventId || 'event');
        return res.json({
          success: true,
          message: 'Ticket payment QR uploaded successfully.',
          file: savedQr,
          ...savedQr
        });
      }

      const processed = req.files.map(f => processUploadedFile(f, assetType));

      // If this upload is targeted at an event's gallery, persist to gallery_images
      if (assetType === 'gallery' && eventId) {
        const now = new Date().toISOString();
        for (const item of processed) {
          const result = await run(
            `INSERT INTO gallery_images (image_url, caption, display_order, is_published, event_id, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
            [item.url, req.body.caption || '', 0, 1, eventId, now, now]
          );
          item.id = result.lastID;
          item.eventId = eventId;
        }
      }

      if (processed.length === 1 && !Array.isArray(req.body.files) && req.body.multiple !== 'true') {
        return res.json({
          success: true,
          message: 'File uploaded successfully.',
          file: processed[0],
          ...processed[0]
        });
      }

      return res.json({
        success: true,
        message: `${processed.length} file(s) uploaded successfully.`,
        count: processed.length,
        files: processed,
        file: processed[0],
        ...processed[0]
      });
    } catch (processErr) {
      console.error('[Admin Events] Upload processing error:', processErr);
      return res.status(500).json({ success: false, error: 'Failed to process uploaded file.' });
    }
  });
});

// GET /api/admin/events/:slug/gallery — List photos for a specific event
router.get('/:slug/gallery', async (req, res) => {
  try {
    const slug = req.params.slug;
    const rows = await all(
      `SELECT * FROM gallery_images WHERE event_id = ? ORDER BY display_order ASC, id DESC`,
      [slug]
    );
    const images = (rows || []).map(r => ({
      id: r.id,
      imageUrl: r.image_url,
      caption: r.caption || '',
      displayOrder: r.display_order,
      isPublished: Boolean(r.is_published),
      eventId: r.event_id || slug,
      createdAt: r.created_at
    }));
    return res.json({ success: true, count: images.length, images });
  } catch (err) {
    console.error('[Admin Events] Gallery list error:', err);
    return res.status(500).json({ success: false, error: 'Failed to load event photos.' });
  }
});

// POST /api/admin/events/:slug/gallery — Upload photos directly to a specific event
router.post('/:slug/gallery', (req, res) => {
  req.body.assetType = 'gallery';
  req.body.eventId = req.params.slug;
  upload.any()(req, res, async (err) => {
    if (err) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({ success: false, error: 'File size exceeds 10MB limit.' });
      }
      return res.status(400).json({ success: false, error: err.message || 'Upload failed.' });
    }

    try {
      if (!req.files || req.files.length === 0) {
        return res.status(400).json({ success: false, error: 'No photos provided.' });
      }

      const slug = req.params.slug;
      const now = new Date().toISOString();
      const saved = [];

      for (const file of req.files) {
        const item = processUploadedFile(file, 'gallery');
        const result = await run(
          `INSERT INTO gallery_images (image_url, caption, display_order, is_published, event_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
          [item.url, req.body.caption || '', 0, 1, slug, now, now]
        );
        saved.push({
          id: result.lastID,
          imageUrl: item.url,
          caption: req.body.caption || '',
          displayOrder: 0,
          isPublished: true,
          eventId: slug,
          createdAt: now
        });
      }

      return res.json({
        success: true,
        message: `${saved.length} photo(s) added to event gallery.`,
        images: saved
      });
    } catch (err) {
      console.error('[Admin Events] Event gallery upload error:', err);
      return res.status(500).json({ success: false, error: 'Failed to save event photos.' });
    }
  });
});

// DELETE /api/admin/events/:slug/gallery/:id — Delete a photo from a specific event
router.delete('/:slug/gallery/:id', async (req, res) => {
  try {
    const { slug, id } = req.params;
    await run(`DELETE FROM gallery_images WHERE id = ? AND event_id = ?`, [id, slug]);
    return res.json({ success: true, message: 'Photo removed from event gallery.' });
  } catch (err) {
    console.error('[Admin Events] Gallery delete error:', err);
    return res.status(500).json({ success: false, error: 'Failed to delete photo.' });
  }
});

// GET /api/admin/events/:slug — Get full event details for admin editing
router.get('/:slug', async (req, res) => {
  try {
    const evt = await getEventBySlug(req.params.slug);
    if (!evt) return res.status(404).json({ success: false, error: 'Event not found.' });

    let allowedCategories = [];
    try {
      allowedCategories = typeof evt.allowed_categories === 'string'
        ? JSON.parse(evt.allowed_categories)
        : (evt.allowed_categories || []);
    } catch (_) {}

    let pricingTiers = [];
    try {
      pricingTiers = typeof evt.pricing_tiers === 'string'
        ? JSON.parse(evt.pricing_tiers)
        : (evt.pricing_tiers || []);
    } catch (_) {}

    let otherLinks = {};
    try {
      otherLinks = typeof evt.other_links === 'string'
        ? JSON.parse(evt.other_links)
        : (evt.other_links || {});
    } catch (_) {}

    const [totalReg, approvedReg, ticketing] = await Promise.all([
      get(`SELECT COUNT(*) as c FROM registrations WHERE event_id = ?`, [evt.slug]),
      get(`SELECT COUNT(*) as c FROM registrations WHERE event_id = ? AND reg_status = 'APPROVED'`, [evt.slug]),
      ticketingDb.getEventTicketingConfig(evt.slug).catch(() => null)
    ]);

    const media = resolveEventMedia(evt);
    const dateStr = evt.event_date || '';
    const timeStr = evt.start_time ? (evt.end_time ? `${evt.start_time} – ${evt.end_time}` : evt.start_time) : (evt.time || '');
    const venueStr = evt.venue_name || '';

    return res.json({
      success: true,
      event: {
        ...evt,
        posterUrl: media.posterUrl,
        bannerUrl: media.bannerUrl,
        poster_url: media.poster_url,
        banner_url: media.banner_url,
        banner: media.banner,
        poster: media.poster,
        image: media.image,
        coverImage: media.coverImage,
        venue: venueStr,
        venueName: venueStr,
        venueAddress: evt.venue_address || '',
        date: dateStr,
        eventDate: dateStr,
        time: timeStr,
        startTime: evt.start_time || '',
        endTime: evt.end_time || '',
        fee: Number(evt.fee !== undefined ? evt.fee : 79),
        isActive: evt.is_active === 1 ? 1 : 0,
        isPublished: Boolean(evt.is_published),
        isPaid: Boolean(evt.is_paid),
        regEnabled: Boolean(evt.reg_enabled),
        isRegistrationOpen: Boolean(evt.reg_enabled),
        registrationProvider: evt.registration_provider || 'internal',
        externalRegistrationUrl: evt.external_registration_url || '',
        externalPlatformName: evt.external_platform_name || '',
        externalPlatformNotes: evt.external_platform_notes || '',
        externalOpenNewTab: evt.external_open_new_tab !== 0,
        receiptTemplateUrl: evt.receipt_template_url || '',
        receipt_template_url: evt.receipt_template_url || '',
        qrAssetPath: evt.qr_asset_path || '/assets/payment-qr.jpeg',
        paymentInstructions: evt.payment_instructions || '',
        logoUrl: evt.logo_url || '/assets/logo.png',
        venueImageUrl: evt.venue_image_url || '',
        certificateEnabled: Boolean(evt.certificate_enabled),
        allowedCategories,
        pricingTiers,
        otherLinks,
        registrationCount: totalReg?.c || 0,
        approvedCount: approvedReg?.c || 0,
        ticketing,
        stats: {
          total: totalReg?.c || 0,
          approved: approvedReg?.c || 0
        }
      }
    });
  } catch (err) {
    console.error('[Admin Events] Detail error:', err);
    return res.status(500).json({ success: false, error: 'Failed to load event details.' });
  }
});

// POST /api/admin/events — Create a new event from admin panel
router.post('/', async (req, res) => {
  try {
    const b = req.body;
    if (!b.name || !b.title) {
      return res.status(400).json({ success: false, error: 'Event name and title are required.' });
    }

    let slug = slugify(b.slug || b.name);
    if (!slug) slug = 'open-mic-' + Date.now();

    // Check slug collision
    const existing = await get(`SELECT id FROM events WHERE lower(slug) = ?`, [slug.toLowerCase()]);
    if (existing) {
      slug = `${slug}-${Math.floor(100 + Math.random() * 900)}`;
    }

    const now = new Date().toISOString();
    const categoriesJson = typeof b.allowedCategories === 'string'
      ? b.allowedCategories
      : JSON.stringify(b.allowedCategories || ['Poetry & Spoken Word', 'Storytelling & Monologue', 'Stand-up Comedy', 'Music & Vocals']);
    
    const pricingTiersJson = typeof b.pricingTiers === 'string'
      ? b.pricingTiers
      : JSON.stringify(b.pricingTiers || []);

    const otherLinksJson = typeof b.otherLinks === 'string'
      ? b.otherLinks
      : JSON.stringify(b.otherLinks || {});

    const isActive = (b.isActive || b.is_active) ? 1 : 0;
    if (isActive) {
      // Unset all other active events first
      await run(`UPDATE events SET is_active = 0`);
    }

    const venueName = (b.venueName || b.venue || '').trim();
    const venueAddress = (b.venueAddress || b.address || '').trim();
    const eventDate = (b.eventDate || b.date || '').trim();
    const startTime = (b.startTime || b.time || '').trim();
    const endTime = (b.endTime || '').trim();
    const media = resolveEventMedia({
      slug,
      poster_url: b.posterUrl || b.poster,
      banner_url: b.bannerUrl || b.banner
    });
    const posterUrl = media.posterUrl;
    const bannerUrl = media.bannerUrl;
    const feeRaw = b.fee !== undefined && b.fee !== '' ? Number(b.fee) : 79;
    const fee = Number.isFinite(feeRaw) && feeRaw >= 0 ? Math.round(feeRaw) : 79;
    const earlyBirdRaw = b.earlyBirdFee !== undefined && b.earlyBirdFee !== '' && b.earlyBirdFee !== null ? Number(b.earlyBirdFee) : null;
    const earlyBirdFee = earlyBirdRaw !== null && Number.isFinite(earlyBirdRaw) ? Math.round(earlyBirdRaw) : null;
    const maxRegRaw = b.maxRegistrations !== undefined && b.maxRegistrations !== '' ? Number(b.maxRegistrations) : 0;
    const maxRegistrations = Number.isFinite(maxRegRaw) && maxRegRaw >= 0 ? Math.round(maxRegRaw) : 0;
    const status = b.status || (isActive ? 'Registration Open' : 'Draft');
    const regEnabled = b.regEnabled !== undefined ? (b.regEnabled ? 1 : 0) : (b.isRegistrationOpen !== undefined ? (b.isRegistrationOpen ? 1 : 0) : 1);

    const registrationProvider = ['internal', 'external', 'disabled'].includes(b.registrationProvider)
      ? b.registrationProvider
      : 'internal';
    const externalRegistrationUrl = (b.externalRegistrationUrl || '').trim();
    const externalPlatformName = (b.externalPlatformName || '').trim();
    const externalPlatformNotes = (b.externalPlatformNotes || '').trim();
    const externalOpenNewTab = b.externalOpenNewTab !== undefined ? (b.externalOpenNewTab ? 1 : 0) : 1;

    if (registrationProvider === 'external') {
      if (!externalRegistrationUrl) {
        return res.status(400).json({ success: false, error: 'External Registration URL is required when External Website is selected.' });
      }
      if (!validateExternalUrl(externalRegistrationUrl)) {
        return res.status(400).json({ success: false, error: 'Please enter a valid HTTP or HTTPS external registration URL.' });
      }
    }

    await run(
      `INSERT INTO events (
        slug, name, title, subtitle, description, short_description,
        event_type, status, is_active, is_published,
        event_date, start_time, end_time, timezone,
        reg_open_date, reg_close_date, venue_name, venue_address,
        city, state, maps_url, venue_image_url,
        is_paid, fee, currency, pricing_tiers, early_bird_fee,
        upi_id, payee_name, qr_asset_path, payment_instructions,
        poster_url, banner_url, logo_url, promo_video_url,
        reg_enabled, reg_button_text, max_registrations, confirmation_message,
        allowed_categories, contact_email, contact_phone,
        instagram_url, youtube_url, whatsapp_url, meet_link, other_links,
        certificate_enabled, certificate_title, certificate_bg_url,
        registration_provider, external_registration_url, external_platform_name, external_platform_notes, external_open_new_tab,
        receipt_template_url,
        created_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?,
        ?, ?
      )`,
      [
        slug, b.name.trim(), b.title.trim(), b.subtitle || '', b.description || '', b.shortDescription || '',
        b.eventType || 'ONLINE', status, isActive, b.isPublished !== undefined ? (b.isPublished ? 1 : 0) : 1,
        eventDate, startTime, endTime, b.timezone || 'IST (GMT+5:30)',
        b.regOpenDate || '', b.regCloseDate || '', venueName, venueAddress,
        b.city || '', b.state || '', b.mapsUrl || '', b.venueImageUrl || '',
        b.isPaid !== undefined ? (b.isPaid ? 1 : 0) : 1, fee, b.currency || 'INR', pricingTiersJson, earlyBirdFee,
        b.upiId || 'rishiprattap@fam', b.payeeName || 'Rishi Pratap', b.qrAssetPath || b.paymentQr || b.paymentQrUrl || b.qr_asset_path || '/assets/payment-qr.jpeg',
        b.paymentInstructions || 'Pay registration fee via UPI and upload proof.',
        posterUrl, bannerUrl, b.logoUrl || '/assets/logo.png', b.promoVideoUrl || '',
        regEnabled, b.registrationButtonText || b.regButtonText || 'REGISTER AS PERFORMER', maxRegistrations, b.confirmationMessage || 'Thank you for registering!',
        categoriesJson, b.contactEmail || 'support@offstagecreators.in', b.contactPhone || '',
        b.instagramUrl || 'https://www.instagram.com/offstagecreators/', b.youtubeUrl || '', b.whatsappUrl || '', b.meetLink || '', otherLinksJson,
        b.certificateEnabled !== undefined ? (b.certificateEnabled ? 1 : 0) : 1, b.certificateTitle || 'CERTIFICATE OF PARTICIPATION', b.certificateBgUrl || '',
        registrationProvider, externalRegistrationUrl, externalPlatformName, externalPlatformNotes, externalOpenNewTab,
        (b.receiptTemplateUrl || b.receipt_template_url || '').trim(),
        now, now
      ]
    );

    if (b.ticketing && typeof b.ticketing === 'object') {
      if (registrationProvider === 'external') {
        if (b.ticketing.enabled) {
          await ticketingDb.upsertEventTicketingConfig(slug, { ...b.ticketing, enabled: false });
        }
      } else if (b.ticketing.enabled) {
        await ticketingDb.upsertEventTicketingConfig(slug, b.ticketing);
      }
    }

    const created = await getEventBySlug(slug);
    const ticketing = await ticketingDb.getEventTicketingConfig(slug).catch(() => null);
    return res.status(201).json({
      success: true,
      message: 'Event created successfully.',
      event: { ...created, ticketing }
    });

  } catch (err) {
    console.error('[Admin Events] Create error:', err);
    return res.status(500).json({ success: false, error: err.message ? `Failed to create event: ${err.message}` : 'Failed to create event.' });
  }
});

// PUT /api/admin/events/:slug — Update event configuration
router.put('/:slug', async (req, res) => {
  try {
    const existing = await getEventBySlug(req.params.slug);
    if (!existing) return res.status(404).json({ success: false, error: 'Event not found.' });

    const b = req.body;
    const now = new Date().toISOString();

    const categoriesJson = typeof b.allowedCategories === 'string'
      ? b.allowedCategories
      : (b.allowedCategories ? JSON.stringify(b.allowedCategories) : existing.allowed_categories);
    
    const pricingTiersJson = typeof b.pricingTiers === 'string'
      ? b.pricingTiers
      : (b.pricingTiers ? JSON.stringify(b.pricingTiers) : existing.pricing_tiers);

    const otherLinksJson = typeof b.otherLinks === 'string'
      ? b.otherLinks
      : (b.otherLinks ? JSON.stringify(b.otherLinks) : existing.other_links);

    const isActive = b.isActive !== undefined ? (b.isActive ? 1 : 0) : (b.is_active !== undefined ? (b.is_active ? 1 : 0) : existing.is_active);
    if (isActive && existing.is_active !== 1) {
      await run(`UPDATE events SET is_active = 0`);
    }

    const venueName = b.venueName !== undefined ? b.venueName : (b.venue !== undefined ? b.venue : existing.venue_name);
    const venueAddress = b.venueAddress !== undefined ? b.venueAddress : (b.address !== undefined ? b.address : existing.venue_address);
    const eventDate = b.eventDate !== undefined ? b.eventDate : (b.date !== undefined ? b.date : existing.event_date);
    const startTime = b.startTime !== undefined ? b.startTime : (b.time !== undefined ? b.time : existing.start_time);
    const endTime = b.endTime !== undefined ? b.endTime : existing.end_time;
    const media = resolveEventMedia({
      slug: existing.slug,
      poster_url: b.posterUrl !== undefined ? b.posterUrl : (b.poster !== undefined ? b.poster : existing.poster_url),
      banner_url: b.bannerUrl !== undefined ? b.bannerUrl : (b.banner !== undefined ? b.banner : existing.banner_url)
    });
    const posterUrl = media.posterUrl;
    const bannerUrl = media.bannerUrl;
    const feeRaw = b.fee !== undefined && b.fee !== '' ? Number(b.fee) : existing.fee;
    const fee = Number.isFinite(feeRaw) && feeRaw >= 0 ? Math.round(feeRaw) : (existing.fee ?? 79);
    const earlyBirdRaw = b.earlyBirdFee !== undefined ? (b.earlyBirdFee !== '' && b.earlyBirdFee !== null ? Number(b.earlyBirdFee) : null) : existing.early_bird_fee;
    const earlyBirdFee = earlyBirdRaw !== null && Number.isFinite(earlyBirdRaw) ? Math.round(earlyBirdRaw) : null;
    const maxRegRaw = b.maxRegistrations !== undefined && b.maxRegistrations !== '' ? Number(b.maxRegistrations) : existing.max_registrations;
    const maxRegistrations = Number.isFinite(maxRegRaw) && maxRegRaw >= 0 ? Math.round(maxRegRaw) : (existing.max_registrations ?? 0);
    const status = b.status !== undefined ? b.status : existing.status;
    let regEnabled = b.regEnabled !== undefined ? (b.regEnabled ? 1 : 0) : (b.isRegistrationOpen !== undefined ? (b.isRegistrationOpen ? 1 : 0) : existing.reg_enabled);
    const normalizedStatus = String(status || '').toLowerCase().replace(/[\s_-]+/g, '');
    if (normalizedStatus === 'registrationopen' || normalizedStatus === 'open') {
      if (b.registrationProvider !== 'disabled') {
        regEnabled = 1;
      }
    } else if (['registrationclosed', 'eventcompleted', 'archived'].includes(normalizedStatus)) {
      regEnabled = 0;
    }

    const registrationProvider = b.registrationProvider !== undefined
      ? (['internal', 'external', 'disabled'].includes(b.registrationProvider) ? b.registrationProvider : 'internal')
      : (existing.registration_provider || 'internal');
    const externalRegistrationUrl = b.externalRegistrationUrl !== undefined ? String(b.externalRegistrationUrl || '').trim() : (existing.external_registration_url || '');
    const externalPlatformName = b.externalPlatformName !== undefined ? String(b.externalPlatformName || '').trim() : (existing.external_platform_name || '');
    const externalPlatformNotes = b.externalPlatformNotes !== undefined ? String(b.externalPlatformNotes || '').trim() : (existing.external_platform_notes || '');
    const externalOpenNewTab = b.externalOpenNewTab !== undefined ? (b.externalOpenNewTab ? 1 : 0) : (existing.external_open_new_tab !== undefined ? existing.external_open_new_tab : 1);

    if (registrationProvider === 'external') {
      if (!externalRegistrationUrl) {
        return res.status(400).json({ success: false, error: 'External Registration URL is required when External Website is selected.' });
      }
      if (!validateExternalUrl(externalRegistrationUrl)) {
        return res.status(400).json({ success: false, error: 'Please enter a valid HTTP or HTTPS external registration URL.' });
      }
    }

    await run(
      `UPDATE events SET
        name = ?, title = ?, subtitle = ?, description = ?, short_description = ?,
        event_type = ?, status = ?, is_active = ?, is_published = ?,
        event_date = ?, start_time = ?, end_time = ?, timezone = ?,
        reg_open_date = ?, reg_close_date = ?, venue_name = ?, venue_address = ?,
        city = ?, state = ?, maps_url = ?, venue_image_url = ?,
        is_paid = ?, fee = ?, currency = ?, pricing_tiers = ?, early_bird_fee = ?,
        upi_id = ?, payee_name = ?, qr_asset_path = ?, payment_instructions = ?,
        poster_url = ?, banner_url = ?, logo_url = ?, promo_video_url = ?,
        reg_enabled = ?, reg_button_text = ?, max_registrations = ?, confirmation_message = ?,
        allowed_categories = ?, contact_email = ?, contact_phone = ?,
        instagram_url = ?, youtube_url = ?, whatsapp_url = ?, meet_link = ?, other_links = ?,
        certificate_enabled = ?, certificate_title = ?, certificate_bg_url = ?,
        registration_provider = ?, external_registration_url = ?, external_platform_name = ?, external_platform_notes = ?, external_open_new_tab = ?,
        receipt_template_url = ?,
        updated_at = ?
      WHERE id = ?`,
      [
        b.name !== undefined ? String(b.name || '').trim() : existing.name,
        b.title !== undefined ? String(b.title || '').trim() : existing.title,
        b.subtitle !== undefined ? b.subtitle : existing.subtitle,
        b.description !== undefined ? b.description : existing.description,
        b.shortDescription !== undefined ? b.shortDescription : existing.short_description,
        b.eventType !== undefined ? b.eventType : existing.event_type,
        status,
        isActive,
        b.isPublished !== undefined ? (b.isPublished ? 1 : 0) : existing.is_published,
        eventDate,
        startTime,
        endTime,
        b.timezone !== undefined ? b.timezone : existing.timezone,
        b.regOpenDate !== undefined ? b.regOpenDate : existing.reg_open_date,
        b.regCloseDate !== undefined ? b.regCloseDate : existing.reg_close_date,
        venueName,
        venueAddress,
        b.city !== undefined ? b.city : existing.city,
        b.state !== undefined ? b.state : existing.state,
        b.mapsUrl !== undefined ? b.mapsUrl : existing.maps_url,
        b.venueImageUrl !== undefined ? b.venueImageUrl : existing.venue_image_url,
        b.isPaid !== undefined ? (b.isPaid ? 1 : 0) : existing.is_paid,
        fee,
        b.currency !== undefined ? b.currency : existing.currency,
        pricingTiersJson,
        earlyBirdFee,
        b.upiId !== undefined ? b.upiId : existing.upi_id,
        b.payeeName !== undefined ? b.payeeName : existing.payee_name,
        b.qrAssetPath !== undefined ? b.qrAssetPath : (b.paymentQr !== undefined ? b.paymentQr : (b.paymentQrUrl !== undefined ? b.paymentQrUrl : existing.qr_asset_path)),
        b.paymentInstructions !== undefined ? b.paymentInstructions : existing.payment_instructions,
        posterUrl,
        bannerUrl,
        b.logoUrl !== undefined ? b.logoUrl : existing.logo_url,
        b.promoVideoUrl !== undefined ? b.promoVideoUrl : existing.promo_video_url,
        regEnabled,
        b.registrationButtonText !== undefined ? b.registrationButtonText : (b.regButtonText !== undefined ? b.regButtonText : existing.reg_button_text),
        maxRegistrations,
        b.confirmationMessage !== undefined ? b.confirmationMessage : existing.confirmation_message,
        categoriesJson,
        b.contactEmail !== undefined ? b.contactEmail : existing.contact_email,
        b.contactPhone !== undefined ? b.contactPhone : existing.contact_phone,
        b.instagramUrl !== undefined ? b.instagramUrl : existing.instagram_url,
        b.youtubeUrl !== undefined ? b.youtubeUrl : existing.youtube_url,
        b.whatsappUrl !== undefined ? b.whatsappUrl : existing.whatsapp_url,
        b.meetLink !== undefined ? b.meetLink : existing.meet_link,
        otherLinksJson,
        b.certificateEnabled !== undefined ? (b.certificateEnabled ? 1 : 0) : existing.certificate_enabled,
        b.certificateTitle !== undefined ? b.certificateTitle : existing.certificate_title,
        b.certificateBgUrl !== undefined ? b.certificateBgUrl : existing.certificate_bg_url,
        registrationProvider,
        externalRegistrationUrl,
        externalPlatformName,
        externalPlatformNotes,
        externalOpenNewTab,
        b.receiptTemplateUrl !== undefined ? b.receiptTemplateUrl : (b.receipt_template_url !== undefined ? b.receipt_template_url : (existing.receipt_template_url || '')),
        now,
        existing.id
      ]
    );

    const existingTicketing = await ticketingDb.getEventTicketingConfig(existing.slug).catch(() => null);
    if (registrationProvider === 'external') {
      if ((existingTicketing && existingTicketing.enabled) || (b.ticketing && b.ticketing.enabled)) {
        const baseCfg = (b.ticketing && typeof b.ticketing === 'object') ? b.ticketing : existingTicketing;
        await ticketingDb.upsertEventTicketingConfig(existing.slug, { ...baseCfg, enabled: false });
      }
    } else if (b.ticketing && typeof b.ticketing === 'object') {
      if (b.ticketing.enabled || (existingTicketing && existingTicketing.enabled)) {
        await ticketingDb.upsertEventTicketingConfig(existing.slug, b.ticketing);
      }
    }

    const updated = await getEventBySlug(existing.slug);
    const ticketing = await ticketingDb.getEventTicketingConfig(existing.slug).catch(() => null);
    return res.json({ success: true, message: 'Event updated successfully.', event: { ...updated, ticketing } });
  } catch (err) {
    console.error('[Admin Events] Update error:', err);
    return res.status(500).json({ success: false, error: err.message ? `Failed to update event: ${err.message}` : 'Failed to update event.' });
  }
});

// POST /api/admin/events/:slug/duplicate — Duplicate event as template (Requirement 12)
router.post('/:slug/duplicate', async (req, res) => {
  try {
    const src = await getEventBySlug(req.params.slug);
    if (!src) return res.status(404).json({ success: false, error: 'Source event not found.' });

    const newName = (req.body.name || req.body.newName || `${src.name} (Copy)`).trim();
    const newTitle = (req.body.title || req.body.newTitle || `${src.title} (New Edition)`).trim();
    let newSlug = slugify(req.body.slug || req.body.newSlug || newName);
    if (!newSlug) newSlug = 'open-mic-' + Date.now();
    const newDate = (req.body.eventDate || req.body.newDate || req.body.date || src.event_date || '').trim();

    // Check collision
    const existing = await get(`SELECT id FROM events WHERE lower(slug) = ?`, [newSlug.toLowerCase()]);
    if (existing) {
      newSlug = `${newSlug}-${Math.floor(100 + Math.random() * 900)}`;
    }

    const now = new Date().toISOString();

    // Copies all configurable settings, but status is 'draft', is_active is 0,
    // and DOES NOT copy any registrations, payments, or certificates!
    await run(
      `INSERT INTO events (
        slug, name, title, subtitle, description, short_description,
        event_type, status, is_active, is_published,
        event_date, start_time, end_time, timezone,
        reg_open_date, reg_close_date, venue_name, venue_address,
        city, state, maps_url, venue_image_url,
        is_paid, fee, currency, pricing_tiers, early_bird_fee,
        upi_id, payee_name, qr_asset_path, payment_instructions,
        poster_url, banner_url, logo_url, promo_video_url,
        reg_enabled, reg_button_text, max_registrations, confirmation_message,
        allowed_categories, contact_email, contact_phone,
        instagram_url, youtube_url, whatsapp_url, meet_link, other_links,
        certificate_enabled, certificate_title, certificate_bg_url,
        registration_provider, external_registration_url, external_platform_name, external_platform_notes, external_open_new_tab,
        created_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?
      )`,
      [
        newSlug, newName, newTitle, src.subtitle || '', src.description || '', src.short_description || '',
        src.event_type || 'ONLINE', 'draft', 0, 1,
        newDate, src.start_time || '', src.end_time || '', src.timezone || 'IST (GMT+5:30)',
        '', '', src.venue_name || '', src.venue_address || '',
        src.city || '', src.state || '', src.maps_url || '', src.venue_image_url || '',
        src.is_paid, src.fee, src.currency, src.pricing_tiers, src.early_bird_fee,
        src.upi_id, src.payee_name, src.qr_asset_path, src.payment_instructions,
        src.poster_url, src.banner_url, src.logo_url, src.promo_video_url,
        1, src.reg_button_text || 'REGISTER AS PERFORMER', src.max_registrations || 0, src.confirmation_message || '',
        src.allowed_categories, src.contact_email, src.contact_phone,
        src.instagram_url, src.youtube_url, src.whatsapp_url, src.meet_link, src.other_links,
        src.certificate_enabled, src.certificate_title, src.certificate_bg_url,
        src.registration_provider || 'internal', src.external_registration_url || '', src.external_platform_name || '', src.external_platform_notes || '', src.external_open_new_tab !== undefined ? src.external_open_new_tab : 1,
        now, now
      ]
    );

    // Duplicate ticketing config if present and not external (without copying bookings)
    try {
      if (src.registration_provider !== 'external') {
        const srcTicketing = await ticketingDb.getEventTicketingConfig(src.slug);
        if (srcTicketing && srcTicketing.enabled) {
          await ticketingDb.upsertEventTicketingConfig(newSlug, srcTicketing);
        }
      }
    } catch (_) {}

    const duplicated = await getEventBySlug(newSlug);
    return res.status(201).json({
      success: true,
      message: `Event duplicated successfully as "${newName}". Registrations and participant records were NOT copied.`,
      event: duplicated
    });

  } catch (err) {
    console.error('[Admin Events] Duplicate error:', err);
    return res.status(500).json({ success: false, error: 'Failed to duplicate event.' });
  }
});

// POST /api/admin/events/:slug/set-active — Mark event as active for homepage
router.post('/:slug/set-active', async (req, res) => {
  try {
    const evt = await getEventBySlug(req.params.slug);
    if (!evt) return res.status(404).json({ success: false, error: 'Event not found.' });

    await run(`UPDATE events SET is_active = 0`);
    await run(`UPDATE events SET is_active = 1, updated_at = ? WHERE id = ?`, [new Date().toISOString(), evt.id]);

    const updated = await getEventBySlug(evt.slug);
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    return res.json({
      success: true,
      message: `"${evt.name}" is now the active event on the website.`,
      activeSlug: evt.slug,
      event: updated
    });
  } catch (err) {
    console.error('[Admin Events] Set active error:', err);
    return res.status(500).json({ success: false, error: 'Failed to set active event.' });
  }
});

// POST /api/admin/events/:slug/status — Update status
router.post('/:slug/status', async (req, res) => {
  try {
    const { status } = req.body;
    if (!status) {
      return res.status(400).json({ success: false, error: 'Status is required.' });
    }

    const evt = await getEventBySlug(req.params.slug);
    if (!evt) return res.status(404).json({ success: false, error: 'Event not found.' });

    const normalized = String(status || '').toLowerCase().replace(/[\s_-]+/g, '');
    const isOpen = normalized === 'registrationopen' || normalized === 'open';
    const isClosed = ['registrationclosed', 'eventcompleted', 'archived'].includes(normalized);
    const regEnabled = isOpen ? 1 : (isClosed ? 0 : evt.reg_enabled);

    await run(`UPDATE events SET status = ?, reg_enabled = ?, updated_at = ? WHERE id = ?`, [status, regEnabled, new Date().toISOString(), evt.id]);

    return res.json({ success: true, message: `Status updated to ${status}.`, status });
  } catch (err) {
    console.error('[Admin Events] Status error:', err);
    return res.status(500).json({ success: false, error: 'Failed to update event status.' });
  }
});

// DELETE /api/admin/events/:slug — Delete event with safety checks
async function handleDeleteEvent(req, res) {
  try {
    const evt = await getEventBySlug(req.params.slug);
    if (!evt) return res.status(404).json({ success: false, error: 'Event not found.' });

    const { confirmName, force } = req.body || {};

    // Check if registrations exist
    const regCountRow = await get(`SELECT COUNT(*) as c FROM registrations WHERE event_id = ?`, [evt.slug]);
    const regCount = regCountRow?.c || 0;

    if (regCount > 0 && !force) {
      return res.status(400).json({
        success: false,
        error: `Cannot delete event: ${regCount} participant registrations belong to this event. Archive it instead, or confirm deletion with force=true and confirmName matching the event title.`,
        hasRegistrations: true,
        regCount
      });
    }

    if (confirmName && confirmName.trim().toLowerCase() !== evt.name.trim().toLowerCase() && confirmName.trim().toLowerCase() !== evt.title.trim().toLowerCase()) {
      return res.status(400).json({ success: false, error: 'Confirmation name does not match event name.' });
    }

    // Do NOT delete participant registrations unless explicitly asked
    if (req.body && req.body.deleteRegistrations) {
      await run(`DELETE FROM registrations WHERE event_id = ?`, [evt.slug]);
    } else if (regCount > 0) {
      // Reassign to archive tag
      await run(`UPDATE registrations SET event_id = ? WHERE event_id = ?`, [`archived-${evt.slug}`, evt.slug]);
    }

    await run(`DELETE FROM gallery_images WHERE event_id = ?`, [evt.slug]);
    await run(`DELETE FROM events WHERE id = ?`, [evt.id]);

    return res.json({
      success: true,
      message: `Event "${evt.name}" has been deleted.`
    });
  } catch (err) {
    console.error('[Admin Events] Delete error:', err);
    return res.status(500).json({ success: false, error: 'Failed to delete event.' });
  }
}

router.post('/:slug/delete', handleDeleteEvent);
router.delete('/:slug', handleDeleteEvent);

module.exports = router;
