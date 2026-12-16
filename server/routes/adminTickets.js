/**
 * Offstage Creators — Admin Ticket Sales & Configuration Routes
 * All endpoints protected by requireAdmin middleware.
 */
const express = require('express');
const router = express.Router();
const multer = require('multer');
const { all, getEventBySlug } = require('../db');
const config = require('../config');
const ticketingDb = require('../services/ticketingDb');
const storageService = require('../services/storage');
const ticketGenerator = require('../services/ticketGenerator');
const ticketExport = require('../services/ticketExport');
const emailService = require('../services/email');
const { runExpiredPaymentSweep } = require('../services/ticketingScheduler');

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
  return res.status(401).json({ success: false, error: 'Unauthorized. Admin authentication required.' });
}

router.use(requireAdmin);
router.use((req, res, next) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  next();
});

const qrUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: storageService.MAX_PROOF_BYTES },
  fileFilter: (req, file, cb) => {
    const mime = String(file.mimetype || '').toLowerCase();
    if (storageService.ALLOWED_IMAGE_MIMES.has(mime)) return cb(null, true);
    return cb(new Error('Invalid QR image type. Only JPG, JPEG, PNG, and WebP are allowed.'));
  }
});

// ─── GET /api/admin/tickets/events/:slug/config ───────────────────────────────
router.get('/events/:slug/config', async (req, res) => {
  try {
    const evt = await getEventBySlug(req.params.slug);
    if (!evt) return res.status(404).json({ success: false, error: 'Event not found.' });
    const ticketing = await ticketingDb.getEventTicketingConfig(evt.slug);
    return res.json({ success: true, eventSlug: evt.slug, ticketing });
  } catch (err) {
    console.error('[Admin Tickets] GET config error:', err);
    return res.status(500).json({ success: false, error: 'Failed to load ticketing configuration.' });
  }
});

// ─── PUT /api/admin/tickets/events/:slug/config ───────────────────────────────
router.put('/events/:slug/config', async (req, res) => {
  try {
    const evt = await getEventBySlug(req.params.slug);
    if (!evt) return res.status(404).json({ success: false, error: 'Event not found.' });
    const ticketing = await ticketingDb.upsertEventTicketingConfig(evt.slug, req.body || {});
    return res.json({ success: true, message: 'Ticketing configuration saved.', ticketing });
  } catch (err) {
    console.error('[Admin Tickets] PUT config error:', err);
    return res.status(500).json({ success: false, error: 'Failed to save ticketing configuration.' });
  }
});

// ─── POST /api/admin/tickets/events/:slug/upload-qr ───────────────────────────
router.post('/events/:slug/upload-qr', qrUpload.single('file'), async (req, res) => {
  try {
    const evt = await getEventBySlug(req.params.slug);
    if (!evt) return res.status(404).json({ success: false, error: 'Event not found.' });
    if (!req.file) return res.status(400).json({ success: false, error: 'QR image file is required.' });
    const saved = await storageService.savePublicEventQr(req.file, evt.slug);
    return res.json({ success: true, ...saved });
  } catch (err) {
    console.error('[Admin Tickets] QR upload error:', err);
    return res.status(err.status || 500).json({ success: false, error: err.message || 'Failed to upload QR.' });
  }
});

// ─── GET /api/admin/tickets/bookings ──────────────────────────────────────────
router.get('/bookings', async (req, res) => {
  try {
    await runExpiredPaymentSweep().catch(() => {});

    const {
      eventId,
      eventSlug,
      ticketType = 'ALL',
      paymentStatus = 'ALL',
      search = '',
      dateFrom = '',
      dateTo = '',
      page = 1,
      limit = 25
    } = req.query;

    const result = await ticketingDb.listBookingsAdmin({
      eventSlug: eventSlug || eventId || '',
      ticketType,
      paymentStatus,
      search,
      dateFrom,
      dateTo,
      page,
      limit
    });

    const events = await all(`SELECT slug, name, title FROM events`);
    const eventMap = {};
    (events || []).forEach(e => { eventMap[e.slug] = e.name || e.title || e.slug; });

    const formattedBookings = result.bookings.map(b => {
      const serials = Array.isArray(b.ticketSerialNumbers) ? b.ticketSerialNumbers : [];
      return {
        bookingId: b.booking_id,
        registrationId: b.booking_id,
        statusToken: b.status_token,
        eventSlug: b.event_slug,
        eventName: eventMap[b.event_slug] || b.event_slug,
        customerName: b.customer_name,
        customerPhone: b.customer_phone,
        customerEmail: b.customer_email,
        city: b.city || '',
        instagram: b.instagram || '',
        secondAttendeeName: b.second_attendee_name || null,
        ticketTypeKey: b.ticket_type_key,
        ticketTypeName: b.ticket_type_name,
        unitPrice: Number(b.unit_price || 0),
        quantity: Number(b.quantity || 1),
        totalAmount: Number(b.total_amount || 0),
        amountSubmitted: Number(b.amount_submitted || b.total_amount || 0),
        admitsCount: Number(b.admits_count || 1),
        performerSelectionMode: b.performer_selection_mode,
        selectedPerformers: b.selectedPerformers,
        utrNumber: b.utr_number || '',
        hasScreenshot: Boolean(b.payment_screenshot_ref),
        screenshotMime: b.payment_screenshot_mime || null,
        paymentStatus: b.payment_status,
        bookingStatus: b.booking_status,
        paymentDeadline: b.payment_deadline || null,
        paymentSubmittedAt: b.payment_submitted_at || null,
        expiredAt: b.expired_at || null,
        reminderSentAt: b.reminder_sent_at || null,
        rejectionReason: b.rejection_reason || null,
        allowResubmit: Number(b.allow_resubmit) === 1,
        approvedAt: b.approved_at || null,
        approvedBy: b.approved_by || null,
        rejectedAt: b.rejected_at || null,
        ticketId: serials.join(', ') || b.issuedTicket?.ticket_id || null,
        ticketSerials: serials,
        ticketStatus: b.issuedTicket?.status || null,
        createdAt: b.created_at,
        updatedAt: b.updated_at
      };
    });

    return res.json({
      success: true,
      stats: result.stats,
      bookings: formattedBookings,
      pagination: result.pagination
    });
  } catch (err) {
    console.error('[Admin Tickets] List bookings error:', err);
    return res.status(500).json({ success: false, error: 'Failed to load ticket bookings.' });
  }
});

// ─── GET /api/admin/tickets/bookings/export & .xlsx ───────────────────────────
router.get(['/bookings/export', '/bookings/export.xlsx'], async (req, res) => {
  try {
    const {
      eventId,
      eventSlug,
      ticketType = 'ALL',
      paymentStatus = 'ALL',
      search = '',
      dateFrom = '',
      dateTo = ''
    } = req.query;
    const format = (req.query.format || (req.path.endsWith('.xlsx') ? 'xlsx' : 'csv')).toLowerCase();

    const result = await ticketingDb.listBookingsAdmin({
      eventSlug: eventSlug || eventId || '',
      ticketType,
      paymentStatus,
      search,
      dateFrom,
      dateTo,
      page: 1,
      limit: 10000
    });

    const events = await all(`SELECT slug, name, title FROM events`);
    const eventMap = {};
    (events || []).forEach(e => { eventMap[e.slug] = e.name || e.title || e.slug; });

    const host = req.get('host') || 'offstagecreators.in';
    const protocol = req.protocol || 'https';
    const baseUrl = `${protocol}://${host}`;
    const dateStr = new Date().toISOString().slice(0, 10);

    if (format === 'xlsx') {
      const buf = await ticketExport.generateTicketBookingsXlsx(result.allFiltered, eventMap, baseUrl);
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="ticket_bookings_${dateStr}.xlsx"`);
      return res.send(buf);
    }

    const csv = ticketExport.generateTicketBookingsCsv(result.allFiltered, eventMap, baseUrl);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="ticket_bookings_${dateStr}.csv"`);
    return res.send(csv);
  } catch (err) {
    console.error('[Admin Tickets] Export error:', err);
    return res.status(500).json({ success: false, error: 'Failed to export ticket bookings.' });
  }
});

// ─── GET /api/admin/tickets/bookings/:bookingId ───────────────────────────────
router.get('/bookings/:bookingId', async (req, res) => {
  try {
    const found = await ticketingDb.getBookingByIdAdmin(req.params.bookingId);
    if (!found || !found.booking) {
      return res.status(404).json({ success: false, error: 'Booking not found.' });
    }
    const { booking, tickets = [] } = found;
    const evt = await getEventBySlug(booking.event_slug);
    const formattedTickets = [];
    for (const tk of tickets) {
      formattedTickets.push({
        ...ticketGenerator.formatDigitalTicket(tk, evt || {}, booking),
        qrCodeDataUrl: await ticketGenerator.generateTicketQrDataUrl(tk.validation_token)
      });
    }

    return res.json({
      success: true,
      booking: {
        bookingId: booking.booking_id,
        registrationId: booking.booking_id,
        statusToken: booking.status_token,
        eventSlug: booking.event_slug,
        eventName: evt ? (evt.name || evt.title) : booking.event_slug,
        customerName: booking.customer_name,
        customerPhone: booking.customer_phone,
        customerEmail: booking.customer_email,
        city: booking.city || '',
        instagram: booking.instagram || '',
        secondAttendeeName: booking.second_attendee_name || null,
        ticketTypeKey: booking.ticket_type_key,
        ticketTypeName: booking.ticket_type_name,
        unitPrice: Number(booking.unit_price || 0),
        quantity: Number(booking.quantity || 1),
        amountExpected: Number(booking.total_amount || 0),
        amountSubmitted: Number(booking.amount_submitted || booking.total_amount || 0),
        admitsCount: Number(booking.admits_count || 1),
        performerSelectionMode: booking.performer_selection_mode,
        selectedPerformers: ticketingDb.safeJsonParse(booking.selected_performers_json, []),
        utrNumber: booking.utr_number || '',
        hasScreenshot: Boolean(booking.payment_screenshot_ref),
        screenshotMime: booking.payment_screenshot_mime || null,
        screenshotApiUrl: booking.payment_screenshot_ref ? `/api/admin/tickets/bookings/${encodeURIComponent(booking.booking_id)}/screenshot` : null,
        pdfApiUrl: formattedTickets.length > 0 ? `/api/admin/tickets/bookings/${encodeURIComponent(booking.booking_id)}/pdf` : null,
        paymentStatus: booking.payment_status,
        bookingStatus: booking.booking_status,
        paymentDeadline: booking.payment_deadline || null,
        paymentSubmittedAt: booking.payment_submitted_at || null,
        expiredAt: booking.expired_at || null,
        reminderSentAt: booking.reminder_sent_at || null,
        rejectionReason: booking.rejection_reason || null,
        allowResubmit: Number(booking.allow_resubmit) === 1,
        approvedAt: booking.approved_at || null,
        approvedBy: booking.approved_by || null,
        rejectedAt: booking.rejected_at || null,
        rejectedBy: booking.rejected_by || null,
        bookingEmailSentAt: booking.booking_email_sent_at || null,
        approvalEmailSentAt: booking.approval_email_sent_at || null,
        ticketEmailSentAt: booking.ticket_email_sent_at || null,
        rejectionEmailSentAt: booking.rejection_email_sent_at || null,
        lastEmailError: booking.last_email_error || null,
        createdAt: booking.created_at,
        updatedAt: booking.updated_at
      },
      ticket: formattedTickets[0] || null,
      tickets: formattedTickets
    });
  } catch (err) {
    console.error('[Admin Tickets] Detail error:', err);
    return res.status(500).json({ success: false, error: 'Failed to load booking details.' });
  }
});

// ─── GET /api/admin/tickets/bookings/:bookingId/screenshot ────────────────────
// Strictly admin-authenticated screenshot retrieval. Never exposed publicly.
router.get('/bookings/:bookingId/screenshot', async (req, res) => {
  try {
    const found = await ticketingDb.getBookingByIdAdmin(req.params.bookingId);
    if (!found || !found.booking || !found.booking.payment_screenshot_ref) {
      return res.status(404).send('Payment screenshot not found.');
    }
    const media = await storageService.readPrivatePaymentProof(
      found.booking.payment_screenshot_ref,
      found.booking.payment_screenshot_mime
    );
    if (!media) {
      return res.status(404).send('Stored screenshot file could not be retrieved.');
    }
    res.setHeader('Content-Type', media.mimeType);
    res.setHeader('Content-Disposition', 'inline');
    res.setHeader('Cache-Control', 'private, no-store');
    return res.send(media.buffer);
  } catch (err) {
    console.error('[Admin Tickets] Screenshot fetch error:', err);
    return res.status(500).send('Failed to retrieve payment screenshot.');
  }
});

// ─── GET /api/admin/tickets/bookings/:bookingId/pdf ───────────────────────────
router.get('/bookings/:bookingId/pdf', async (req, res) => {
  try {
    const found = await ticketingDb.getBookingByIdAdmin(req.params.bookingId);
    if (!found || !found.booking || !found.tickets || found.tickets.length === 0) {
      return res.status(404).send('Issued tickets not found for this booking.');
    }
    const evt = await getEventBySlug(found.booking.event_slug);
    const pdfBuf = await ticketGenerator.generateTicketPdfBuffer({
      tickets: found.tickets,
      booking: found.booking,
      event: evt || {}
    });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="Offstage-Ticket-${found.booking.booking_id}.pdf"`);
    res.setHeader('Cache-Control', 'private, no-store');
    return res.send(pdfBuf);
  } catch (err) {
    console.error('[Admin Tickets] PDF fetch error:', err);
    return res.status(500).send('Failed to generate ticket PDF.');
  }
});

// ─── POST /api/admin/tickets/bookings/:bookingId/reopen ───────────────────────
router.post('/bookings/:bookingId/reopen', async (req, res) => {
  try {
    const adminEmail = req.session?.adminEmail || 'admin';
    const extensionMinutes = Number(req.body?.extensionMinutes || 30);
    const updated = await ticketingDb.reopenExpiredBooking(req.params.bookingId, {
      extensionMinutes,
      adminEmail
    });
    return res.json({
      success: true,
      message: `Registration ${updated.booking_id} reopened for ${extensionMinutes} minutes (status: AWAITING_PAYMENT).`,
      booking: {
        bookingId: updated.booking_id,
        paymentStatus: updated.payment_status,
        bookingStatus: updated.booking_status,
        paymentDeadline: updated.payment_deadline
      }
    });
  } catch (err) {
    return res.status(err.status || 500).json({ success: false, error: err.message || 'Failed to reopen registration.' });
  }
});

// ─── POST /api/admin/tickets/bookings/:bookingId/approve ──────────────────────
router.post('/bookings/:bookingId/approve', async (req, res) => {
  try {
    const adminEmail = req.session?.adminEmail || 'admin';
    const result = await ticketingDb.approveTicketBooking(req.params.bookingId, adminEmail);
    const { booking, ticket, tickets = [ticket], capacityReached } = result;
    const evt = await getEventBySlug(booking.event_slug);

    // Generate QR codes + downloadable PDF & send emails idempotently (once per ticket/booking)
    let approvalEmailSent = false;
    let ticketEmailSent = false;
    let qrDataUrl = null;
    const formattedTickets = [];

    for (const tk of tickets) {
      const qDataUrl = await ticketGenerator.generateTicketQrDataUrl(tk.validation_token);
      if (!qrDataUrl) qrDataUrl = qDataUrl;
      formattedTickets.push({
        ...ticketGenerator.formatDigitalTicket(tk, evt || {}, booking),
        qrCodeDataUrl: qDataUrl
      });
    }

    try {
      const qrBuffer = await ticketGenerator.generateTicketQrBuffer(ticket.validation_token);
      const pdfBuffer = await ticketGenerator.generateTicketPdfBuffer({ tickets, booking, event: evt || {} });

      if (!booking.approval_email_sent_at) {
        await emailService.sendTicketPaymentApprovedEmail({ booking, ticket, event: evt || {} });
        approvalEmailSent = true;
        await ticketingDb.updateBookingEmailTimestamps(booking.booking_id, {
          approval_email_sent_at: new Date().toISOString()
        });
      }

      if (!booking.ticket_email_sent_at) {
        await emailService.sendDigitalTicketIssuedEmail({ booking, ticket, tickets, event: evt || {}, qrBuffer, pdfBuffer });
        ticketEmailSent = true;
        await ticketingDb.updateBookingEmailTimestamps(booking.booking_id, {
          ticket_email_sent_at: new Date().toISOString()
        });
      }
    } catch (mailErr) {
      console.warn('[Admin Tickets] Approval/ticket email failed (booking & ticket preserved):', mailErr.message);
      await ticketingDb.updateBookingEmailTimestamps(booking.booking_id, {
        last_email_error: mailErr.message
      });
    }

    const serialsText = tickets.map(t => t.ticket_id).join(', ');
    return res.json({
      success: true,
      message: `Booking ${booking.booking_id} approved! Ticket(s) ${serialsText} issued and emailed.`,
      capacityReached,
      approvalEmailSent,
      ticketEmailSent,
      booking: {
        bookingId: booking.booking_id,
        paymentStatus: booking.payment_status,
        bookingStatus: booking.booking_status,
        approvedAt: booking.approved_at
      },
      ticket: formattedTickets[0] || null,
      tickets: formattedTickets
    });
  } catch (err) {
    console.error('[Admin Tickets] Approve error:', err);
    return res.status(err.status || 500).json({
      success: false,
      code: err.code || undefined,
      error: err.message || 'Failed to approve payment.'
    });
  }
});

// ─── POST /api/admin/tickets/bookings/:bookingId/reject ───────────────────────
router.post('/bookings/:bookingId/reject', async (req, res) => {
  try {
    const reason = String(req.body?.reason || '').trim();
    const allowResubmit = Boolean(req.body?.allowResubmit);
    const adminEmail = req.session?.adminEmail || 'admin';

    if (!reason || reason.length < 3) {
      return res.status(400).json({ success: false, error: 'Please provide a rejection reason (minimum 3 characters).' });
    }

    const booking = await ticketingDb.rejectTicketBooking(req.params.bookingId, {
      reason,
      allowResubmit,
      adminEmail
    });
    const evt = await getEventBySlug(booking.event_slug);

    let emailSent = false;
    try {
      await emailService.sendTicketPaymentRejectedEmail({
        booking,
        event: evt || {},
        reason,
        allowResubmit
      });
      emailSent = true;
      await ticketingDb.updateBookingEmailTimestamps(booking.booking_id, {
        rejection_email_sent_at: new Date().toISOString()
      });
    } catch (mailErr) {
      console.warn('[Admin Tickets] Rejection email failed (booking status preserved):', mailErr.message);
      await ticketingDb.updateBookingEmailTimestamps(booking.booking_id, {
        last_email_error: mailErr.message
      });
    }

    return res.json({
      success: true,
      message: `Booking ${booking.booking_id} rejected.`,
      emailSent,
      booking: {
        bookingId: booking.booking_id,
        paymentStatus: booking.payment_status,
        bookingStatus: booking.booking_status,
        rejectionReason: booking.rejection_reason,
        allowResubmit: Number(booking.allow_resubmit) === 1
      }
    });
  } catch (err) {
    console.error('[Admin Tickets] Reject error:', err);
    return res.status(err.status || 500).json({
      success: false,
      error: err.message || 'Failed to reject booking.'
    });
  }
});

// ─── POST /api/admin/tickets/bookings/:bookingId/resend-email ─────────────────
router.post('/bookings/:bookingId/resend-email', async (req, res) => {
  try {
    const found = await ticketingDb.getBookingByIdAdmin(req.params.bookingId);
    if (!found || !found.booking) {
      return res.status(404).json({ success: false, error: 'Booking not found.' });
    }
    const { booking, ticket, tickets = [] } = found;
    const evt = await getEventBySlug(booking.event_slug);

    if (ticketingDb.isApprovedStatus(booking.payment_status, booking.booking_status) && ticket) {
      const qrBuffer = await ticketGenerator.generateTicketQrBuffer(ticket.validation_token);
      const pdfBuffer = await ticketGenerator.generateTicketPdfBuffer({ tickets, booking, event: evt || {} });
      await emailService.sendDigitalTicketIssuedEmail({ booking, ticket, tickets, event: evt || {}, qrBuffer, pdfBuffer });
      await ticketingDb.updateBookingEmailTimestamps(booking.booking_id, {
        ticket_email_sent_at: new Date().toISOString()
      });
      return res.json({ success: true, message: `Digital ticket & PDF resent to ${booking.customer_email}.` });
    }

    if (ticketingDb.isRejectedStatus(booking.payment_status, booking.booking_status)) {
      await emailService.sendTicketPaymentRejectedEmail({
        booking,
        event: evt || {},
        reason: booking.rejection_reason || '',
        allowResubmit: Number(booking.allow_resubmit) === 1
      });
      return res.json({ success: true, message: `Rejection update email resent to ${booking.customer_email}.` });
    }

    if (String(booking.payment_status || '').toUpperCase() === 'PAYMENT_EXPIRED') {
      await emailService.sendTicketPaymentExpiredReminderEmail({ booking, event: evt || {} });
      return res.json({ success: true, message: `Payment expiration reminder resent to ${booking.customer_email}.` });
    }

    await emailService.sendTicketBookingReceivedEmail({ booking, event: evt || {} });
    await ticketingDb.updateBookingEmailTimestamps(booking.booking_id, {
      booking_email_sent_at: new Date().toISOString()
    });
    return res.json({ success: true, message: `Booking confirmation email resent to ${booking.customer_email}.` });
  } catch (err) {
    console.error('[Admin Tickets] Resend email error:', err);
    return res.status(500).json({ success: false, error: err.message || 'Failed to resend email.' });
  }
});

// ─── POST /api/admin/tickets/expire-sweep ────────────────────────────────────
router.post('/expire-sweep', async (req, res) => {
  try {
    const result = await runExpiredPaymentSweep({
      force: true,
      nowOverride: req.body?.nowOverride || null
    });
    return res.json({
      success: true,
      expiredCount: result.expiredCount || 0,
      remindersDispatched: result.remindersDispatched || 0
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Expiration sweep failed.' });
  }
});

// ─── POST /api/admin/tickets/verify/:token/checkin ────────────────────────────
router.post('/verify/:token/checkin', async (req, res) => {
  try {
    const actor = req.session?.adminEmail || 'admin';
    const ticket = await ticketingDb.checkinTicketToken(req.params.token, actor);
    return res.json({
      success: true,
      message: `Ticket ${ticket.ticket_id} checked in successfully.`,
      ticket: ticketGenerator.formatDigitalTicket(ticket)
    });
  } catch (err) {
    return res.status(err.status || 500).json({ success: false, error: err.message || 'Check-in failed.' });
  }
});

module.exports = router;
