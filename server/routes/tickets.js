/**
 * Offstage Creators — Public Event Ticketing Routes
 *
 * GET  /api/tickets/event/:slug                    — Event ticketing info, passes, performers, availability
 * POST /api/tickets/bookings                       — Create booking + upload private payment screenshot
 * GET  /api/tickets/bookings/status/:token         — Public booking status via unguessable token
 * POST /api/tickets/bookings/status/:token/resubmit — Resubmit rejected payment proof
 * GET  /api/tickets/verify/:token                  — Public ticket QR verification (no private PII leak)
 * GET  /api/tickets/assets/:key                    — Public event QR asset serving (is_public=1 only)
 */
const express = require('express');
const router = express.Router();
const multer = require('multer');
const { get, getEventBySlug } = require('../db');
const ticketingDb = require('../services/ticketingDb');
const storageService = require('../services/storage');
const ticketGenerator = require('../services/ticketGenerator');
const emailService = require('../services/email');
const { runExpiredPaymentSweep } = require('../services/ticketingScheduler');

// Memory multer for strict server-side validation + persistent storage routing (JPG, PNG, WebP, PDF)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: storageService.MAX_PROOF_BYTES },
  fileFilter: (req, file, cb) => {
    const mime = String(file.mimetype || '').toLowerCase();
    if (storageService.ALLOWED_PROOF_MIMES.has(mime)) {
      return cb(null, true);
    }
    return cb(new Error('Invalid file type. Only JPG, JPEG, PNG, WebP, and PDF files are allowed.'));
  }
});

router.use((req, res, next) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  next();
});

function validateEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || '').trim());
}

function normalizePhone(phone) {
  return String(phone || '').replace(/\D/g, '');
}

function validateUtr(utr) {
  const clean = String(utr || '').trim();
  // UPI UTR / transaction refs are typically 6–40 alphanumeric chars (or with - / _)
  return /^[a-zA-Z0-9_-]{6,40}$/.test(clean);
}

function parseRegistrationPayload(body = {}, { requireCity = false } = {}) {
  const {
    eventSlug,
    customerName,
    customerPhone,
    customerEmail,
    city,
    instagram,
    ticketTypeKey,
    quantity,
    secondAttendeeName,
    performerSelectionMode,
    selectedPerformers,
    utrNumber,
    idempotencyKey
  } = body;

  if (!eventSlug || !String(eventSlug).trim()) {
    return { error: 'Event identifier is required.', status: 400 };
  }

  const cleanName = String(customerName || '').trim();
  if (cleanName.length < 2 || cleanName.length > 120) {
    return { error: 'Please enter your full name (minimum 2 characters).', status: 400 };
  }

  const cleanPhone = normalizePhone(customerPhone);
  if (cleanPhone.length < 10 || cleanPhone.length > 15) {
    return { error: 'Please enter a valid 10-digit mobile number.', status: 400 };
  }

  const cleanEmail = String(customerEmail || '').trim().toLowerCase();
  if (!validateEmail(cleanEmail)) {
    return { error: 'Please enter a valid email address.', status: 400 };
  }

  const cleanCity = String(city || '').trim();
  if (requireCity && cleanCity.length < 2) {
    return { error: 'Please enter your city.', status: 400 };
  }

  const cleanInstagram = String(instagram || '').trim().replace(/^@+/, '').slice(0, 60);

  const cleanTypeKey = String(ticketTypeKey || '').trim().toLowerCase();
  if (!['single', 'couple'].includes(cleanTypeKey)) {
    return { error: 'Please select a valid pass category (Single Pass or Couple Pass).', status: 400 };
  }

  const qty = parseInt(quantity, 10);
  if (isNaN(qty) || qty < 1 || qty > 10) {
    return { error: 'Number of tickets must be between 1 and 10.', status: 400 };
  }

  let parsedPerformers = [];
  if (Array.isArray(selectedPerformers)) {
    parsedPerformers = selectedPerformers;
  } else if (typeof selectedPerformers === 'string' && selectedPerformers.trim()) {
    try {
      const p = JSON.parse(selectedPerformers);
      parsedPerformers = Array.isArray(p) ? p : [selectedPerformers];
    } catch (_) {
      parsedPerformers = selectedPerformers.split(',').map(s => s.trim()).filter(Boolean);
    }
  }

  const mode = ['specific', 'experience', 'all'].includes(performerSelectionMode)
    ? performerSelectionMode
    : (parsedPerformers.length > 0 ? 'specific' : 'experience');

  return {
    data: {
      eventSlug: String(eventSlug).trim(),
      cleanName,
      cleanPhone,
      cleanEmail,
      cleanCity,
      cleanInstagram,
      cleanTypeKey,
      qty,
      secondAttendeeName: secondAttendeeName ? String(secondAttendeeName).trim() : null,
      mode,
      parsedPerformers,
      utrNumber,
      idempotencyKey
    }
  };
}

function buildPublicStatusPayload({ booking, ticket, tickets = [], evt, tCfg }, { maskPii = true, includeQrList = false } = {}) {
  const issuedList = Array.isArray(tickets) && tickets.length > 0 ? tickets : (ticket ? [ticket] : []);
  const maskedEmail = (() => {
    const e = String(booking.customer_email || '');
    const [local, domain] = e.split('@');
    if (!domain) return '***';
    return `${local.slice(0, 2)}***@${domain}`;
  })();
  const maskedPhone = (() => {
    const p = String(booking.customer_phone || '');
    return p.length >= 6 ? `${p.slice(0, 2)}••••${p.slice(-2)}` : '••••';
  })();

  const isApproved = ticketingDb.isApprovedStatus(booking.payment_status, booking.booking_status);
  const isRejected = ticketingDb.isRejectedStatus(booking.payment_status, booking.booking_status);

  return {
    booking: {
      bookingId: booking.booking_id,
      registrationId: booking.booking_id,
      statusToken: booking.status_token,
      eventSlug: booking.event_slug,
      customerName: booking.customer_name,
      ...(maskPii
        ? { customerEmailMasked: maskedEmail, customerPhoneMasked: maskedPhone }
        : { customerEmailMasked: maskedEmail, customerPhoneMasked: maskedPhone }),
      city: booking.city || '',
      instagram: booking.instagram || '',
      secondAttendeeName: booking.second_attendee_name || null,
      ticketTypeKey: booking.ticket_type_key,
      ticketTypeName: booking.ticket_type_name,
      unitPrice: Number(booking.unit_price),
      quantity: Number(booking.quantity),
      totalAmount: Number(booking.total_amount),
      admitsCount: Number(booking.admits_count || 1),
      selectedPerformers: ticketingDb.safeJsonParse(booking.selected_performers_json, []),
      utrNumber: booking.utr_number || null,
      hasScreenshot: Boolean(booking.payment_screenshot_ref),
      paymentSubmittedAt: booking.payment_submitted_at || null,
      paymentDeadline: booking.payment_deadline || null,
      expiredAt: booking.expired_at || null,
      paymentStatus: booking.payment_status,
      bookingStatus: booking.booking_status,
      rejectionReason: isRejected ? (booking.rejection_reason || 'Payment proof could not be verified.') : null,
      allowResubmit: isRejected && Number(booking.allow_resubmit) === 1,
      pdfDownloadUrl: isApproved && issuedList.length > 0 ? `/api/tickets/bookings/status/${encodeURIComponent(booking.status_token)}/pdf` : null,
      createdAt: booking.created_at,
      approvedAt: booking.approved_at || null
    },
    event: evt ? {
      slug: evt.slug,
      title: evt.title || evt.name,
      date: evt.event_date || '',
      time: evt.start_time ? (evt.end_time ? `${evt.start_time} – ${evt.end_time}` : evt.start_time) : '',
      venue: evt.venue_name || '',
      venueAddress: evt.venue_address || '',
      upiId: tCfg?.upiId || evt.upi_id || '',
      payeeName: tCfg?.payeeName || evt.payee_name || '',
      paymentQrUrl: tCfg?.paymentQrUrl || evt.qr_asset_path || '/assets/payment-qr.jpeg',
      paymentInstructions: tCfg?.paymentInstructions || evt.payment_instructions || '',
      manualVerificationEnabled: tCfg ? tCfg.manualVerificationEnabled !== false : true
    } : null,
    issuedList: includeQrList ? issuedList : []
  };
}

// ─── GET /api/tickets/event/:slug ─────────────────────────────────────────────
router.get('/event/:slug', async (req, res) => {
  try {
    const evt = await getEventBySlug(req.params.slug);
    if (!evt) {
      return res.status(404).json({ success: false, error: 'Event not found.' });
    }
    if (evt.registration_provider === 'external') {
      return res.status(404).json({
        success: false,
        ticketingEnabled: false,
        error: 'External registration is configured for this event. Internal ticketing is disabled.'
      });
    }

    const ticketing = await ticketingDb.getEventTicketingConfig(evt.slug);
    if (!ticketing.enabled) {
      return res.status(404).json({
        success: false,
        ticketingEnabled: false,
        error: 'Ticket sales are not enabled for this event.'
      });
    }

    return res.json({
      success: true,
      event: {
        slug: evt.slug,
        name: evt.name,
        title: evt.title,
        subtitle: evt.subtitle || '',
        date: evt.event_date || '',
        time: evt.start_time ? (evt.end_time ? `${evt.start_time} – ${evt.end_time}` : evt.start_time) : '',
        venue: evt.venue_name || '',
        venueAddress: evt.venue_address || '',
        city: evt.city || '',
        posterUrl: evt.poster_url || '/assets/event-poster.png'
      },
      ticketing: {
        enabled: ticketing.enabled,
        totalCapacity: ticketing.totalCapacity,
        salesClosedManual: ticketing.salesClosedManual,
        salesOpenAt: ticketing.salesOpenAt,
        salesCloseAt: ticketing.salesCloseAt,
        hostsPerformers: ticketing.hostsPerformers,
        upiId: ticketing.upiId,
        payeeName: ticketing.payeeName,
        paymentQrUrl: ticketing.paymentQrUrl,
        paymentInstructions: ticketing.paymentInstructions,
        manualVerificationEnabled: ticketing.manualVerificationEnabled,
        allowCoupleSecondAttendee: ticketing.allowCoupleSecondAttendee,
        coupleSecondAttendeeRequired: ticketing.coupleSecondAttendeeRequired,
        ticketTypes: ticketing.ticketTypes
          .filter(t => t.enabled)
          .map(t => ({
            ...t,
            originalPrice: t.typeKey === 'single' ? ticketingDb.resolveOriginalComparisonFee(evt.slug, t.price) : null
          })),
        availability: ticketing.availability
      }
    });
  } catch (err) {
    console.error('[Tickets] GET /event/:slug error:', err);
    return res.status(500).json({ success: false, error: 'Failed to load event ticketing configuration.' });
  }
});

// ─── POST /api/tickets/registrations ──────────────────────────────────────────
// STEP 1 (Registration Before Payment): Saves registration in DB with AWAITING_PAYMENT
// status and starts 30-minute payment timer before redirecting to the payment page.
router.post('/registrations', async (req, res) => {
  try {
    const parsed = parseRegistrationPayload(req.body || {}, { requireCity: true });
    if (parsed.error) {
      return res.status(parsed.status || 400).json({ success: false, error: parsed.error });
    }
    const d = parsed.data;

    const evt = await getEventBySlug(d.eventSlug);
    if (!evt) {
      return res.status(404).json({ success: false, error: 'Event not found.' });
    }
    if (evt.registration_provider === 'external') {
      return res.status(400).json({
        success: false,
        error: 'External registration is configured for this event. Internal pass booking is unavailable.'
      });
    }

    const tCfg = await ticketingDb.getEventTicketingConfig(evt.slug);
    if (!tCfg.enabled) {
      return res.status(403).json({ success: false, error: 'Ticket sales are not enabled for this event.' });
    }
    if (!tCfg.availability.isAvailable) {
      return res.status(tCfg.availability.status === 'SOLD_OUT' ? 409 : 403).json({
        success: false,
        error: tCfg.availability.reason
      });
    }

    // If performers list exists and mode is specific with empty selection, default cleanly or validate
    const effectiveMode = (d.mode === 'specific' && d.parsedPerformers.length === 0)
      ? ((tCfg.hostsPerformers || []).length === 0 ? 'experience' : 'all')
      : d.mode;

    const sessionUserId = req.session && req.session.userId ? req.session.userId : null;
    const effectiveIdemKey = (req.headers['x-idempotency-key'] || d.idempotencyKey || '').trim() || null;

    const { booking, deduplicated } = await ticketingDb.initiateTicketRegistration({
      eventSlug: evt.slug,
      userId: sessionUserId,
      customerName: d.cleanName,
      customerPhone: d.cleanPhone,
      customerEmail: d.cleanEmail,
      city: d.cleanCity,
      instagram: d.cleanInstagram,
      ticketTypeKey: d.cleanTypeKey,
      quantity: d.qty,
      secondAttendeeName: d.secondAttendeeName,
      performerSelectionMode: effectiveMode,
      selectedPerformers: d.parsedPerformers,
      idempotencyKey: effectiveIdemKey
    });

    return res.status(deduplicated ? 200 : 201).json({
      success: true,
      deduplicated,
      registrationId: booking.booking_id,
      bookingId: booking.booking_id,
      statusToken: booking.status_token,
      paymentUrl: `/payment/${encodeURIComponent(booking.status_token)}`,
      statusUrl: `/booking-status/${encodeURIComponent(booking.status_token)}`,
      paymentDeadline: booking.payment_deadline,
      booking: {
        bookingId: booking.booking_id,
        registrationId: booking.booking_id,
        statusToken: booking.status_token,
        eventSlug: booking.event_slug,
        customerName: booking.customer_name,
        city: booking.city || '',
        instagram: booking.instagram || '',
        ticketTypeKey: booking.ticket_type_key,
        ticketTypeName: booking.ticket_type_name,
        quantity: Number(booking.quantity),
        unitPrice: Number(booking.unit_price),
        totalAmount: Number(booking.total_amount),
        paymentStatus: booking.payment_status,
        bookingStatus: booking.booking_status,
        paymentDeadline: booking.payment_deadline,
        createdAt: booking.created_at
      }
    });
  } catch (err) {
    console.error('[Tickets] POST /registrations error:', err);
    return res.status(err.status || 500).json({
      success: false,
      code: err.code || undefined,
      error: err.message || 'Failed to save registration.'
    });
  }
});

// ─── GET /api/tickets/registrations/:token ────────────────────────────────────
// Loads the participant's payment page details via unguessable status_token.
router.get('/registrations/:token', async (req, res) => {
  try {
    // Check expiration proactively if deadline elapsed
    await runExpiredPaymentSweep().catch(() => {});

    const result = await ticketingDb.getBookingByStatusToken(req.params.token);
    if (!result || !result.booking) {
      return res.status(404).json({ success: false, error: 'Registration payment link is invalid or not found.' });
    }

    const { booking, ticket, tickets } = result;
    const evt = await getEventBySlug(booking.event_slug);
    const tCfg = await ticketingDb.getEventTicketingConfig(booking.event_slug);

    const payload = buildPublicStatusPayload({ booking, ticket, tickets, evt, tCfg }, { includeQrList: true });
    const issuedFormatted = [];
    if (ticketingDb.isApprovedStatus(booking.payment_status, booking.booking_status)) {
      for (const tk of payload.issuedList) {
        issuedFormatted.push({
          ...ticketGenerator.formatDigitalTicket(tk, evt || {}, booking),
          qrCodeDataUrl: await ticketGenerator.generateTicketQrDataUrl(tk.validation_token)
        });
      }
    }

    return res.json({
      success: true,
      serverNow: new Date().toISOString(),
      booking: payload.booking,
      event: payload.event,
      ticket: issuedFormatted[0] || null,
      tickets: issuedFormatted
    });
  } catch (err) {
    console.error('[Tickets] GET /registrations/:token error:', err);
    return res.status(500).json({ success: false, error: 'Failed to load payment details.' });
  }
});

// ─── POST /api/tickets/registrations/:token/payment-proof ─────────────────────
// STEP 2 (Payment Screenshot Upload): Accepts JPG/JPEG/PNG/WebP/PDF -> PAYMENT_UNDER_REVIEW
router.post('/registrations/:token/payment-proof', upload.single('screenshot'), async (req, res) => {
  try {
    const cleanUtrRaw = String(req.body.utrNumber || '').trim().toUpperCase();
    if (cleanUtrRaw && !validateUtr(cleanUtrRaw)) {
      return res.status(400).json({
        success: false,
        error: 'UPI Transaction ID / UTR must be 6–40 alphanumeric characters (or leave blank if only uploading screenshot).'
      });
    }
    if (!req.file) {
      return res.status(400).json({
        success: false,
        error: 'Please upload your payment screenshot or receipt (JPG, JPEG, PNG, WebP, or PDF).'
      });
    }

    const existing = await ticketingDb.getBookingByStatusToken(req.params.token);
    if (!existing || !existing.booking) {
      return res.status(404).json({ success: false, error: 'Registration not found.' });
    }

    const cur = existing.booking;
    if (ticketingDb.isApprovedStatus(cur.payment_status, cur.booking_status)) {
      return res.status(409).json({ success: false, error: 'Payment has already been approved.' });
    }
    const isAllowedResubmit = ticketingDb.isRejectedStatus(cur.payment_status, cur.booking_status) && Number(cur.allow_resubmit) === 1;
    if (ticketingDb.isUnderReviewStatus(cur.payment_status, cur.booking_status) && cur.payment_screenshot_ref) {
      return res.status(409).json({
        success: false,
        code: 'ALREADY_SUBMITTED',
        error: 'Payment screenshot has already been submitted and is currently under review.'
      });
    }
    if (cur.payment_status === 'PAYMENT_EXPIRED' || (cur.payment_status === 'AWAITING_PAYMENT' && cur.payment_deadline && new Date(cur.payment_deadline).getTime() <= Date.now())) {
      await runExpiredPaymentSweep({ force: true }).catch(() => {});
      return res.status(410).json({
        success: false,
        code: 'PAYMENT_EXPIRED',
        error: 'Your 30-minute payment window has expired. Please contact the organizer to reopen your registration.'
      });
    }
    if (!['AWAITING_PAYMENT', 'PENDING'].includes(String(cur.payment_status || '').toUpperCase()) && !isAllowedResubmit) {
      return res.status(403).json({ success: false, error: 'Upload is not permitted for the current status.' });
    }

    const storedProof = await storageService.savePrivatePaymentProof(req.file, cur.booking_id);
    const updated = await ticketingDb.submitRegistrationPaymentProof(req.params.token, {
      utrNumber: cleanUtrRaw || null,
      screenshotRef: storedProof.ref,
      screenshotMime: storedProof.mimeType,
      screenshotName: storedProof.originalName
    });

    const evt = await getEventBySlug(updated.event_slug);
    try {
      await emailService.sendTicketBookingReceivedEmail({ booking: updated, event: evt || {} });
      await ticketingDb.updateBookingEmailTimestamps(updated.booking_id, {
        booking_email_sent_at: new Date().toISOString()
      });
    } catch (mailErr) {
      console.warn('[Tickets] Proof-received email failed (status preserved):', mailErr.message);
      await ticketingDb.updateBookingEmailTimestamps(updated.booking_id, {
        last_email_error: mailErr.message
      });
    }

    return res.json({
      success: true,
      message: 'Your payment screenshot has been submitted successfully. Your payment is currently under review. Your ticket will be emailed once the payment is approved.',
      booking: {
        bookingId: updated.booking_id,
        registrationId: updated.booking_id,
        statusToken: updated.status_token,
        statusUrl: `/booking-status/${encodeURIComponent(updated.status_token)}`,
        paymentStatus: updated.payment_status,
        bookingStatus: updated.booking_status,
        paymentSubmittedAt: updated.payment_submitted_at,
        utrNumber: updated.utr_number || null
      }
    });
  } catch (err) {
    console.error('[Tickets] POST /registrations/:token/payment-proof error:', err);
    return res.status(err.status || 500).json({
      success: false,
      code: err.code || undefined,
      error: err.message || 'Failed to upload payment screenshot.'
    });
  }
});

// ─── POST /api/tickets/bookings ───────────────────────────────────────────────
// Direct single-request booking (preserved for compatibility; creates PAYMENT_UNDER_REVIEW)
router.post('/bookings', upload.single('screenshot'), async (req, res) => {
  try {
    const {
      eventSlug,
      customerName,
      customerPhone,
      customerEmail,
      ticketTypeKey,
      quantity,
      secondAttendeeName,
      performerSelectionMode,
      selectedPerformers,
      utrNumber,
      idempotencyKey
    } = req.body;

    if (!eventSlug || !String(eventSlug).trim()) {
      return res.status(400).json({ success: false, error: 'Event identifier is required.' });
    }

    const evt = await getEventBySlug(eventSlug);
    if (!evt) {
      return res.status(404).json({ success: false, error: 'Event not found.' });
    }
    if (evt.registration_provider === 'external') {
      return res.status(400).json({
        success: false,
        error: 'External registration is configured for this event. Internal pass booking is unavailable.'
      });
    }

    // Validate Customer Details
    const cleanName = String(customerName || '').trim();
    if (cleanName.length < 2 || cleanName.length > 120) {
      return res.status(400).json({ success: false, error: 'Please enter your full name (minimum 2 characters).' });
    }

    const cleanPhone = normalizePhone(customerPhone);
    if (cleanPhone.length < 10 || cleanPhone.length > 15) {
      return res.status(400).json({ success: false, error: 'Please enter a valid 10-digit mobile number.' });
    }

    const cleanEmail = String(customerEmail || '').trim().toLowerCase();
    if (!validateEmail(cleanEmail)) {
      return res.status(400).json({ success: false, error: 'Please enter a valid email address.' });
    }

    const cleanTypeKey = String(ticketTypeKey || '').trim().toLowerCase();
    if (!['single', 'couple'].includes(cleanTypeKey)) {
      return res.status(400).json({ success: false, error: 'Please select a valid pass type (Single Pass or Couple Pass).' });
    }

    const qty = parseInt(quantity, 10);
    if (isNaN(qty) || qty < 1 || qty > 10) {
      return res.status(400).json({ success: false, error: 'Ticket quantity must be between 1 and 10.' });
    }

    // Parse performers
    let parsedPerformers = [];
    if (Array.isArray(selectedPerformers)) {
      parsedPerformers = selectedPerformers;
    } else if (typeof selectedPerformers === 'string' && selectedPerformers.trim()) {
      try {
        const p = JSON.parse(selectedPerformers);
        parsedPerformers = Array.isArray(p) ? p : [selectedPerformers];
      } catch (_) {
        parsedPerformers = selectedPerformers.split(',').map(s => s.trim()).filter(Boolean);
      }
    }

    const mode = ['specific', 'experience', 'all'].includes(performerSelectionMode)
      ? performerSelectionMode
      : (parsedPerformers.length > 0 ? 'specific' : 'experience');

    if (mode === 'specific' && parsedPerformers.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'Please select who you are coming to see, or choose "Just here for the experience" / "All performers".'
      });
    }

    // Load ticketing config to validate payment rules before saving screenshot
    const tCfg = await ticketingDb.getEventTicketingConfig(evt.slug);
    if (!tCfg.enabled) {
      return res.status(403).json({ success: false, error: 'Ticket sales are not enabled for this event.' });
    }
    if (!tCfg.availability.isAvailable) {
      return res.status(tCfg.availability.status === 'SOLD_OUT' ? 409 : 403).json({
        success: false,
        error: tCfg.availability.reason
      });
    }

    const chosenType = tCfg.ticketTypes.find(t => t.typeKey === cleanTypeKey && t.enabled);
    if (!chosenType) {
      return res.status(400).json({ success: false, error: 'Selected ticket type is currently unavailable.' });
    }

    const expectedTotal = Number(chosenType.price || 0) * qty;
    const cleanUtr = String(utrNumber || '').trim().toUpperCase();

    if (expectedTotal > 0 && tCfg.manualVerificationEnabled) {
      if (!validateUtr(cleanUtr)) {
        return res.status(400).json({
          success: false,
          error: 'Please enter a valid UPI Transaction ID / UTR (6–40 alphanumeric characters).'
        });
      }
      if (!req.file) {
        return res.status(400).json({
          success: false,
          error: 'Please upload your payment screenshot (JPG, JPEG, PNG, or WebP).'
        });
      }
    }

    // Validate & store screenshot in secure private persistent storage
    let storedProof = null;
    if (req.file) {
      storedProof = await storageService.savePrivatePaymentProof(req.file, evt.slug);
    }

    const sessionUserId = req.session && req.session.userId ? req.session.userId : null;
    const effectiveIdemKey = (req.headers['x-idempotency-key'] || idempotencyKey || '').trim() || null;

    const { booking, deduplicated } = await ticketingDb.createTicketBooking({
      eventSlug: evt.slug,
      userId: sessionUserId,
      customerName: cleanName,
      customerPhone: cleanPhone,
      customerEmail: cleanEmail,
      ticketTypeKey: cleanTypeKey,
      quantity: qty,
      secondAttendeeName: secondAttendeeName ? String(secondAttendeeName).trim() : null,
      performerSelectionMode: mode,
      selectedPerformers: parsedPerformers,
      utrNumber: cleanUtr || null,
      screenshotRef: storedProof ? storedProof.ref : null,
      screenshotMime: storedProof ? storedProof.mimeType : null,
      screenshotName: storedProof ? storedProof.originalName : null,
      idempotencyKey: effectiveIdemKey
    });

    // Send booking acknowledgement email non-blockingly
    if (!deduplicated) {
      try {
        await emailService.sendTicketBookingReceivedEmail({ booking, event: evt });
        await ticketingDb.updateBookingEmailTimestamps(booking.booking_id, {
          booking_email_sent_at: new Date().toISOString()
        });
      } catch (mailErr) {
        console.warn('[Tickets] Booking acknowledgement email failed (booking preserved):', mailErr.message);
        await ticketingDb.updateBookingEmailTimestamps(booking.booking_id, {
          last_email_error: mailErr.message
        });
      }
    }

    return res.status(deduplicated ? 200 : 201).json({
      success: true,
      deduplicated,
      message: 'Booking received! Your digital ticket will be issued and emailed once payment is verified.',
      booking: {
        bookingId: booking.booking_id,
        statusToken: booking.status_token,
        statusUrl: `/booking-status/${booking.status_token}`,
        eventSlug: booking.event_slug,
        ticketTypeName: booking.ticket_type_name,
        quantity: Number(booking.quantity),
        unitPrice: Number(booking.unit_price),
        totalAmount: Number(booking.total_amount),
        paymentStatus: booking.payment_status,
        bookingStatus: booking.booking_status,
        createdAt: booking.created_at
      }
    });
  } catch (err) {
    console.error('[Tickets] POST /bookings error:', err);
    return res.status(err.status || 500).json({
      success: false,
      code: err.code || undefined,
      error: err.message || 'Failed to create ticket booking.'
    });
  }
});

// ─── GET /api/tickets/bookings/status/:token ──────────────────────────────────
// Public status page endpoint using unguessable status_token.
// Does NOT expose sensitive customer info or private screenshot references.
router.get('/bookings/status/:token', async (req, res) => {
  try {
    const result = await ticketingDb.getBookingByStatusToken(req.params.token);
    if (!result || !result.booking) {
      return res.status(404).json({ success: false, error: 'Booking status link is invalid or not found.' });
    }

    const { booking, ticket, tickets } = result;
    const evt = await getEventBySlug(booking.event_slug);
    const tCfg = await ticketingDb.getEventTicketingConfig(booking.event_slug);

    const payload = buildPublicStatusPayload({ booking, ticket, tickets, evt, tCfg }, { includeQrList: true });
    const issuedFormatted = [];
    if (ticketingDb.isApprovedStatus(booking.payment_status, booking.booking_status)) {
      for (const tk of payload.issuedList) {
        issuedFormatted.push({
          ...ticketGenerator.formatDigitalTicket(tk, evt || {}, booking),
          qrCodeDataUrl: await ticketGenerator.generateTicketQrDataUrl(tk.validation_token)
        });
      }
    }

    return res.json({
      success: true,
      serverNow: new Date().toISOString(),
      booking: payload.booking,
      event: payload.event,
      ticket: issuedFormatted[0] || null,
      tickets: issuedFormatted
    });
  } catch (err) {
    console.error('[Tickets] GET /bookings/status/:token error:', err);
    return res.status(500).json({ success: false, error: 'Failed to retrieve booking status.' });
  }
});

// ─── POST /api/tickets/bookings/status/:token/resubmit ────────────────────────
router.post('/bookings/status/:token/resubmit', upload.single('screenshot'), async (req, res) => {
  try {
    const cleanUtr = String(req.body.utrNumber || '').trim().toUpperCase();
    if (cleanUtr && !validateUtr(cleanUtr)) {
      return res.status(400).json({
        success: false,
        error: 'Please enter a valid UPI Transaction ID / UTR (6–40 alphanumeric characters).'
      });
    }
    if (!req.file) {
      return res.status(400).json({
        success: false,
        error: 'Please upload a valid payment screenshot (JPG, JPEG, PNG, WebP, or PDF).'
      });
    }

    const existing = await ticketingDb.getBookingByStatusToken(req.params.token);
    if (!existing || !existing.booking) {
      return res.status(404).json({ success: false, error: 'Booking not found.' });
    }
    if (!ticketingDb.isRejectedStatus(existing.booking.payment_status, existing.booking.booking_status) || Number(existing.booking.allow_resubmit) !== 1) {
      return res.status(403).json({
        success: false,
        error: 'Payment proof resubmission is not enabled for this booking.'
      });
    }

    const storedProof = await storageService.savePrivatePaymentProof(req.file, existing.booking.booking_id);
    const updated = await ticketingDb.resubmitBookingProof(req.params.token, {
      utrNumber: cleanUtr || null,
      screenshotRef: storedProof.ref,
      screenshotMime: storedProof.mimeType,
      screenshotName: storedProof.originalName
    });

    const evt = await getEventBySlug(updated.event_slug);
    try {
      await emailService.sendTicketProofResubmittedEmail({ booking: updated, event: evt || {} });
      await ticketingDb.updateBookingEmailTimestamps(updated.booking_id, {
        resubmit_email_sent_at: new Date().toISOString()
      });
    } catch (mailErr) {
      console.warn('[Tickets] Resubmit notification email failed:', mailErr.message);
      await ticketingDb.updateBookingEmailTimestamps(updated.booking_id, {
        last_email_error: mailErr.message
      });
    }

    return res.json({
      success: true,
      message: 'Payment proof resubmitted successfully. Our team will verify it shortly.',
      booking: {
        bookingId: updated.booking_id,
        paymentStatus: updated.payment_status,
        bookingStatus: updated.booking_status,
        utrNumber: updated.utr_number
      }
    });
  } catch (err) {
    console.error('[Tickets] POST resubmit error:', err);
    return res.status(err.status || 500).json({
      success: false,
      error: err.message || 'Failed to resubmit payment proof.'
    });
  }
});

// ─── GET /api/tickets/bookings/status/:token/pdf ──────────────────────────────
router.get('/bookings/status/:token/pdf', async (req, res) => {
  try {
    const result = await ticketingDb.getBookingByStatusToken(req.params.token);
    if (!result || !result.booking) {
      return res.status(404).send('Registration not found.');
    }
    const { booking, tickets } = result;
    if (!ticketingDb.isApprovedStatus(booking.payment_status, booking.booking_status) || !tickets || tickets.length === 0) {
      return res.status(403).send('Digital ticket PDF is only available after payment approval.');
    }
    const evt = await getEventBySlug(booking.event_slug);
    const pdfBuf = await ticketGenerator.generateTicketPdfBuffer({ tickets, booking, event: evt || {} });
    const disp = req.query.inline === '1' ? 'inline' : 'attachment';
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `${disp}; filename="Offstage-Ticket-${booking.booking_id}.pdf"`);
    res.setHeader('Cache-Control', 'private, no-store');
    return res.send(pdfBuf);
  } catch (err) {
    console.error('[Tickets] PDF download error:', err);
    return res.status(500).send('Failed to generate PDF ticket.');
  }
});

// ─── GET /api/tickets/verify/:token/pdf ───────────────────────────────────────
router.get('/verify/:token/pdf', async (req, res) => {
  try {
    const ticket = await ticketingDb.verifyTicketToken(req.params.token);
    if (!ticket || ticket.status === 'UNAPPROVED' || ticket.status === 'CANCELLED') {
      return res.status(404).send('Valid ticket not found.');
    }
    const evt = await getEventBySlug(ticket.event_slug);
    const pdfBuf = await ticketGenerator.generateTicketPdfBuffer({
      tickets: [ticket],
      booking: ticket._booking || {},
      event: evt || {}
    });
    const disp = req.query.inline === '1' ? 'inline' : 'attachment';
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `${disp}; filename="Offstage-Ticket-${ticket.ticket_id}.pdf"`);
    res.setHeader('Cache-Control', 'private, no-store');
    return res.send(pdfBuf);
  } catch (err) {
    console.error('[Tickets] Verify PDF download error:', err);
    return res.status(500).send('Failed to generate PDF ticket.');
  }
});

// ─── GET /api/tickets/verify/:token ───────────────────────────────────────────
// Verifies ticket validity without exposing full customer PII or database.
router.get('/verify/:token', async (req, res) => {
  try {
    const ticket = await ticketingDb.verifyTicketToken(req.params.token);
    if (!ticket || ticket.status === 'UNAPPROVED' || ticket.status === 'CANCELLED') {
      return res.status(404).json({
        success: false,
        valid: false,
        status: 'INVALID',
        heading: 'INVALID TICKET',
        error: ticket?.status === 'CANCELLED'
          ? 'This ticket has been cancelled and is no longer valid.'
          : 'Invalid, unapproved, or unknown ticket QR token.'
      });
    }

    const evt = await getEventBySlug(ticket.event_slug);
    const isCouple = ticket.ticket_type_key === 'couple' || Number(ticket.admits_count) >= 2;
    const totalAdmits = Number(ticket.quantity || 1) * Number(ticket.admits_count || (isCouple ? 2 : 1));
    const isValid = ticket.status === 'VALID';
    const isUsed = ticket.status === 'USED';

    return res.json({
      success: true,
      valid: isValid,
      status: ticket.status,
      heading: isValid ? 'VALID TICKET' : (isUsed ? 'ALREADY CHECKED IN' : 'INVALID TICKET'),
      ticket: {
        ticketId: ticket.ticket_id,
        ticketNumber: ticket.ticket_id,
        serialNumber: ticket.serial_number || null,
        bookingId: ticket.booking_id,
        holderName: ticket.customer_name,
        secondAttendeeName: ticket.second_attendee_name || null,
        ticketTypeName: ticket.ticket_type_name,
        quantity: Number(ticket.quantity || 1),
        admitsCount: totalAdmits,
        isCouplePass: isCouple,
        admitsBadge: isCouple ? `ADMITS 2 ATTENDEES` : `ADMITS ${totalAdmits}`,
        paymentStatusLabel: 'Verified',
        entryStatusLabel: isUsed ? 'Already Checked In' : 'Not Checked In',
        usedAt: ticket.used_at || null,
        pdfDownloadUrl: `/api/tickets/verify/${encodeURIComponent(req.params.token)}/pdf`,
        event: evt ? {
          slug: evt.slug,
          title: evt.title || evt.name,
          date: evt.event_date || '',
          venue: evt.venue_name || ''
        } : { slug: ticket.event_slug, title: ticket.event_slug }
      }
    });
  } catch (err) {
    console.error('[Tickets] Verify error:', err);
    return res.status(500).json({ success: false, error: 'Ticket verification failed.' });
  }
});

// ─── GET /api/tickets/assets/:key ─────────────────────────────────────────────
router.get('/assets/:key', async (req, res) => {
  try {
    const asset = await storageService.readPublicAsset(req.params.key);
    if (!asset) return res.status(404).send('Asset not found.');
    res.setHeader('Content-Type', asset.mimeType);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return res.send(asset.buffer);
  } catch (err) {
    return res.status(500).send('Failed to load asset.');
  }
});

// Multer error handler
router.use((err, req, res, next) => {
  if (err?.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ success: false, error: 'Payment screenshot must be under 5 MB.' });
  }
  if (err) {
    return res.status(400).json({ success: false, error: err.message || 'Invalid upload.' });
  }
  next();
});

module.exports = router;
