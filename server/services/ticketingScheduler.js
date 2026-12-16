/**
 * Offstage Creators — Automated 30-Minute Payment Expiration & Reminder Scheduler
 * Safe for both standalone long-running Node processes (setInterval) and
 * serverless cron triggers (Vercel Cron / external cron via GET /api/cron/process-expired-payments).
 */
const { getEventBySlug } = require('../db');
const ticketingDb = require('./ticketingDb');
const emailService = require('./email');

let lastSweepAt = 0;

async function runExpiredPaymentSweep({ force = false, nowOverride = null } = {}) {
  const nowMs = Date.now();
  if (!force && nowMs - lastSweepAt < 15000) {
    return { skipped: true, expiredCount: 0, remindersDispatched: 0 };
  }
  lastSweepAt = nowMs;

  const eventCache = new Map();
  const result = await ticketingDb.processExpiredPaymentRegistrations({
    nowOverride,
    async sendReminderFn(booking) {
      let evt = eventCache.get(booking.event_slug);
      if (evt === undefined) {
        evt = await getEventBySlug(booking.event_slug).catch(() => null);
        eventCache.set(booking.event_slug, evt || null);
      }
      await emailService.sendTicketPaymentExpiredReminderEmail({
        booking,
        event: evt || {}
      });
    }
  });

  return result;
}

module.exports = {
  runExpiredPaymentSweep
};
