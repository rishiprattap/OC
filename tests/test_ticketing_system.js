/**
 * Offstage Creators — Comprehensive Event Ticketing System Test Suite
 * Covers all 20 requirements: config, disabled events, price/capacity edits,
 * single & couple passes, performers, private screenshot upload & security,
 * UTR validation, approval/rejection/resubmission, emails, QR verification,
 * duplicate approval protection, oversell prevention, concurrent bookings,
 * exports, and responsive HTML UI pages.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const config = require('../server/config');
const app = require('../server/index');
const { pool, getLocalStore, saveLocalStore } = require('../server/db');

const PORT = config.PORT || 3000;
const ADMIN_SECRET = process.env.ADMIN_SECRET || config.ADMIN_SECRET || 'R!SHI88';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || config.ADMIN_PASSWORD || 'R!SHI88_Admin';

// Valid minimal PNG header (>12 bytes) for magic-byte upload validation
const VALID_PNG_BUF = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01
]);

function buildMultipart(fields = {}, files = []) {
  const boundary = '----OffstageTicketingBoundary' + Math.random().toString(36).substring(2);
  const chunks = [];
  for (const [key, val] of Object.entries(fields)) {
    if (val === undefined || val === null) continue;
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${val}\r\n`));
  }
  for (const file of files) {
    chunks.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${file.fieldname || 'screenshot'}"; filename="${file.filename}"\r\nContent-Type: ${file.mimetype}\r\n\r\n`
    ));
    chunks.push(Buffer.isBuffer(file.content) ? file.content : Buffer.from(file.content));
    chunks.push(Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return {
    body: Buffer.concat(chunks),
    contentType: `multipart/form-data; boundary=${boundary}`
  };
}

function request(options, data = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const isBuffer = Buffer.isBuffer(data);
    const isJson = data && !isBuffer && typeof data === 'object';
    const payload = isJson ? JSON.stringify(data) : data;

    const reqHeaders = { ...headers };
    if (isJson) {
      reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    } else if (isBuffer) {
      reqHeaders['Content-Length'] = payload.length;
    }

    const req = http.request({
      hostname: 'localhost',
      port: PORT,
      method: options.method || 'GET',
      path: options.path || '/',
      headers: reqHeaders
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        const raw = buf.toString('utf8');
        let json = null;
        try { json = JSON.parse(raw); } catch (_) {}
        resolve({ status: res.statusCode, headers: res.headers, json, raw, buffer: buf });
      });
    });

    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function runTicketingTests() {
  let passed = 0;
  let failed = 0;
  const assert = (cond, msg) => {
    if (cond) {
      passed++;
      console.log(`  ✓ PASS: ${msg}`);
    } else {
      failed++;
      console.error(`  ✗ FAIL: ${msg}`);
    }
  };

  let serverInstance = null;
  const testPrefix = `tkt-test-${Date.now()}`;
  const enabledSlug = `${testPrefix}-enabled`;
  const disabledSlug = `${testPrefix}-disabled`;
  const concurSlug = `${testPrefix}-concur`;

  await new Promise((resolve) => {
    const probe = http.request({ hostname: 'localhost', port: PORT, path: '/api/config', method: 'GET' }, () => resolve(false));
    probe.on('error', () => {
      serverInstance = app.listen(PORT, () => resolve(true));
    });
    probe.end();
  });

  const adminHeaders = { 'x-admin-secret': ADMIN_SECRET, 'x-admin-password': ADMIN_PASSWORD };

  try {
    console.log('\n======================================================');
    console.log('   OFFSTAGE CREATORS — TICKETING SYSTEM TEST SUITE    ');
    console.log('======================================================\n');

    // 1. Security: Admin endpoints reject unauthenticated access
    console.log('>>> [1/10] Testing Admin Security & Event Ticketing Configuration...');
    const unauthBookings = await request({ method: 'GET', path: '/api/admin/tickets/bookings' });
    assert(unauthBookings.status === 401, 'Unauthenticated GET /api/admin/tickets/bookings rejected with 401');

    // Upload event-specific QR code
    const qrMp = buildMultipart({ assetType: 'ticket_qr', eventId: enabledSlug }, [
      { fieldname: 'files', filename: 'event-qr.png', mimetype: 'image/png', content: VALID_PNG_BUF }
    ]);
    const qrUploadRes = await request(
      { method: 'POST', path: '/api/admin/events/upload' },
      qrMp.body,
      { ...adminHeaders, 'Content-Type': qrMp.contentType }
    );
    assert(qrUploadRes.status === 200 && qrUploadRes.json?.url, 'Event-specific ticket QR uploaded via persistent storage');
    const customQrUrl = qrUploadRes.json.url;

    // Create event with ticket sales enabled
    const createEnabledRes = await request({ method: 'POST', path: '/api/admin/events' }, {
      slug: enabledSlug,
      name: 'Ticketing Test Showcase',
      title: 'Ticketing Test Showcase',
      date: '20 December 2026',
      time: '7:00 PM IST',
      venue: 'The Piano Man, New Delhi',
      city: 'New Delhi',
      status: 'Registration Open',
      ticketing: {
        enabled: true,
        totalCapacity: 5,
        salesClosedManual: false,
        hostsPerformers: ['Muskaan', 'Shlok', 'Aarav'],
        upiId: 'showcase@okaxis',
        payeeName: 'Showcase Host',
        paymentQrUrl: customQrUrl,
        paymentInstructions: 'Pay exact amount and upload screenshot.',
        manualVerificationEnabled: true,
        allowCoupleSecondAttendee: true,
        coupleSecondAttendeeRequired: false,
        ticketTypes: [
          { typeKey: 'single', enabled: true, name: 'Single Pass', price: 499, availableQuantity: 4, description: '1 person entry' },
          { typeKey: 'couple', enabled: true, name: 'Couple Pass', price: 899, availableQuantity: 3, description: '2 persons entry' }
        ]
      }
    }, adminHeaders);
    assert(createEnabledRes.status === 201 && createEnabledRes.json?.event?.ticketing?.enabled === true, 'Created event with ticket sales enabled');

    // Create event with ticket sales disabled
    const createDisabledRes = await request({ method: 'POST', path: '/api/admin/events' }, {
      slug: disabledSlug,
      name: 'Legacy Performer Only Event',
      title: 'Legacy Performer Only Event',
      date: '22 December 2026',
      time: '6:00 PM IST',
      venue: 'Online',
      status: 'Registration Open',
      ticketing: { enabled: false }
    }, adminHeaders);
    assert(createDisabledRes.status === 201, 'Created event with ticket sales disabled');

    // Verify SQL migration parser includes event_ticket_configs (first statement after comments)
    const migSql = fs.readFileSync(path.join(__dirname, '..', 'server', 'migrations', '001_ticketing_schema.sql'), 'utf8')
      .replace(/--[^\r\n]*/g, '');
    const migStmts = migSql.split(';').map(s => s.trim()).filter(Boolean);
    assert(migStmts.some(s => s.includes('CREATE TABLE IF NOT EXISTS event_ticket_configs')), 'Migration SQL parser includes CREATE TABLE event_ticket_configs');

    // Update disabled event WITHOUT ticketing payload (backward compatibility)
    const updateNoTicketingRes = await request({ method: 'PUT', path: `/api/admin/events/${disabledSlug}` }, {
      name: 'Legacy Performer Only Event (Updated)',
      title: 'Legacy Performer Only Event (Updated)',
      date: '23 December 2026',
      time: '7:00 PM IST',
      venue: 'Online',
      fee: '',
      earlyBirdPrice: ''
    }, adminHeaders);
    assert(updateNoTicketingRes.status === 200 && updateNoTicketingRes.json?.event?.name === 'Legacy Performer Only Event (Updated)', 'Updating event without ticketing payload succeeds');

    // Update disabled event WITH ticketing: { enabled: false }
    const updateDisabledTicketingRes = await request({ method: 'PUT', path: `/api/admin/events/${disabledSlug}` }, {
      name: 'Legacy Performer Only Event',
      title: 'Legacy Performer Only Event',
      date: '22 December 2026',
      time: '6:00 PM IST',
      ticketing: { enabled: false }
    }, adminHeaders);
    assert(updateDisabledTicketingRes.status === 200, 'Updating event with ticketing.enabled=false succeeds');

    // Update enabled event via PUT /api/admin/events/:slug and verify ticketing persists
    const updateEnabledEventRes = await request({ method: 'PUT', path: `/api/admin/events/${enabledSlug}` }, {
      name: 'Ticketing Test Showcase Updated',
      title: 'Ticketing Test Showcase Updated',
      date: '20 December 2026',
      time: '7:30 PM IST',
      venue: 'The Piano Man, New Delhi'
    }, adminHeaders);
    assert(updateEnabledEventRes.status === 200 && updateEnabledEventRes.json?.event?.ticketing?.enabled === true, 'Updating event fields without ticketing payload preserves existing ticketing config');

    // Verify public endpoints for enabled vs disabled
    const pubEnabled = await request({ method: 'GET', path: `/api/tickets/event/${enabledSlug}` });
    assert(pubEnabled.status === 200 && pubEnabled.json?.ticketing?.paymentQrUrl === customQrUrl, 'Public ticketing API returns event-specific QR (not global QR)');
    assert(pubEnabled.json?.ticketing?.hostsPerformers?.length === 3, 'Public ticketing API returns configured hosts/performers');

    const pubDisabled = await request({ method: 'GET', path: `/api/tickets/event/${disabledSlug}` });
    assert(pubDisabled.status === 404, 'Event with ticket sales disabled returns 404 on /api/tickets/event/:slug');

    const evtDisabledPublic = await request({ method: 'GET', path: `/api/events/${disabledSlug}` });
    assert(evtDisabledPublic.json?.event?.ticketing?.enabled === false, 'Public event endpoint marks ticketing.enabled = false for disabled event');

    // 2. Input Validation & Security (Invalid UTR, invalid file type, server-side price enforcement)
    console.log('\n>>> [2/10] Testing Validation, File Security & Price Tampering Protection...');
    const badUtrMp = buildMultipart({
      eventSlug: enabledSlug,
      customerName: 'Riya Kapoor',
      customerPhone: '9876543210',
      customerEmail: 'riya@example.com',
      ticketTypeKey: 'single',
      quantity: '1',
      performerSelectionMode: 'experience',
      utrNumber: '123' // too short
    }, [{ fieldname: 'screenshot', filename: 'proof.png', mimetype: 'image/png', content: VALID_PNG_BUF }]);
    const badUtrRes = await request({ method: 'POST', path: '/api/tickets/bookings' }, badUtrMp.body, { 'Content-Type': badUtrMp.contentType });
    assert(badUtrRes.status === 400, 'Rejects invalid short UTR with HTTP 400');

    const badMimeMp = buildMultipart({
      eventSlug: enabledSlug,
      customerName: 'Riya Kapoor',
      customerPhone: '9876543210',
      customerEmail: 'riya@example.com',
      ticketTypeKey: 'single',
      quantity: '1',
      performerSelectionMode: 'experience',
      utrNumber: 'UTR99887766'
    }, [{ fieldname: 'screenshot', filename: 'malware.exe', mimetype: 'application/octet-stream', content: Buffer.from('MZfakeexe') }]);
    const badMimeRes = await request({ method: 'POST', path: '/api/tickets/bookings' }, badMimeMp.body, { 'Content-Type': badMimeMp.contentType });
    assert(badMimeRes.status === 400, 'Rejects invalid file type (.exe) with HTTP 400');

    const spoofPngMp = buildMultipart({
      eventSlug: enabledSlug,
      customerName: 'Riya Kapoor',
      customerPhone: '9876543210',
      customerEmail: 'riya@example.com',
      ticketTypeKey: 'single',
      quantity: '1',
      performerSelectionMode: 'experience',
      utrNumber: 'UTR99887766'
    }, [{ fieldname: 'screenshot', filename: 'fake.png', mimetype: 'image/png', content: Buffer.from('NOT_A_REAL_PNG_CONTENT_123456') }]);
    const spoofPngRes = await request({ method: 'POST', path: '/api/tickets/bookings' }, spoofPngMp.body, { 'Content-Type': spoofPngMp.contentType });
    assert(spoofPngRes.status === 400, 'Rejects spoofed MIME image failing magic-byte check with HTTP 400');

    // 3. Book Single Pass (also test tampered price ignored)
    console.log('\n>>> [3/10] Testing Single Pass & Couple Pass Bookings...');
    const singleMp = buildMultipart({
      eventSlug: enabledSlug,
      customerName: 'Riya Kapoor',
      customerPhone: '9876543210',
      customerEmail: 'riya@example.com',
      ticketTypeKey: 'single',
      quantity: '1',
      unitPrice: '1',       // tampered!
      totalAmount: '1',     // tampered!
      performerSelectionMode: 'specific',
      selectedPerformers: JSON.stringify(['Muskaan', 'Aarav']),
      utrNumber: 'UTR1111222233'
    }, [{ fieldname: 'screenshot', filename: 'single-proof.png', mimetype: 'image/png', content: VALID_PNG_BUF }]);
    const singleRes = await request({ method: 'POST', path: '/api/tickets/bookings' }, singleMp.body, { 'Content-Type': singleMp.contentType });
    assert(singleRes.status === 201, 'Single pass booking created with HTTP 201');
    assert(singleRes.json?.booking?.totalAmount === 499, 'Server calculates Single Pass price ₹499 (ignores tampered browser price)');
    assert(singleRes.json?.booking?.paymentStatus === 'PAYMENT_UNDER_REVIEW' && singleRes.json?.booking?.bookingStatus === 'PAYMENT_UNDER_REVIEW', 'Booking starts in PAYMENT_UNDER_REVIEW');

    const singleBookingId = singleRes.json.booking.bookingId;
    const singleStatusToken = singleRes.json.booking.statusToken;

    // Duplicate UTR check
    const dupUtrMp = buildMultipart({
      eventSlug: enabledSlug,
      customerName: 'Other User',
      customerPhone: '9876543211',
      customerEmail: 'other@example.com',
      ticketTypeKey: 'single',
      quantity: '1',
      performerSelectionMode: 'all',
      utrNumber: 'UTR1111222233'
    }, [{ fieldname: 'screenshot', filename: 'dup.png', mimetype: 'image/png', content: VALID_PNG_BUF }]);
    const dupUtrRes = await request({ method: 'POST', path: '/api/tickets/bookings' }, dupUtrMp.body, { 'Content-Type': dupUtrMp.contentType });
    assert(dupUtrRes.status === 409, 'Duplicate UTR rejected with HTTP 409');

    // Book Couple Pass with second attendee & "All performers"
    const coupleMp = buildMultipart({
      eventSlug: enabledSlug,
      customerName: 'Kabir Verma',
      customerPhone: '9811122233',
      customerEmail: 'kabir@example.com',
      ticketTypeKey: 'couple',
      quantity: '1',
      secondAttendeeName: 'Meera Nair',
      performerSelectionMode: 'all',
      utrNumber: 'UTR4444555566'
    }, [{ fieldname: 'screenshot', filename: 'couple-proof.png', mimetype: 'image/png', content: VALID_PNG_BUF }]);
    const coupleRes = await request({ method: 'POST', path: '/api/tickets/bookings' }, coupleMp.body, { 'Content-Type': coupleMp.contentType });
    assert(coupleRes.status === 201 && coupleRes.json?.booking?.totalAmount === 899, 'Couple pass booking created for ₹899');
    const coupleBookingId = coupleRes.json.booking.bookingId;
    const coupleStatusToken = coupleRes.json.booking.statusToken;

    // 4. Screenshot privacy & Public status endpoint sanitization
    console.log('\n>>> [4/10] Testing Private Screenshot Security & Public Status Page...');
    const unauthShot = await request({ method: 'GET', path: `/api/admin/tickets/bookings/${singleBookingId}/screenshot` });
    assert(unauthShot.status === 401, 'Unauthenticated screenshot access rejected with HTTP 401');

    const adminShot = await request({ method: 'GET', path: `/api/admin/tickets/bookings/${singleBookingId}/screenshot` }, null, adminHeaders);
    assert(adminShot.status === 200 && adminShot.headers['content-type'].includes('image/png'), 'Authenticated admin can view private payment screenshot');

    const publicStatusRes = await request({ method: 'GET', path: `/api/tickets/bookings/status/${singleStatusToken}` });
    assert(publicStatusRes.status === 200, 'Public booking status page API works via unguessable token');
    assert(!publicStatusRes.raw.includes('riya@example.com') && !publicStatusRes.raw.includes('9876543210'), 'Public booking status endpoint masks private email and phone');
    assert(!publicStatusRes.raw.includes('payment_screenshot_ref'), 'Public booking status endpoint does not leak screenshot storage reference');

    // 5. Edit ticket prices & verify existing bookings retain original price
    console.log('\n>>> [5/10] Testing Editing Ticket Prices Without Affecting Existing Bookings...');
    const editPriceRes = await request({ method: 'PUT', path: `/api/admin/tickets/events/${enabledSlug}/config` }, {
      enabled: true,
      totalCapacity: 5,
      hostsPerformers: ['Muskaan', 'Shlok', 'Aarav'],
      upiId: 'showcase@okaxis',
      payeeName: 'Showcase Host',
      paymentQrUrl: customQrUrl,
      ticketTypes: [
        { typeKey: 'single', enabled: true, name: 'Single Pass', price: 599, availableQuantity: 4 },
        { typeKey: 'couple', enabled: true, name: 'Couple Pass', price: 999, availableQuantity: 3 }
      ]
    }, adminHeaders);
    assert(editPriceRes.status === 200, 'Updated ticket prices successfully');

    const checkOldBooking = await request({ method: 'GET', path: `/api/admin/tickets/bookings/${singleBookingId}` }, null, adminHeaders);
    assert(checkOldBooking.json?.booking?.amountExpected === 499, 'Existing booking retains ₹499 purchase-time price after admin price edit');

    // 6. Approve Couple Pass & Duplicate Approval Protection
    console.log('\n>>> [6/10] Testing Payment Approval, Inventory Deduction, Ticket QR & Duplicate Guard...');
    const approveCoupleRes = await request({ method: 'POST', path: `/api/admin/tickets/bookings/${coupleBookingId}/approve` }, {}, adminHeaders);
    assert(approveCoupleRes.status === 200, 'Admin approves Couple Pass payment');
    assert(approveCoupleRes.json?.booking?.paymentStatus === 'PAYMENT_APPROVED' && approveCoupleRes.json?.booking?.bookingStatus === 'PAYMENT_APPROVED', 'Booking transitioned to PAYMENT_APPROVED');
    assert(Boolean(approveCoupleRes.json?.ticket?.ticketId) && Boolean(approveCoupleRes.json?.ticket?.validationToken), 'Unique ticket ID and unguessable QR validation token generated');
    assert(approveCoupleRes.json?.ticket?.validationToken !== coupleBookingId && approveCoupleRes.json?.ticket?.validationToken.length >= 32, 'QR token is unguessable (not sequential booking ID)');
    assert(approveCoupleRes.json?.ticket?.admitsBadge?.includes('ADMITS 2'), 'Couple Pass clearly mentions admitting 2 attendees');

    // Duplicate approval attempt
    const dupApproveRes = await request({ method: 'POST', path: `/api/admin/tickets/bookings/${coupleBookingId}/approve` }, {}, adminHeaders);
    assert(dupApproveRes.status === 409, 'Duplicate payment approval rejected with HTTP 409 (no double deduction)');

    // Verify QR endpoint & check-in
    const vToken = approveCoupleRes.json.ticket.validationToken;
    const verifyRes = await request({ method: 'GET', path: `/api/tickets/verify/${vToken}` });
    assert(verifyRes.status === 200 && verifyRes.json?.valid === true && verifyRes.json?.status === 'VALID', 'Public ticket QR verification returns VALID');
    assert(!verifyRes.raw.includes('kabir@example.com') && !verifyRes.raw.includes('9811122233'), 'Ticket verification does not leak private customer email or phone');

    const checkinRes = await request({ method: 'POST', path: `/api/admin/tickets/verify/${vToken}/checkin` }, {}, adminHeaders);
    assert(checkinRes.status === 200 && checkinRes.json?.ticket?.status === 'USED', 'Admin check-in marks ticket as USED');

    const verifyAfterCheckin = await request({ method: 'GET', path: `/api/tickets/verify/${vToken}` });
    assert(verifyAfterCheckin.json?.status === 'USED' && verifyAfterCheckin.json?.valid === false, 'Ticket verification detects ALREADY USED ticket');

    // 7. Reject Payment & Resubmit Proof
    console.log('\n>>> [7/10] Testing Payment Rejection & Proof Resubmission...');
    const rejectRes = await request({ method: 'POST', path: `/api/admin/tickets/bookings/${singleBookingId}/reject` }, {
      reason: 'Screenshot blurry, please re-upload clear UTR screenshot.',
      allowResubmit: true
    }, adminHeaders);
    assert(rejectRes.status === 200 && rejectRes.json?.booking?.paymentStatus === 'PAYMENT_REJECTED', 'Admin rejects payment with reason PAYMENT_REJECTED and allowResubmit=true');

    const resubMp = buildMultipart({
      utrNumber: 'UTR7777888899'
    }, [{ fieldname: 'screenshot', filename: 'clear-proof.png', mimetype: 'image/png', content: VALID_PNG_BUF }]);
    const resubRes = await request({ method: 'POST', path: `/api/tickets/bookings/status/${singleStatusToken}/resubmit` }, resubMp.body, { 'Content-Type': resubMp.contentType });
    assert(resubRes.status === 200 && resubRes.json?.booking?.paymentStatus === 'PAYMENT_UNDER_REVIEW', 'Customer resubmits payment proof and booking returns to PAYMENT_UNDER_REVIEW');

    const approveSingleRes = await request({ method: 'POST', path: `/api/admin/tickets/bookings/${singleBookingId}/approve` }, {}, adminHeaders);
    assert(approveSingleRes.status === 200 && approveSingleRes.json?.booking?.bookingStatus === 'PAYMENT_APPROVED', 'Resubmitted booking approved cleanly');

    // 8. Overselling Prevention & Concurrent Bookings
    console.log('\n>>> [8/10] Testing Overselling Prevention & Concurrent Bookings...');
    const oversellMp = buildMultipart({
      eventSlug: enabledSlug,
      customerName: 'Oversell Attempt',
      customerPhone: '9800000000',
      customerEmail: 'oversell@example.com',
      ticketTypeKey: 'single',
      quantity: '5', // exceeds remaining capacity (5 total - 2 sold = 3 remaining)
      performerSelectionMode: 'experience',
      utrNumber: 'UTROVERSELL01'
    }, [{ fieldname: 'screenshot', filename: 'over.png', mimetype: 'image/png', content: VALID_PNG_BUF }]);
    const oversellRes = await request({ method: 'POST', path: '/api/tickets/bookings' }, oversellMp.body, { 'Content-Type': oversellMp.contentType });
    assert(oversellRes.status === 409, 'Booking exceeding remaining inventory rejected with HTTP 409');

    // Concurrent booking + concurrent approval test on capacity=1 event
    await request({ method: 'POST', path: '/api/admin/events' }, {
      slug: concurSlug,
      name: 'Concurrency Cap 1 Event',
      title: 'Concurrency Cap 1 Event',
      date: '25 December 2026',
      time: '8:00 PM IST',
      venue: 'Studio',
      status: 'Registration Open',
      ticketing: {
        enabled: true,
        totalCapacity: 1,
        ticketTypes: [
          { typeKey: 'single', enabled: true, name: 'Single Pass', price: 299, availableQuantity: 1 },
          { typeKey: 'couple', enabled: false, name: 'Couple Pass', price: 499, availableQuantity: 0 }
        ]
      }
    }, adminHeaders);

    const makeConcurBooking = (idx) => {
      const mp = buildMultipart({
        eventSlug: concurSlug,
        customerName: `Concur User ${idx}`,
        customerPhone: `980000001${idx}`,
        customerEmail: `concur${idx}@example.com`,
        ticketTypeKey: 'single',
        quantity: '1',
        performerSelectionMode: 'experience',
        utrNumber: `UTRCONCUR00${idx}`
      }, [{ fieldname: 'screenshot', filename: `c${idx}.png`, mimetype: 'image/png', content: VALID_PNG_BUF }]);
      return request({ method: 'POST', path: '/api/tickets/bookings' }, mp.body, { 'Content-Type': mp.contentType });
    };

    const [cb1, cb2] = await Promise.all([makeConcurBooking(1), makeConcurBooking(2)]);
    assert(cb1.status === 201 && cb2.status === 201, 'Concurrent bookings created safely');

    const [app1, app2] = await Promise.all([
      request({ method: 'POST', path: `/api/admin/tickets/bookings/${cb1.json.booking.bookingId}/approve` }, {}, adminHeaders),
      request({ method: 'POST', path: `/api/admin/tickets/bookings/${cb2.json.booking.bookingId}/approve` }, {}, adminHeaders)
    ]);
    const okCount = [app1, app2].filter(r => r.status === 200).length;
    const conflictCount = [app1, app2].filter(r => r.status === 409).length;
    assert(okCount === 1 && conflictCount === 1, 'Concurrent approvals on capacity=1 allow exactly 1 approval and reject 1 with 409 (no overselling)');

    // Subsequent booking after sold out must be rejected
    const afterSoldOutRes = await makeConcurBooking(3);
    assert(afterSoldOutRes.status === 409, 'Booking attempt after capacity reached is rejected with HTTP 409');

    // 9. Admin Overview Cards, Filters, Emails & Export
    console.log('\n>>> [9/10] Testing Admin Overview Cards, Email Logs & Exports...');
    const adminListRes = await request({ method: 'GET', path: `/api/admin/tickets/bookings?eventSlug=${enabledSlug}` }, null, adminHeaders);
    assert(adminListRes.status === 200, 'Admin ticket bookings list returns HTTP 200');
    const st = adminListRes.json?.stats || {};
    assert(st.totalBookings === 2 && st.approvedBookings === 2 && st.pendingVerification === 0, 'Overview cards calculate accurate DB totals');
    assert(st.totalConfirmedRevenue === (499 + 899), 'Confirmed revenue equals ₹1398');
    assert(st.singlePassesSold === 1 && st.couplePassesSold === 1 && st.remainingInventory === 3, 'Single/Couple sold and Remaining Inventory match DB');

    const csvExport = await request({ method: 'GET', path: `/api/admin/tickets/bookings/export?eventSlug=${enabledSlug}&format=csv` }, null, adminHeaders);
    assert(csvExport.status === 200 && csvExport.raw.includes(singleBookingId) && csvExport.raw.includes('Riya Kapoor'), 'CSV export includes booking records');
    const xlsxExport = await request({ method: 'GET', path: `/api/admin/tickets/bookings/export.xlsx?eventSlug=${enabledSlug}` }, null, adminHeaders);
    assert(xlsxExport.status === 200 && xlsxExport.buffer.slice(0, 2).toString('ascii') === 'PK', 'Excel .xlsx export returns valid ZIP/XLSX binary');

    const storeAfter = getLocalStore();
    const ticketEmailTypes = new Set((storeAfter.emailLogs || []).filter(l => [singleBookingId, coupleBookingId].includes(l.registration_id)).map(l => l.email_type));
    assert(ticketEmailTypes.has('TICKET_BOOKING_RECEIVED'), 'Booking received email recorded in email_logs');
    assert(ticketEmailTypes.has('TICKET_PAYMENT_APPROVED'), 'Payment approved email recorded in email_logs');
    assert(ticketEmailTypes.has('TICKET_ISSUED'), 'Ticket issued email recorded in email_logs');
    assert(ticketEmailTypes.has('TICKET_PAYMENT_REJECTED'), 'Payment rejected email recorded in email_logs');
    assert(ticketEmailTypes.has('TICKET_PROOF_RESUBMITTED'), 'Proof resubmitted email recorded in email_logs');

    // 10. UI Pages & Responsive Check
    console.log('\n>>> [10/10] Testing Public & Admin UI Routes...');
    const bookHtml = await request({ method: 'GET', path: `/event/${enabledSlug}/book` });
    assert(bookHtml.status === 200 && bookHtml.raw.includes('WHO ARE YOU COMING TO SEE?'), 'Event booking page /event/:slug/book serves mobile-first booking UI');
    const evtPageHtml = await request({ method: 'GET', path: `/event/${enabledSlug}` });
    assert(evtPageHtml.status === 200 && evtPageHtml.raw.includes('BOOK YOUR PASS'), 'Event page includes BOOK YOUR PASS button');
    const statusHtml = await request({ method: 'GET', path: `/booking-status/${singleStatusToken}` });
    assert(statusHtml.status === 200 && statusHtml.raw.includes('Digital Ticket'), 'Booking status page serves cleanly');
    const verifyHtml = await request({ method: 'GET', path: `/ticket/verify/${vToken}` });
    assert(verifyHtml.status === 200 && verifyHtml.raw.includes('Ticket Verification'), 'Ticket QR verification page serves cleanly');
    const adminHtml = await request({ method: 'GET', path: '/admin' });
    assert(adminHtml.status === 200 && adminHtml.raw.includes('Ticket Sales') && adminHtml.raw.includes('8. Ticketing &amp; Sales'), 'Admin dashboard contains Ticket Sales sidebar tab and Event Ticketing & Sales config');

    // 11. Mutually Exclusive Event CTA Resolution across all 4 event modes
    console.log('\n>>> [11/11] Testing Mutually Exclusive Event CTA Resolution...');
    const extCtaSlug = `${testPrefix}-ext-cta`;
    const noneCtaSlug = `${testPrefix}-none-cta`;

    // Case A: BookMyShow / external event (even if ticketing was enabled alongside it) -> external REGISTER NOW only
    const extEvtRes = await request({ method: 'POST', path: '/api/admin/events' }, {
      slug: extCtaSlug,
      name: 'BookMyShow CTA Test Event',
      title: 'BookMyShow Exclusive Night',
      status: 'Registration Open',
      registrationProvider: 'external',
      externalRegistrationUrl: 'https://in.bookmyshow.com/events/oc-test/ET112233',
      externalPlatformName: 'BookMyShow',
      registrationButtonText: 'REGISTER NOW',
      ticketing: { enabled: true, totalCapacity: 50, singlePass: { enabled: true, price: 299 } }
    }, adminHeaders);
    assert(extEvtRes.status === 201, 'Created external registration event');
    const extPub = await request({ method: 'GET', path: `/api/events/${extCtaSlug}` });
    assert(
      extPub.status === 200 &&
      extPub.json?.event?.ticketing?.enabled === false &&
      extPub.json?.event?.primaryCta?.mode === 'EXTERNAL_REG' &&
      extPub.json?.event?.primaryCta?.href === 'https://in.bookmyshow.com/events/oc-test/ET112233',
      'External BookMyShow event suppresses ticketing and resolves primaryCta to EXTERNAL_REG'
    );
    const extTktApi = await request({ method: 'GET', path: `/api/tickets/event/${extCtaSlug}` });
    assert(extTktApi.status === 404, 'External event returns 404 on internal /api/tickets/event/:slug');

    // Case B: Internal ticketing enabled (open & manually closed) -> BOOK YOUR PASS / TICKET SALES CLOSED only (no REGISTER NOW)
    const enabledPub = await request({ method: 'GET', path: `/api/events/${enabledSlug}` });
    assert(
      enabledPub.status === 200 &&
      enabledPub.json?.event?.ticketing?.enabled === true &&
      enabledPub.json?.event?.primaryCta?.mode === 'TICKETING_OPEN' &&
      enabledPub.json?.event?.primaryCta?.label === 'BOOK YOUR PASS',
      'Open ticketing event resolves primaryCta exclusively to BOOK YOUR PASS'
    );
    await request({ method: 'PUT', path: `/api/admin/events/${enabledSlug}` }, {
      ticketing: { ...enabledPub.json.event.ticketing, enabled: true, salesClosedManual: true }
    }, adminHeaders);
    const closedTktPub = await request({ method: 'GET', path: `/api/events/${enabledSlug}` });
    assert(
      closedTktPub.status === 200 &&
      closedTktPub.json?.event?.primaryCta?.mode === 'TICKETING_CLOSED' &&
      closedTktPub.json?.event?.primaryCta?.label === 'TICKET SALES CLOSED',
      'Manually closed ticketing event resolves primaryCta exclusively to TICKET SALES CLOSED'
    );
    const closedEvtHtml = await request({ method: 'GET', path: `/event/${enabledSlug}` });
    assert(
      closedEvtHtml.status === 200 &&
      closedEvtHtml.raw.includes('TICKET SALES CLOSED') &&
      !closedEvtHtml.raw.includes('"mode":"INTERNAL_REG"') &&
      !closedEvtHtml.raw.includes('"mode":"EXTERNAL_REG"'),
      'Manually closed ticketing event HTML injects TICKET SALES CLOSED and never internal/external registration CTA'
    );

    // Case C: Internal ticketing disabled + internal registration open -> REGISTER NOW only
    const disabledPub = await request({ method: 'GET', path: `/api/events/${disabledSlug}` });
    assert(
      disabledPub.status === 200 &&
      disabledPub.json?.event?.ticketing?.enabled === false &&
      disabledPub.json?.event?.primaryCta?.mode === 'INTERNAL_REG' &&
      disabledPub.json?.event?.primaryCta?.href === `/register?event=${disabledSlug}`,
      'Ticketing-disabled internal event resolves primaryCta exclusively to INTERNAL_REG'
    );

    // Case D: Neither registration nor ticketing enabled -> showButton === false (NONE)
    const noneEvtRes = await request({ method: 'POST', path: '/api/admin/events' }, {
      slug: noneCtaSlug,
      name: 'No CTA Test Event',
      title: 'Private Archive Event',
      status: 'Registration Closed',
      registrationProvider: 'disabled'
    }, adminHeaders);
    assert(noneEvtRes.status === 201, 'Created event with disabled registration provider');
    const nonePub = await request({ method: 'GET', path: `/api/events/${noneCtaSlug}` });
    assert(
      nonePub.status === 200 &&
      nonePub.json?.event?.ticketing?.enabled === false &&
      nonePub.json?.event?.primaryCta?.mode === 'NONE' &&
      nonePub.json?.event?.primaryCta?.showButton === false,
      'Event with neither registration nor ticketing enabled returns primaryCta NONE / showButton=false'
    );

    // HTML guard: ensure index.html no longer hardcodes duplicate heroBookPassBtn + heroCtaPrimary buttons
    assert(
      !evtPageHtml.raw.includes('id="heroBookPassBtn"') && !evtPageHtml.raw.includes('id="heroCtaPrimary"'),
      'Event/home HTML template uses single dynamic primary CTA instead of dual hardcoded buttons'
    );

    // Adhure Musafir ₹169 discounted price verification (while keeping Online Open Mic at ₹79)
    const amPub = await request({ method: 'GET', path: '/api/events/delhi-adhure-musafir-2026' });
    assert(
      amPub.status === 200 &&
      amPub.json?.event?.fee === 169 &&
      amPub.json?.event?.originalFee === 199 &&
      amPub.json?.event?.amount === 169 &&
      amPub.json?.event?.upi?.amount === 169,
      'Adhure Musafir backend API pricing returns ₹169 with originalFee ₹199'
    );
    const omPub = await request({ method: 'GET', path: '/api/events/online-open-mic-2026' });
    assert(omPub.status === 200 && omPub.json?.event?.fee === 79 && omPub.json?.event?.originalFee === null, 'Online Open Mic pricing remains untouched at ₹79 with no discount strikethrough');

    // Verify ₹169 Single Pass ticketing checkout calculation and ₹199 strikethrough metadata
    const amTickSlug = `${testPrefix}-adhure-musafir-169`;
    const amTickCreate = await request({ method: 'POST', path: '/api/admin/events' }, {
      slug: amTickSlug,
      name: 'Adhure Musafir Checkout Test',
      title: 'Adhure Musafir Checkout Test',
      status: 'Registration Open',
      fee: 169,
      registrationProvider: 'internal',
      ticketing: {
        enabled: true,
        totalCapacity: 50,
        manualVerificationEnabled: true,
        singlePass: { enabled: true, name: 'Single Pass', price: 169, availableQuantity: 50 },
        couplePass: { enabled: false, name: 'Couple Pass', price: 299, availableQuantity: 0 }
      }
    }, adminHeaders);
    assert(amTickCreate.status === 201 && amTickCreate.json?.event?.ticketing?.ticketTypes?.[0]?.price === 169, 'Single Pass configured at ₹169');
    const amTickPub = await request({ method: 'GET', path: `/api/events/${amTickSlug}` });
    assert(
      amTickPub.status === 200 &&
      amTickPub.json?.event?.fee === 169 &&
      amTickPub.json?.event?.originalFee === 199 &&
      amTickPub.json?.event?.ticketing?.startingPrice === 169 &&
      amTickPub.json?.event?.ticketing?.originalStartingPrice === 199 &&
      amTickPub.json?.event?.ticketing?.ticketTypes?.[0]?.originalPrice === 199,
      'Public event payload exposes ₹169 current price alongside ₹199 originalPrice for Adhure Musafir'
    );
    const amTicketsRes = await request({ method: 'GET', path: `/api/tickets/event/${amTickSlug}` });
    assert(
      amTicketsRes.status === 200 &&
      amTicketsRes.json?.ticketing?.ticketTypes?.[0]?.price === 169 &&
      amTicketsRes.json?.ticketing?.ticketTypes?.[0]?.originalPrice === 199,
      'Public ticketing endpoint exposes ₹169 current Single Pass price and ₹199 originalPrice'
    );
    const amBookMp = buildMultipart({
      eventSlug: amTickSlug,
      customerName: 'Aarav Verma',
      customerPhone: '9876500169',
      customerEmail: 'aarav169@example.com',
      ticketTypeKey: 'single',
      quantity: '1',
      performerSelectionMode: 'experience',
      utrNumber: `UTR169A${Date.now()}`
    }, [{ fieldname: 'screenshot', filename: 'proof169.png', mimetype: 'image/png', content: VALID_PNG_BUF }]);
    const amBookRes = await request(
      { method: 'POST', path: '/api/tickets/bookings' },
      amBookMp.body,
      { 'Content-Type': amBookMp.contentType }
    );
    assert(
      amBookRes.status === 201 &&
      amBookRes.json?.booking?.unitPrice === 169 &&
      amBookRes.json?.booking?.totalAmount === 169,
      'Single Pass checkout calculates exact ₹169 on backend'
    );

    const [mainJsRes, bookJsRes] = await Promise.all([
      request({ method: 'GET', path: '/js/main.js' }),
      request({ method: 'GET', path: '/js/book.js' })
    ]);
    assert(
      mainJsRes.status === 200 &&
      mainJsRes.raw.includes('price-original-strike') &&
      bookJsRes.status === 200 &&
      bookJsRes.raw.includes('t.originalPrice'),
      'Frontend main.js and book.js render strikethrough original price comparison'
    );

    // 12. Full Upgraded Ticketing Workflow (TEST 1 – TEST 8)
    console.log('\n>>> [12/12] Testing Registration-Before-Payment, 30-Min Timer, Sequential Serials, PDF & QR Check-In...');
    const upgSlug = `${testPrefix}-amc-upg`;
    const VALID_PDF_BUF = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n', 'latin1');

    const upgCreateRes = await request({ method: 'POST', path: '/api/admin/events' }, {
      slug: upgSlug,
      name: 'AMC Sequential Showcase',
      title: 'AMC Sequential Showcase',
      status: 'Registration Open',
      registrationProvider: 'internal',
      ticketing: {
        enabled: true,
        totalCapacity: 50,
        ticketPrefix: 'AMC',
        manualVerificationEnabled: true,
        upiId: 'amc@okaxis',
        payeeName: 'Offstage AMC',
        singlePass: { enabled: true, name: 'Single Pass', price: 169, availableQuantity: 40 },
        couplePass: { enabled: true, name: 'Couple Pass', price: 299, availableQuantity: 10 }
      }
    }, adminHeaders);
    assert(upgCreateRes.status === 201 && upgCreateRes.json?.event?.ticketing?.ticketPrefix === 'AMC', 'Configured event with custom ticketPrefix AMC');

    // TEST 1: Registration saved BEFORE payment -> AWAITING_PAYMENT -> 30-min expiry + single reminder -> Admin reopen
    const t1Reg = await request({ method: 'POST', path: '/api/tickets/registrations' }, {
      eventSlug: upgSlug,
      customerName: 'Unpaid Participant',
      customerPhone: '9811100001',
      customerEmail: 'unpaid.t1@example.com',
      city: 'New Delhi',
      instagram: '@unpaid_poet',
      ticketTypeKey: 'single',
      quantity: 1,
      performerSelectionMode: 'experience'
    });
    assert(
      t1Reg.status === 201 &&
      t1Reg.json?.booking?.paymentStatus === 'AWAITING_PAYMENT' &&
      Boolean(t1Reg.json?.paymentDeadline),
      'TEST 1a: Registration saved BEFORE payment with status AWAITING_PAYMENT & 30m deadline'
    );
    const t1RegId = t1Reg.json.registrationId;
    const t1Token = t1Reg.json.statusToken;

    const adminAwaitList = await request({ method: 'GET', path: `/api/admin/tickets/bookings?eventSlug=${upgSlug}&paymentStatus=AWAITING_PAYMENT` }, null, adminHeaders);
    assert(
      adminAwaitList.status === 200 &&
      adminAwaitList.json?.bookings?.some(b => b.bookingId === t1RegId && b.city === 'New Delhi' && b.instagram === 'unpaid_poet'),
      'TEST 1b: AWAITING_PAYMENT registration immediately visible in Admin with city & instagram'
    );

    const futureIso = new Date(Date.now() + 35 * 60 * 1000).toISOString();
    const cron1 = await request({ method: 'POST', path: '/api/cron/process-expired-payments' }, { nowOverride: futureIso }, adminHeaders);
    assert(cron1.status === 200 && cron1.json?.expiredCount >= 1 && cron1.json?.remindersDispatched >= 1, 'TEST 1c: Cron marks unpaid overdue registration as PAYMENT_EXPIRED & sends reminder');

    const cron2 = await request({ method: 'POST', path: '/api/cron/process-expired-payments' }, { nowOverride: futureIso }, adminHeaders);
    assert(cron2.status === 200 && cron2.json?.remindersDispatched === 0, 'TEST 1d: Cron never sends reminder email twice for same expired registration');

    const expiredUploadMp = buildMultipart({ utrNumber: 'UTREXP01' }, [{ fieldname: 'screenshot', filename: 'exp.png', mimetype: 'image/png', content: VALID_PNG_BUF }]);
    const expiredUploadRes = await request({ method: 'POST', path: `/api/tickets/registrations/${t1Token}/payment-proof` }, expiredUploadMp.body, { 'Content-Type': expiredUploadMp.contentType });
    assert(expiredUploadRes.status === 410, 'TEST 1e: Uploading proof after 30-min expiration rejected with 410');

    const reopenRes = await request({ method: 'POST', path: `/api/admin/tickets/bookings/${t1RegId}/reopen` }, { extensionMinutes: 30 }, adminHeaders);
    assert(reopenRes.status === 200 && reopenRes.json?.booking?.paymentStatus === 'AWAITING_PAYMENT', 'TEST 1f: Admin manually reopens expired registration back to AWAITING_PAYMENT');

    // TEST 2: Register -> upload screenshot (PNG) -> PAYMENT_UNDER_REVIEW -> duplicate blocked -> NO reminder email on cron
    const t2Reg = await request({ method: 'POST', path: '/api/tickets/registrations' }, {
      eventSlug: upgSlug,
      customerName: 'Uploaded Promptly',
      customerPhone: '9811100002',
      customerEmail: 'paid.t2@example.com',
      city: 'Mumbai',
      ticketTypeKey: 'single',
      quantity: 1,
      performerSelectionMode: 'experience'
    });
    const t2Token = t2Reg.json.statusToken;
    const t2RegId = t2Reg.json.registrationId;
    const t2ProofMp = buildMultipart({}, [{ fieldname: 'screenshot', filename: 'upi.png', mimetype: 'image/png', content: VALID_PNG_BUF }]);
    const t2Upload = await request({ method: 'POST', path: `/api/tickets/registrations/${t2Token}/payment-proof` }, t2ProofMp.body, { 'Content-Type': t2ProofMp.contentType });
    assert(
      t2Upload.status === 200 &&
      t2Upload.json?.booking?.paymentStatus === 'PAYMENT_UNDER_REVIEW' &&
      t2Upload.json?.message?.includes('Your payment screenshot has been submitted successfully'),
      'TEST 2a: Screenshot upload transitions AWAITING_PAYMENT -> PAYMENT_UNDER_REVIEW with exact confirmation text'
    );
    const t2DupUpload = await request({ method: 'POST', path: `/api/tickets/registrations/${t2Token}/payment-proof` }, t2ProofMp.body, { 'Content-Type': t2ProofMp.contentType });
    assert(t2DupUpload.status === 409, 'TEST 2b: Duplicate payment screenshot upload prevented with 409');

    const cronAfterUpload = await request({ method: 'POST', path: '/api/cron/process-expired-payments' }, { nowOverride: new Date(Date.now() + 65 * 60 * 1000).toISOString() }, adminHeaders);
    const storeMid = getLocalStore();
    const t2Reminders = (storeMid.emailLogs || []).filter(l => l.registration_id === t2RegId && l.email_type === 'TICKET_PAYMENT_EXPIRED_REMINDER');
    assert(t2Reminders.length === 0 && cronAfterUpload.status === 200, 'TEST 2c: No reminder email sent for registrations that uploaded payment proof');

    // TEST 3: Upload PDF proof & quantity=2 -> Admin approve -> Sequential AMC-001 & AMC-002 + PDF ticket + single email
    const t3Reg = await request({ method: 'POST', path: '/api/tickets/registrations' }, {
      eventSlug: upgSlug,
      customerName: 'Rishi Pratap Singh',
      customerPhone: '9811100003',
      customerEmail: 'rishi.t3@example.com',
      city: 'Delhi',
      ticketTypeKey: 'single',
      quantity: 2,
      performerSelectionMode: 'all'
    });
    assert(t3Reg.status === 201 && t3Reg.json?.booking?.totalAmount === 338, 'TEST 3a: Quantity=2 calculates exact server total ₹338');
    const t3Token = t3Reg.json.statusToken;
    const t3RegId = t3Reg.json.registrationId;
    const t3PdfMp = buildMultipart({}, [{ fieldname: 'screenshot', filename: 'receipt.pdf', mimetype: 'application/pdf', content: VALID_PDF_BUF }]);
    const t3Upload = await request({ method: 'POST', path: `/api/tickets/registrations/${t3Token}/payment-proof` }, t3PdfMp.body, { 'Content-Type': t3PdfMp.contentType });
    assert(t3Upload.status === 200 && t3Upload.json?.booking?.paymentStatus === 'PAYMENT_UNDER_REVIEW', 'TEST 3b: PDF payment proof accepted and marked PAYMENT_UNDER_REVIEW');

    const t3Approve = await request({ method: 'POST', path: `/api/admin/tickets/bookings/${t3RegId}/approve` }, {}, adminHeaders);
    assert(
      t3Approve.status === 200 &&
      t3Approve.json?.booking?.paymentStatus === 'PAYMENT_APPROVED' &&
      Array.isArray(t3Approve.json?.tickets) &&
      t3Approve.json.tickets.length === 2 &&
      t3Approve.json.tickets[0].ticketNumber === 'AMC-001' &&
      t3Approve.json.tickets[1].ticketNumber === 'AMC-002',
      'TEST 3c: Approval issues sequential AMC-001 and AMC-002 for qty=2'
    );
    const t3DupApprove = await request({ method: 'POST', path: `/api/admin/tickets/bookings/${t3RegId}/approve` }, {}, adminHeaders);
    assert(t3DupApprove.status === 409, 'TEST 3d: Repeated approval prevented (no duplicate tickets or duplicate emails)');

    const t3PdfRes = await request({ method: 'GET', path: `/api/tickets/bookings/status/${t3Token}/pdf` });
    assert(t3PdfRes.status === 200 && t3PdfRes.buffer.slice(0, 5).toString('ascii') === '%PDF-', 'TEST 3e: Downloadable PDF ticket generates valid binary %PDF document');

    // TEST 4: Reject -> rejection email -> resubmit -> approve gets next sequential AMC-003
    const t4Reject = await request({ method: 'POST', path: `/api/admin/tickets/bookings/${t2RegId}/reject` }, {
      reason: 'Amount cropped out',
      allowResubmit: true
    }, adminHeaders);
    assert(t4Reject.status === 200 && t4Reject.json?.booking?.paymentStatus === 'PAYMENT_REJECTED', 'TEST 4a: Admin rejects payment -> PAYMENT_REJECTED');
    const t4ResubMp = buildMultipart({}, [{ fieldname: 'screenshot', filename: 'fixed.png', mimetype: 'image/png', content: VALID_PNG_BUF }]);
    const t4Resub = await request({ method: 'POST', path: `/api/tickets/bookings/status/${t2Token}/resubmit` }, t4ResubMp.body, { 'Content-Type': t4ResubMp.contentType });
    assert(t4Resub.status === 200 && t4Resub.json?.booking?.paymentStatus === 'PAYMENT_UNDER_REVIEW', 'TEST 4b: Participant resubmits corrected screenshot -> PAYMENT_UNDER_REVIEW');
    const t4Approve = await request({ method: 'POST', path: `/api/admin/tickets/bookings/${t2RegId}/approve` }, {}, adminHeaders);
    assert(t4Approve.status === 200 && t4Approve.json?.ticket?.ticketNumber === 'AMC-003', 'TEST 4c: Re-approved registration assigned next sequential serial AMC-003');

    // TEST 5 & 6: Public QR verification -> Check-in -> Already Checked In
    const amc1Token = t3Approve.json.tickets[0].validationToken;
    const amcVerify1 = await request({ method: 'GET', path: `/api/tickets/verify/${amc1Token}` });
    assert(
      amcVerify1.status === 200 &&
      amcVerify1.json?.heading === 'VALID TICKET' &&
      amcVerify1.json?.ticket?.ticketNumber === 'AMC-001' &&
      amcVerify1.json?.ticket?.paymentStatusLabel === 'Verified' &&
      amcVerify1.json?.ticket?.entryStatusLabel === 'Not Checked In' &&
      !amcVerify1.raw.includes('9811100003') &&
      !amcVerify1.raw.includes('rishi.t3@example.com'),
      'TEST 5: QR verification shows VALID TICKET, AMC-001, Verified payment, Not Checked In, without leaking phone/email'
    );
    const verifyHtmlPage = await request({ method: 'GET', path: `/verify/${amc1Token}` });
    const paymentHtmlPage = await request({ method: 'GET', path: `/payment/${t3Token}` });
    assert(verifyHtmlPage.status === 200 && paymentHtmlPage.status === 200, 'Public /verify/:token and /payment/:token HTML pages serve cleanly');

    const [chk1, chk2] = await Promise.all([
      request({ method: 'POST', path: `/api/admin/tickets/verify/${amc1Token}/checkin` }, {}, adminHeaders),
      request({ method: 'POST', path: `/api/admin/tickets/verify/${amc1Token}/checkin` }, {}, adminHeaders)
    ]);
    assert(
      [chk1.status, chk2.status].includes(200) && [chk1.status, chk2.status].includes(409),
      'TEST 6a: Concurrent check-in allows exactly 1 admission and rejects second atomically (409)'
    );
    const amcVerifyAfter = await request({ method: 'GET', path: `/api/tickets/verify/${amc1Token}` });
    assert(
      amcVerifyAfter.status === 200 &&
      amcVerifyAfter.json?.heading === 'ALREADY CHECKED IN' &&
      amcVerifyAfter.json?.ticket?.entryStatusLabel === 'Already Checked In',
      'TEST 6b: Re-scanning QR displays ALREADY CHECKED IN'
    );
    const invalidVerify = await request({ method: 'GET', path: '/api/tickets/verify/invalid-nonexistent-token-999' });
    assert(invalidVerify.status === 404 && invalidVerify.json?.heading === 'INVALID TICKET', 'TEST 6c: Unknown QR token returns INVALID TICKET');

    // TEST 7: Concurrent approvals on multiple bookings assign strictly unique sequential serials (AMC-004, AMC-005)
    const [bA, bB] = await Promise.all([
      request({ method: 'POST', path: '/api/tickets/registrations' }, {
        eventSlug: upgSlug, customerName: 'Concur A', customerPhone: '9811100004', customerEmail: 'ca@example.com', city: 'Pune', ticketTypeKey: 'single', quantity: 1, performerSelectionMode: 'experience'
      }),
      request({ method: 'POST', path: '/api/tickets/registrations' }, {
        eventSlug: upgSlug, customerName: 'Concur B', customerPhone: '9811100005', customerEmail: 'cb@example.com', city: 'Goa', ticketTypeKey: 'single', quantity: 1, performerSelectionMode: 'experience'
      })
    ]);
    const proofA = buildMultipart({}, [{ fieldname: 'screenshot', filename: 'pa.png', mimetype: 'image/png', content: VALID_PNG_BUF }]);
    const proofB = buildMultipart({}, [{ fieldname: 'screenshot', filename: 'pb.png', mimetype: 'image/png', content: VALID_PNG_BUF }]);
    await Promise.all([
      request({ method: 'POST', path: `/api/tickets/registrations/${bA.json.statusToken}/payment-proof` }, proofA.body, { 'Content-Type': proofA.contentType }),
      request({ method: 'POST', path: `/api/tickets/registrations/${bB.json.statusToken}/payment-proof` }, proofB.body, { 'Content-Type': proofB.contentType })
    ]);
    const [appA, appB] = await Promise.all([
      request({ method: 'POST', path: `/api/admin/tickets/bookings/${bA.json.registrationId}/approve` }, {}, adminHeaders),
      request({ method: 'POST', path: `/api/admin/tickets/bookings/${bB.json.registrationId}/approve` }, {}, adminHeaders)
    ]);
    const issuedSet = new Set([appA.json?.ticket?.ticketNumber, appB.json?.ticket?.ticketNumber]);
    assert(
      appA.status === 200 && appB.status === 200 && issuedSet.has('AMC-004') && issuedSet.has('AMC-005') && issuedSet.size === 2,
      'TEST 7: Simultaneous approvals generate unique sequential AMC-004 and AMC-005 with zero duplicates'
    );

    // TEST 8: Fresh Admin list & totals remain consistent across reloads
    const freshAdminList = await request({ method: 'GET', path: `/api/admin/tickets/bookings?eventSlug=${upgSlug}` }, null, adminHeaders);
    assert(
      freshAdminList.status === 200 &&
      freshAdminList.json?.stats?.totalTicketsIssued === 5 &&
      freshAdminList.json?.stats?.approvedPayments === 4,
      'TEST 8: Admin stats & sequential ticket totals persist accurately (5 tickets across 4 approved registrations)'
    );

    // TEST 9: Admin Visibility Regression (Screenshot upload appears across All Events, Pending Under Review, Overview & Events APIs)
    const visReg = await request({ method: 'POST', path: '/api/tickets/registrations' }, {
      eventSlug: upgSlug,
      customerName: 'Admin Visibility Check',
      customerPhone: '9811100099',
      customerEmail: 'vis.check@example.com',
      city: 'Delhi',
      ticketTypeKey: 'single',
      quantity: 1,
      performerSelectionMode: 'experience'
    });
    assert(visReg.status === 201 && visReg.json?.registrationId, 'TEST 9a: Registration created for Admin Visibility test');

    const visProof = buildMultipart({}, [{ fieldname: 'screenshot', filename: 'vis.png', mimetype: 'image/png', content: VALID_PNG_BUF }]);
    const visUpload = await request(
      { method: 'POST', path: `/api/tickets/registrations/${visReg.json.statusToken}/payment-proof` },
      visProof.body,
      { 'Content-Type': visProof.contentType }
    );
    assert(visUpload.status === 200 && visUpload.json?.booking?.paymentStatus === 'PAYMENT_UNDER_REVIEW', 'TEST 9b: Screenshot uploaded transitions to PAYMENT_UNDER_REVIEW');

    const [allEventsPending, allPendingGroup, adminOverviewRes, adminEventsRes, adminJsRes] = await Promise.all([
      request({ method: 'GET', path: '/api/admin/tickets/bookings?paymentStatus=PAYMENT_UNDER_REVIEW' }, null, adminHeaders),
      request({ method: 'GET', path: `/api/admin/tickets/bookings?eventSlug=${upgSlug}&paymentStatus=ALL_PENDING` }, null, adminHeaders),
      request({ method: 'GET', path: `/api/admin/overview?eventId=${upgSlug}` }, null, adminHeaders),
      request({ method: 'GET', path: '/api/admin/events' }, null, adminHeaders),
      request({ method: 'GET', path: '/js/admin.js' })
    ]);

    assert(
      allEventsPending.status === 200 &&
      allEventsPending.json?.bookings?.some(b => b.bookingId === visReg.json.registrationId && b.hasScreenshot === true),
      'TEST 9c: Registration with uploaded screenshot immediately appears in global Payment Under Review query (no eventSlug filter)'
    );
    assert(
      allPendingGroup.status === 200 &&
      allPendingGroup.json?.bookings?.some(b => b.bookingId === visReg.json.registrationId) &&
      !allPendingGroup.json?.bookings?.some(b => b.paymentStatus === 'PAYMENT_APPROVED'),
      'TEST 9d: ALL_PENDING filter includes unapproved/under-review/awaiting/expired and excludes approved'
    );
    assert(
      adminOverviewRes.status === 200 &&
      adminOverviewRes.json?.stats?.ticketBookings?.underReview >= 1 &&
      adminOverviewRes.json?.stats?.pending >= 1,
      'TEST 9e: /api/admin/overview includes ticketBookings.underReview in stats.pending'
    );
    const upgEventRow = (adminEventsRes.json?.events || []).find(e => e.slug === upgSlug);
    assert(
      adminEventsRes.status === 200 &&
      upgEventRow &&
      upgEventRow.ticketUnderReviewCount >= 1 &&
      upgEventRow.registrationCount >= 5,
      'TEST 9f: /api/admin/events surfaces ticketUnderReviewCount and total registrationCount'
    );
    assert(
      adminJsRes.status === 200 &&
      !adminJsRes.raw.includes("switchTab(") &&
      !adminJsRes.raw.includes("tsEventFilter')?.value || activeAdminEventId") &&
      adminJsRes.raw.includes('loadPendingTickets') &&
      adminJsRes.raw.includes('hydrateTicketScreenshots'),
      'TEST 9g: admin.js uses showTab, respects All Events dropdown without activeAdminEventId override, and loads pending ticket proofs'
    );

  } finally {
    // Cleanup test records
    try {
      const slugs = [enabledSlug, disabledSlug, concurSlug, `${testPrefix}-ext-cta`, `${testPrefix}-none-cta`, `${testPrefix}-adhure-musafir-169`, `${testPrefix}-amc-upg`];
      if (pool) {
        for (const s of slugs) {
          await pool.query(`DELETE FROM ticket_validation_logs WHERE event_slug = $1`, [s]).catch(() => {});
          await pool.query(`DELETE FROM issued_tickets WHERE event_slug = $1`, [s]).catch(() => {});
          await pool.query(`DELETE FROM ticket_booking_performers WHERE event_slug = $1`, [s]).catch(() => {});
          await pool.query(`DELETE FROM ticket_bookings WHERE event_slug = $1`, [s]).catch(() => {});
          await pool.query(`DELETE FROM event_ticket_types WHERE event_slug = $1`, [s]).catch(() => {});
          await pool.query(`DELETE FROM event_ticket_configs WHERE event_slug = $1`, [s]).catch(() => {});
          await pool.query(`DELETE FROM events WHERE slug = $1`, [s]).catch(() => {});
        }
      }
      const store = getLocalStore();
      store.events = (store.events || []).filter(e => !slugs.includes(e.slug));
      store.eventTicketConfigs = (store.eventTicketConfigs || []).filter(c => !slugs.includes(c.event_slug));
      store.eventTicketTypes = (store.eventTicketTypes || []).filter(t => !slugs.includes(t.event_slug));
      store.ticketBookings = (store.ticketBookings || []).filter(b => !slugs.includes(b.event_slug));
      store.ticketBookingPerformers = (store.ticketBookingPerformers || []).filter(p => !slugs.includes(p.event_slug));
      store.issuedTickets = (store.issuedTickets || []).filter(t => !slugs.includes(t.event_slug));
      store.ticketValidationLogs = (store.ticketValidationLogs || []).filter(l => !slugs.includes(l.event_slug));
      saveLocalStore();

      // Remove test files created in storage/private-proofs & uploads/event-assets
      const privDir = path.join(__dirname, '..', 'storage', 'private-proofs');
      if (fs.existsSync(privDir)) {
        for (const f of fs.readdirSync(privDir)) {
          if (f.includes(testPrefix) || f.startsWith('OC-TKT-')) {
            try { fs.unlinkSync(path.join(privDir, f)); } catch (_) {}
          }
        }
      }
    } catch (_) {}

    if (serverInstance) serverInstance.close();
  }

  console.log('\n------------------------------------------------------');
  console.log(`Ticketing System Results: ${passed} passed, ${failed} failed`);
  console.log('------------------------------------------------------\n');
  return failed === 0;
}

if (require.main === module) {
  runTicketingTests().then(ok => process.exit(ok ? 0 : 1)).catch(err => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = runTicketingTests;
