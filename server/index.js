/**
 * Offstage Creators — Express Server Entry Point
 */
require('dotenv').config();

const express = require('express');
const path = require('path');
const cors = require('cors');
const session = require('express-session');
const rateLimit = require('express-rate-limit');
const config = require('./config');

// ─── Routers ──────────────────────────────────────────────────────────────────
const registrationsRouter = require('./routes/registrations');
const otpRouter = require('./routes/otp');
const paymentsRouter = require('./routes/payments');
const scannerRouter = require('./routes/scanner');
const certificateRouter = require('./routes/certificate');
const adminRouter = require('./routes/admin');
const emailRouter = require('./routes/email');
const galleryRouter = require('./routes/gallery');
const eventsRouter = require('./routes/events');
const adminEventsRouter = require('./routes/adminEvents');
const ticketsRouter = require('./routes/tickets');
const adminTicketsRouter = require('./routes/adminTickets');
const { router: authRouter } = require('./routes/auth');
const userRouter = require('./routes/user');

// Load meet router conditionally (may not exist in all deployments)
let meetRouter;
try {
  meetRouter = require('./routes/meet');
} catch (_) {
  meetRouter = null;
}

const app = express();

// ─── Trust Proxy (required for Vercel / rate limiting to work correctly) ──────
app.set('trust proxy', 1);

// ─── CORS ─────────────────────────────────────────────────────────────────────
const allowedOrigins = [
  'https://offstagecreators.in',
  'https://www.offstagecreators.in',
  config.APP_URL
].filter(Boolean).map(u => String(u).trim().replace(/\/+$/, ''));

app.use(cors({
  origin: (origin, callback) => {
    if (!origin) return callback(null, true);
    const cleanOrigin = String(origin).trim().replace(/[\r\n]/g, '').replace(/\/+$/, '');
    if (
      allowedOrigins.includes(cleanOrigin) ||
      cleanOrigin.endsWith('.offstagecreators.in') ||
      cleanOrigin.includes('localhost') ||
      cleanOrigin.includes('127.0.0.1')
    ) {
      return callback(null, cleanOrigin);
    }
    return callback(null, true);
  },
  credentials: true
}));

// ─── Body Parsing ─────────────────────────────────────────────────────────────
app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ extended: true, limit: '25mb' }));

// ─── Session ──────────────────────────────────────────────────────────────────
const isProd = config.NODE_ENV === 'production';
app.use(session({
  secret: config.SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    secure: isProd,          // HTTPS only in production
    sameSite: 'lax',
    maxAge: 8 * 60 * 60 * 1000  // 8 hours
  },
  name: 'oc.sid'
}));

// ─── Rate Limiting ────────────────────────────────────────────────────────────
// Rate limiters (relaxed in development & test modes)
const isDevOrTest = process.env.NODE_ENV === 'test' || process.env.NODE_ENV === 'development' || !process.env.NODE_ENV;
const otpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: isDevOrTest ? 2000 : 10,
  message: { success: false, error: 'Too many OTP requests. Please wait 15 minutes.' },
  standardHeaders: true,
  legacyHeaders: false
});

const registrationLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: isDevOrTest ? 2000 : 20,
  message: { success: false, error: 'Too many registration attempts. Please try again later.' },
  standardHeaders: true,
  legacyHeaders: false
});

const adminLoginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: isDevOrTest ? 2000 : 10,
  message: { success: false, error: 'Too many login attempts. Please wait 15 minutes.' },
  standardHeaders: true,
  legacyHeaders: false
});

const ticketBookingLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: isDevOrTest ? 2000 : 20,
  message: { success: false, error: 'Too many ticket booking attempts. Please try again later.' },
  standardHeaders: true,
  legacyHeaders: false
});

const ticketVerifyLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: isDevOrTest ? 2000 : 60,
  message: { success: false, error: 'Too many verification requests. Please wait a moment.' },
  standardHeaders: true,
  legacyHeaders: false
});

// ─── Static Files ─────────────────────────────────────────────────────────────
const publicDir = path.join(__dirname, '..', 'public');
app.use(express.static(publicDir, { index: false }));
app.use('/assets', express.static(path.join(publicDir, 'assets')));

// Vercel Analytics stub for local dev
app.get(['/_vercel/insights/script.js', '/_vercel/speed-insights/script.js'], (req, res) => {
  res.type('application/javascript').send('/* [local dev] Vercel Analytics stub */');
});

// Uploaded screenshots
const isVercel = Boolean(process.env.VERCEL || process.env.NOW_REGION);
const uploadsDir = isVercel ? path.join('/tmp', 'uploads') : path.join(__dirname, '..', 'uploads');
app.use('/uploads', express.static(uploadsDir));

// ─── API Routes ───────────────────────────────────────────────────────────────
app.use('/api/registrations', registrationLimiter, registrationsRouter);
app.use('/api/otp', otpLimiter, otpRouter);
app.use('/api/auth', authRouter);
app.use('/api/user', userRouter);
app.use('/api/payments', paymentsRouter);
app.use('/api/scanner', scannerRouter);
app.use('/api/certificate', certificateRouter);
app.use('/api/admin/login', adminLoginLimiter);  // rate limit login specifically
app.use('/api/admin', adminRouter);
app.use('/api/admin/events', adminEventsRouter);
app.use('/api/admin/tickets', adminTicketsRouter);
app.use('/api/tickets/bookings', ticketBookingLimiter);
app.post('/api/tickets/registrations', ticketBookingLimiter);
app.use('/api/tickets/verify', ticketVerifyLimiter);
app.use('/api/tickets', ticketsRouter);

// Scheduled Cron Endpoint: 30-Minute Unpaid Registration Expiration & Single Reminder
app.all('/api/cron/process-expired-payments', async (req, res) => {
  try {
    const cronSecret = (process.env.CRON_SECRET || '').trim();
    const authHeader = String(req.headers.authorization || '').trim();
    const cronHeader = String(req.headers['x-cron-secret'] || '').trim();
    const adminSecretHdr = String(req.headers['x-admin-secret'] || '').trim();
    const adminPwdHdr = String(req.headers['x-admin-password'] || '').trim();
    const isAdminAuth =
      (req.session && req.session.adminAuthenticated) ||
      (config.ADMIN_SECRET && adminSecretHdr === String(config.ADMIN_SECRET).trim()) ||
      (config.ADMIN_PASSWORD && (adminSecretHdr === String(config.ADMIN_PASSWORD).trim() || adminPwdHdr === String(config.ADMIN_PASSWORD).trim()));
    const isCronAuth = Boolean(cronSecret) && (
      authHeader === `Bearer ${cronSecret}` ||
      cronHeader === cronSecret
    );

    if (!isCronAuth && !isAdminAuth) {
      return res.status(401).json({ success: false, error: 'Unauthorized cron trigger.' });
    }

    const { runExpiredPaymentSweep } = require('./services/ticketingScheduler');
    const result = await runExpiredPaymentSweep({
      force: true,
      nowOverride: isAdminAuth ? (req.body?.nowOverride || req.query?.nowOverride || null) : null
    });

    return res.json({
      success: true,
      expiredCount: result.expiredCount || 0,
      remindersDispatched: result.remindersDispatched || 0
    });
  } catch (err) {
    console.error('[Cron] Expiration sweep error:', err);
    return res.status(500).json({ success: false, error: 'Cron expiration sweep failed.' });
  }
});
app.use('/api/events', eventsRouter);
app.use('/api/email', emailRouter);
app.use('/api/gallery', galleryRouter);
app.use('/api/admin/gallery', galleryRouter);
if (meetRouter) app.use('/api/admin/meet', meetRouter);

// Public config endpoint (dynamically loaded from database with fallback)
app.get('/api/config', async (req, res) => {
  let registrationStatus = 'CLOSED';
  let activeEvent = null;
  try {
    const { getSetting, getActiveEvent } = require('./db');
    activeEvent = await getActiveEvent();
    const settingStatus = await getSetting('registration_status', null);
    if (settingStatus) {
      registrationStatus = settingStatus;
    } else if (activeEvent) {
      registrationStatus = (activeEvent.reg_enabled && activeEvent.status === 'registration_open') ? 'OPEN' : 'CLOSED';
    }
  } catch (_) {}

  const eventObj = activeEvent || config.EVENT;
  const isCompleted = activeEvent ? (activeEvent.status === 'event_completed') : true;

  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.json({
    success: true,
    event: {
      id: eventObj.slug || eventObj.id || 'online-open-mic-2026',
      slug: eventObj.slug || eventObj.id || 'online-open-mic-2026',
      title: eventObj.title || 'Online Open Mic',
      name: eventObj.name || eventObj.title || 'Online Open Mic 2026',
      date: eventObj.event_date || eventObj.date || '23 September',
      time: eventObj.start_time ? (eventObj.end_time ? `${eventObj.start_time} – ${eventObj.end_time}` : eventObj.start_time) : (eventObj.time || '7:30 PM IST'),
      venue: eventObj.venue_name || eventObj.venue || 'Online (Google Meet)',
      fee: Number(eventObj.fee !== undefined ? eventObj.fee : (config.OPEN_MIC_FEE_INR || 79)),
      voice: eventObj.subtitle || config.EVENT.voice || 'Tomboy',
      tagline: eventObj.description || config.EVENT.tagline || 'ek lafz. ek awaaz. aur ek shaam.',
      posterUrl: eventObj.poster_url || '/assets/event-poster.png',
      status: eventObj.status || 'event_completed'
    },
    delhiEvent: config.DELHI_EVENT,
    upi: {
      upiId: eventObj.upi_id || config.UPI.upiId,
      payeeName: eventObj.payee_name || config.UPI.payeeName,
      qrAssetPath: eventObj.qr_asset_path || config.UPI.qrAssetPath,
      amount: Number(eventObj.fee !== undefined ? eventObj.fee : (config.UPI.amount || 79))
    },
    fee: Number(eventObj.fee !== undefined ? eventObj.fee : (config.OPEN_MIC_FEE_INR || 79)),
    amount: Number(eventObj.fee !== undefined ? eventObj.fee : (config.OPEN_MIC_FEE_INR || 79)),
    eventSlug: eventObj.slug || eventObj.id || 'online-open-mic-2026',
    eventFee: Number(eventObj.fee !== undefined ? eventObj.fee : (config.OPEN_MIC_FEE_INR || 79)),
    registrationStatus,
    registrationOpen: registrationStatus === 'OPEN',
    eventCompleted: isCompleted
  });
});

// ─── Frontend HTML Routes & SSR Hydration ─────────────────────────────────────
const fs = require('fs');
const { getActiveEvent, getEventBySlug } = require('./db');
const { formatEventPublic, attachTicketingPublic } = require('./routes/events');

async function sendHydratedHtml(filePath, req, res, targetSlug = null) {
  try {
    let html = fs.readFileSync(filePath, 'utf8');
    let evt = null;
    const slug = targetSlug || req.query.event || null;
    if (slug) {
      evt = await getEventBySlug(slug);
    }
    if (!evt) {
      evt = await getActiveEvent();
    }
    if (evt) {
      const publicEvt = await attachTicketingPublic(formatEventPublic(evt));
      const safeJson = JSON.stringify(publicEvt).replace(/</g, '\\u003c');
      const injection = `<script id="__INITIAL_EVENT__">window.__INITIAL_EVENT__ = ${safeJson};</script>`;
      html = html.replace('</head>', `${injection}\n</head>`);
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    return res.send(html);
  } catch (_) {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    return res.sendFile(filePath);
  }
}

function sendNoCacheFile(filePath, res) {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  return res.sendFile(filePath);
}

app.get('/', (req, res) => sendHydratedHtml(path.join(publicDir, 'index.html'), req, res));
app.get(['/events', '/all-events'], (req, res) => sendNoCacheFile(path.join(publicDir, 'events.html'), res));
app.get(['/register', '/registration'], (req, res) => sendHydratedHtml(path.join(publicDir, 'register.html'), req, res));
app.get('/registration/:id', (req, res) => sendNoCacheFile(path.join(publicDir, 'registration.html'), res));
app.get(['/registration/success', '/success'], (req, res) => sendNoCacheFile(path.join(publicDir, 'success.html'), res));
app.get('/certificate', (req, res) => sendNoCacheFile(path.join(publicDir, 'certificate.html'), res));
app.get(['/gallery', '/event-gallery'], (req, res) => sendNoCacheFile(path.join(publicDir, 'gallery.html'), res));
app.get('/scanner', (req, res) => sendNoCacheFile(path.join(publicDir, 'scanner.html'), res));
app.get(['/account', '/login', '/signup', '/reset-password'], (req, res) => sendNoCacheFile(path.join(publicDir, 'account.html'), res));
app.get('/admin', (req, res) => sendNoCacheFile(path.join(publicDir, 'admin.html'), res));
app.get('/book', (req, res) => sendHydratedHtml(path.join(publicDir, 'book.html'), req, res));
app.get('/payment/:token', (req, res) => sendNoCacheFile(path.join(publicDir, 'payment.html'), res));
app.get('/booking-status/:token', (req, res) => sendNoCacheFile(path.join(publicDir, 'booking-status.html'), res));
app.get(['/verify/:token', '/ticket/verify/:token', '/verify-ticket'], (req, res) => sendNoCacheFile(path.join(publicDir, 'ticket.html'), res));

// ─── Scalable Event-Specific URLs (Requirement 4) ─────────────────────────────
app.get('/event/:slug', (req, res) => sendHydratedHtml(path.join(publicDir, 'index.html'), req, res, req.params.slug));
app.get('/event/:slug/register', (req, res) => sendHydratedHtml(path.join(publicDir, 'register.html'), req, res, req.params.slug));
app.get('/event/:slug/book', (req, res) => sendHydratedHtml(path.join(publicDir, 'book.html'), req, res, req.params.slug));
app.get('/event/:slug/gallery', (req, res) => res.sendFile(path.join(publicDir, 'gallery.html')));
app.get('/event/:slug/certificate', (req, res) => res.sendFile(path.join(publicDir, 'certificate.html')));

// Fallback — serve index.html
app.get('*', (req, res) => sendHydratedHtml(path.join(publicDir, 'index.html'), req, res));

// ─── Error Handling ───────────────────────────────────────────────────────────
app.use((err, req, res, next) => {
  console.error('[Server] Unhandled error:', err);
  const status = err.status || err.statusCode || 500;
  if (err.type === 'entity.too.large' || status === 413) {
    return res.status(413).json({
      success: false,
      error: 'Request payload is too large. Please upload smaller or compressed media under 2MB.'
    });
  }
  res.status(status).json({ success: false, error: err.message || 'Internal server error.' });
});

// ─── Start ────────────────────────────────────────────────────────────────────
if (!isVercel && require.main === module) {
  const { runExpiredPaymentSweep } = require('./services/ticketingScheduler');
  setInterval(() => {
    runExpiredPaymentSweep({ force: true }).catch(err => console.warn('[Scheduler] Ticketing sweep error:', err.message));
  }, 60 * 1000).unref();

  app.listen(config.PORT, () => {
    console.log('═══════════════════════════════════════════════════════');
    console.log(`  ✦ OFFSTAGE CREATORS PLATFORM ✦`);
    console.log(`  URL:         http://localhost:${config.PORT}`);
    console.log(`  Environment: ${config.NODE_ENV}`);
    console.log(`  Register:    http://localhost:${config.PORT}/register`);
    console.log(`  Admin:       http://localhost:${config.PORT}/admin`);
    console.log('═══════════════════════════════════════════════════════');
  });
}

module.exports = app;
