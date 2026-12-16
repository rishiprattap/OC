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

// Memory multer for strict server-side validation + persistent storage routing
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: storageService.MAX_PROOF_BYTES },
  fileFilter: (req, file, cb) => {
    const mime = String(file.mimetype || '').toLowerCase();
    if (storageService.ALLOWED_IMAGE_MIMES.has(mime)) {
      return cb(null, true);
    }
    return cb(new Error('Invalid file type. Only JPG, JPEG, PNG, and WebP images are allowed.'));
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

// ─── POST /api/tickets/bookings ───────────────────────────────────────────────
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

    const { booking, ticket } = result;
    const evt = await getEventBySlug(booking.event_slug);
    const tCfg = await ticketingDb.getEventTicketingConfig(booking.event_slug);

    let qrCodeDataUrl = null;
    let formattedTicket = null;
    if (ticket && booking.booking_status === 'CONFIRMED') {
      formattedTicket = ticketGenerator.formatDigitalTicket(ticket, evt || {});
      qrCodeDataUrl = await ticketGenerator.generateTicketQrDataUrl(ticket.validation_token);
    }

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

    return res.json({
      success: true,
      booking: {
        bookingId: booking.booking_id,
        eventSlug: booking.event_slug,
        customerName: booking.customer_name,
        customerEmailMasked: maskedEmail,
        customerPhoneMasked: maskedPhone,
        secondAttendeeName: booking.second_attendee_name || null,
        ticketTypeKey: booking.ticket_type_key,
        ticketTypeName: booking.ticket_type_name,
        quantity: Number(booking.quantity),
        unitPrice: Number(booking.unit_price),
        totalAmount: Number(booking.total_amount),
        admitsCount: Number(booking.admits_count || 1),
        selectedPerformers: ticketingDb.safeJsonParse(booking.selected_performers_json, []),
        utrNumber: booking.utr_number || null,
        paymentStatus: booking.payment_status,
        bookingStatus: booking.booking_status,
        rejectionReason: booking.booking_status === 'REJECTED' ? (booking.rejection_reason || 'Payment proof could not be verified.') : null,
        allowResubmit: booking.payment_status === 'REJECTED' && Number(booking.allow_resubmit) === 1,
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
        upiId: tCfg.upiId || '',
        payeeName: tCfg.payeeName || '',
        paymentQrUrl: tCfg.paymentQrUrl || '',
        paymentInstructions: tCfg.paymentInstructions || ''
      } : null,
      ticket: formattedTicket ? { ...formattedTicket, qrCodeDataUrl } : null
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
    if (!validateUtr(cleanUtr)) {
      return res.status(400).json({
        success: false,
        error: 'Please enter a valid UPI Transaction ID / UTR (6–40 alphanumeric characters).'
      });
    }
    if (!req.file) {
      return res.status(400).json({
        success: false,
        error: 'Please upload a valid payment screenshot (JPG, JPEG, PNG, or WebP).'
      });
    }

    const existing = await ticketingDb.getBookingByStatusToken(req.params.token);
    if (!existing || !existing.booking) {
      return res.status(404).json({ success: false, error: 'Booking not found.' });
    }
    if (existing.booking.payment_status !== 'REJECTED' || Number(existing.booking.allow_resubmit) !== 1) {
      return res.status(403).json({
        success: false,
        error: 'Payment proof resubmission is not enabled for this booking.'
      });
    }

    const storedProof = await storageService.savePrivatePaymentProof(req.file, existing.booking.booking_id);
    const updated = await ticketingDb.resubmitBookingProof(req.params.token, {
      utrNumber: cleanUtr,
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

// ─── GET /api/tickets/verify/:token ───────────────────────────────────────────
// Verifies ticket validity without exposing full customer PII or database.
router.get('/verify/:token', async (req, res) => {
  try {
    const ticket = await ticketingDb.verifyTicketToken(req.params.token);
    if (!ticket) {
      return res.status(404).json({
        success: false,
        valid: false,
        status: 'INVALID',
        error: 'Invalid or unknown ticket QR token.'
      });
    }

    const evt = await getEventBySlug(ticket.event_slug);
    const isCouple = ticket.ticket_type_key === 'couple' || Number(ticket.admits_count) >= 2;
    const totalAdmits = Number(ticket.quantity || 1) * Number(ticket.admits_count || (isCouple ? 2 : 1));
    const isValid = ticket.status === 'VALID';

    return res.json({
      success: true,
      valid: isValid,
      status: ticket.status,
      ticket: {
        ticketId: ticket.ticket_id,
        bookingId: ticket.booking_id,
        holderName: ticket.customer_name,
        secondAttendeeName: ticket.second_attendee_name || null,
        ticketTypeName: ticket.ticket_type_name,
        quantity: Number(ticket.quantity || 1),
        admitsCount: totalAdmits,
        isCouplePass: isCouple,
        admitsBadge: isCouple ? `ADMITS 2 ATTENDEES PER PASS (Total: ${totalAdmits})` : `ADMITS ${totalAdmits}`,
        usedAt: ticket.used_at || null,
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
