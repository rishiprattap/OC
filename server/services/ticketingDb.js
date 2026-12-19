/**
 * Offstage Creators — Ticketing Database Service
 * Handles all ticketing schema queries, atomic inventory deduction,
 * concurrency-safe payment approval, and local-store fallback for dev/tests.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pool, ensureSchema, getLocalStore, saveLocalStore, getEventBySlug } = require('../db');

let ticketingSchemaPromise = null;
async function ensureTicketingSchema() {
  await ensureSchema();
  if (!pool) return;
  if (!ticketingSchemaPromise) {
    ticketingSchemaPromise = (async () => {
      const migrationFiles = ['001_ticketing_schema.sql', '002_ticketing_upgrade.sql'];
      for (const file of migrationFiles) {
        const migrationPath = path.join(__dirname, '..', 'migrations', file);
        if (!fs.existsSync(migrationPath)) continue;
        const sql = fs.readFileSync(migrationPath, 'utf8').replace(/--[^\r\n]*/g, '');
        const stmts = sql.split(';').map(s => s.trim()).filter(Boolean);
        for (const stmt of stmts) {
          await pool.query(stmt);
        }
      }
      // Drop legacy cross-table FK if an earlier deployment created it with case-sensitive mismatch
      await pool.query(`ALTER TABLE event_ticket_configs DROP CONSTRAINT IF EXISTS event_ticket_configs_event_slug_fkey`).catch(() => {});
      await pool.query(`ALTER TABLE event_ticket_types DROP CONSTRAINT IF EXISTS event_ticket_types_event_slug_fkey`).catch(() => {});

      // One-time migration for Adhure Musafir Single Pass ticket price -> ₹169
      await pool.query(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          name TEXT PRIMARY KEY,
          applied_at TEXT NOT NULL
        )
      `).catch(() => {});
      const migCheck = await pool.query(
        `SELECT name FROM schema_migrations WHERE name = $1`,
        ['adhure_musafir_20dec_single_pass_169_v1']
      ).catch(() => ({ rows: [] }));
      if (!migCheck.rows || migCheck.rows.length === 0) {
        const nowIso = new Date().toISOString();
        await pool.query(
          `UPDATE event_ticket_types
           SET price = 169, updated_at = $1
           WHERE lower(event_slug) IN ('adhure-musafir-20dec', 'delhi-adhure-musafir-2026')
             AND type_key = 'single'`,
          [nowIso]
        ).catch(() => {});
        await pool.query(
          `UPDATE event_ticket_configs
           SET payment_instructions = REPLACE(REPLACE(COALESCE(payment_instructions, ''), '₹199', '₹169'), '199', '169'),
               updated_at = $1
           WHERE lower(event_slug) IN ('adhure-musafir-20dec', 'delhi-adhure-musafir-2026')
             AND payment_instructions LIKE '%199%'`,
          [nowIso]
        ).catch(() => {});
        await pool.query(
          `INSERT INTO schema_migrations (name, applied_at) VALUES ($1, $2) ON CONFLICT (name) DO NOTHING`,
          ['adhure_musafir_20dec_single_pass_169_v1', nowIso]
        ).catch(() => {});
      }
    })().catch(err => {
      ticketingSchemaPromise = null;
      console.warn('[TicketingDB] Schema init notice:', err.message);
    });
  }
  await ticketingSchemaPromise;
}

// ─── In-Process Mutex for Local Store Concurrency Protection ──────────────────
let localMutexChain = Promise.resolve();
function withLocalMutex(fn) {
  const next = localMutexChain.then(() => fn());
  localMutexChain = next.catch(() => {});
  return next;
}

function generateBookingId() {
  return `OC-TKT-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
}

function generateSecureToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('hex');
}

function hashToken(rawToken) {
  return crypto.createHash('sha256').update(String(rawToken || '')).digest('hex');
}

function sanitizeTicketPrefix(rawPrefix, fallbackSlug = '') {
  const clean = String(rawPrefix || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 8);
  if (clean.length >= 2) return clean;

  // Derive neat prefix from event slug initials if custom prefix omitted
  const words = String(fallbackSlug || '')
    .replace(/[^a-zA-Z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(w => w && !/^\d+$/.test(w));
  if (words.length >= 2) {
    const initials = words.map(w => w[0]).join('').toUpperCase().slice(0, 4);
    if (initials.length >= 2) return initials;
  } else if (words.length === 1 && words[0].length >= 2) {
    return words[0].toUpperCase().slice(0, 3);
  }
  return 'OC';
}

function formatTicketSerial(prefix, seqNum) {
  const cleanPrefix = sanitizeTicketPrefix(prefix);
  const numStr = String(Math.max(1, parseInt(seqNum, 10) || 1)).padStart(3, '0');
  return `${cleanPrefix}-${numStr}`;
}

function safeJsonParse(val, fallback) {
  if (val === null || val === undefined) return fallback;
  if (typeof val !== 'string') return val;
  try {
    return JSON.parse(val);
  } catch (_) {
    return fallback;
  }
}

function computeTicketingAvailability(cfg, ticketTypes = [], now = new Date()) {
  if (!cfg || Number(cfg.ticketing_enabled) !== 1) {
    return {
      status: 'DISABLED',
      isAvailable: false,
      reason: 'Ticket sales are not enabled for this event.',
      totalCapacity: 0,
      totalSold: 0,
      singleSold: 0,
      coupleSold: 0,
      remainingInventory: 0
    };
  }

  const singleType = ticketTypes.find(t => t.type_key === 'single');
  const coupleType = ticketTypes.find(t => t.type_key === 'couple');

  const singleSold = Number(singleType?.sold_quantity || 0);
  const coupleSold = Number(coupleType?.sold_quantity || 0);
  const totalSold = singleSold + coupleSold;

  const totalCapacity = Number(cfg.total_capacity || 0);
  let remainingInventory = 0;

  if (totalCapacity > 0) {
    remainingInventory = Math.max(0, totalCapacity - totalSold);
  } else {
    // Sum remaining of enabled ticket types if totalCapacity is 0 (unlimited overall cap)
    remainingInventory = ticketTypes
      .filter(t => Number(t.enabled) === 1)
      .reduce((acc, t) => acc + Math.max(0, Number(t.available_quantity || 0) - Number(t.sold_quantity || 0)), 0);
  }

  const enabledTypes = ticketTypes.filter(t => Number(t.enabled) === 1);
  const hasEnabledType = enabledTypes.length > 0;
  const anyTypeHasStock = enabledTypes.some(t => {
    const qty = Number(t.available_quantity || 0);
    const sold = Number(t.sold_quantity || 0);
    return qty === 0 ? (totalCapacity > 0 ? remainingInventory > 0 : true) : (qty - sold > 0);
  });

  if (Number(cfg.sales_closed_manual) === 1) {
    return {
      status: 'MANUALLY_CLOSED',
      isAvailable: false,
      reason: 'Ticket sales have been closed by the organizer.',
      totalCapacity,
      totalSold,
      singleSold,
      coupleSold,
      remainingInventory
    };
  }

  if (cfg.sales_open_at) {
    const openDate = new Date(cfg.sales_open_at);
    if (!isNaN(openDate.getTime()) && now < openDate) {
      return {
        status: 'NOT_STARTED',
        isAvailable: false,
        reason: `Ticket sales open on ${cfg.sales_open_at}.`,
        totalCapacity,
        totalSold,
        singleSold,
        coupleSold,
        remainingInventory
      };
    }
  }

  if (cfg.sales_close_at) {
    const closeDate = new Date(cfg.sales_close_at);
    if (!isNaN(closeDate.getTime()) && now > closeDate) {
      return {
        status: 'SALES_ENDED',
        isAvailable: false,
        reason: 'Ticket sales period has ended.',
        totalCapacity,
        totalSold,
        singleSold,
        coupleSold,
        remainingInventory
      };
    }
  }

  if (!hasEnabledType || (totalCapacity > 0 && remainingInventory <= 0) || !anyTypeHasStock) {
    return {
      status: 'SOLD_OUT',
      isAvailable: false,
      reason: 'Tickets are sold out for this event.',
      totalCapacity,
      totalSold,
      singleSold,
      coupleSold,
      remainingInventory: 0
    };
  }

  return {
    status: 'OPEN',
    isAvailable: true,
    reason: 'Ticket sales are open.',
    totalCapacity,
    totalSold,
    singleSold,
    coupleSold,
    remainingInventory
  };
}

function formatTicketingConfigOutput(cfg, types = []) {
  if (!cfg) {
    return {
      enabled: false,
      totalCapacity: 0,
      salesClosedManual: false,
      salesOpenAt: '',
      salesCloseAt: '',
      hostsPerformers: [],
      upiId: '',
      payeeName: '',
      paymentQrUrl: '',
      paymentInstructions: '',
      manualVerificationEnabled: true,
      allowCoupleSecondAttendee: true,
      coupleSecondAttendeeRequired: false,
      ticketPrefix: 'OC',
      ticketCounter: 0,
      ticketTypes: [
        { typeKey: 'single', enabled: true, name: 'Single Pass', price: 499, availableQuantity: 100, soldQuantity: 0, remainingQuantity: 100, admitsCount: 1, description: '' },
        { typeKey: 'couple', enabled: true, name: 'Couple Pass', price: 899, availableQuantity: 50, soldQuantity: 0, remainingQuantity: 50, admitsCount: 2, description: '' }
      ],
      availability: computeTicketingAvailability(null, [])
    };
  }

  const hostsPerformers = safeJsonParse(cfg.hosts_performers, []);
  const availability = computeTicketingAvailability(cfg, types);

  const mappedTypes = types
    .slice()
    .sort((a, b) => (a.display_order || 0) - (b.display_order || 0))
    .map(t => {
      const availQty = Number(t.available_quantity || 0);
      const soldQty = Number(t.sold_quantity || 0);
      let remaining = availQty > 0 ? Math.max(0, availQty - soldQty) : availability.remainingInventory;
      if (Number(cfg.total_capacity || 0) > 0) {
        remaining = Math.min(remaining, availability.remainingInventory);
      }
      return {
        id: t.id,
        typeKey: t.type_key,
        enabled: Number(t.enabled) === 1,
        name: t.name,
        price: Number(t.price || 0),
        availableQuantity: availQty,
        soldQuantity: soldQty,
        remainingQuantity: remaining,
        admitsCount: Number(t.admits_count || (t.type_key === 'couple' ? 2 : 1)),
        description: t.description || ''
      };
    });

  return {
    enabled: Number(cfg.ticketing_enabled) === 1,
    totalCapacity: Number(cfg.total_capacity || 0),
    salesClosedManual: Number(cfg.sales_closed_manual) === 1,
    salesOpenAt: cfg.sales_open_at || '',
    salesCloseAt: cfg.sales_close_at || '',
    hostsPerformers: Array.isArray(hostsPerformers) ? hostsPerformers : [],
    upiId: cfg.upi_id || '',
    payeeName: cfg.payee_name || '',
    paymentQrUrl: cfg.payment_qr_url || '',
    paymentInstructions: cfg.payment_instructions || '',
    manualVerificationEnabled: Number(cfg.manual_verification_enabled) !== 0,
    allowCoupleSecondAttendee: Number(cfg.allow_couple_second_attendee) !== 0,
    coupleSecondAttendeeRequired: Number(cfg.couple_second_attendee_required) === 1,
    ticketPrefix: sanitizeTicketPrefix(cfg.ticket_prefix, cfg.event_slug),
    ticketCounter: Number(cfg.ticket_counter || 0),
    ticketTypes: mappedTypes,
    availability
  };
}

// ─── Config Read / Write ──────────────────────────────────────────────────────

async function getEventTicketingConfig(eventSlug) {
  if (!eventSlug) return formatTicketingConfigOutput(null, []);
  const cleanSlug = String(eventSlug).trim().toLowerCase();
  await ensureTicketingSchema();

  if (pool) {
    try {
      const cfgRes = await pool.query(`SELECT * FROM event_ticket_configs WHERE lower(event_slug) = $1 LIMIT 1`, [cleanSlug]);
      const cfg = cfgRes.rows[0] || null;
      const typesRes = await pool.query(`SELECT * FROM event_ticket_types WHERE lower(event_slug) = $1 ORDER BY display_order ASC, id ASC`, [cleanSlug]);
      return formatTicketingConfigOutput(cfg, typesRes.rows || []);
    } catch (err) {
      console.warn('[TicketingDB] Postgres getEventTicketingConfig fallback:', err.message);
    }
  }

  const store = getLocalStore();
  const cfg = (store.eventTicketConfigs || []).find(c => String(c.event_slug).toLowerCase() === cleanSlug) || null;
  const types = (store.eventTicketTypes || []).filter(t => String(t.event_slug).toLowerCase() === cleanSlug);
  return formatTicketingConfigOutput(cfg, types);
}

async function upsertEventTicketingConfig(eventSlug, input = {}) {
  const cleanSlug = String(eventSlug).trim().toLowerCase();
  const now = new Date().toISOString();
  await ensureTicketingSchema();

  const ticketingEnabled = input.enabled ? 1 : 0;
  const totalCapacity = Math.max(0, parseInt(input.totalCapacity, 10) || 0);
  const salesClosedManual = input.salesClosedManual ? 1 : 0;
  const salesOpenAt = (input.salesOpenAt && typeof input.salesOpenAt === 'string' ? input.salesOpenAt.trim() : '') || null;
  const salesCloseAt = (input.salesCloseAt && typeof input.salesCloseAt === 'string' ? input.salesCloseAt.trim() : '') || null;
  const hostsPerformersArr = Array.isArray(input.hostsPerformers)
    ? input.hostsPerformers.map(s => String(s || '').trim()).filter(Boolean)
    : [];
  const hostsPerformersJson = JSON.stringify(hostsPerformersArr);
  const upiId = String(input.upiId || '').trim();
  const payeeName = String(input.payeeName || '').trim();
  const paymentQrUrl = String(input.paymentQrUrl || '').trim();
  const paymentInstructions = String(input.paymentInstructions || '').trim();
  const manualVerificationEnabled = input.manualVerificationEnabled !== false ? 1 : 0;
  const allowCoupleSecondAttendee = input.allowCoupleSecondAttendee !== false ? 1 : 0;
  const coupleSecondAttendeeRequired = input.coupleSecondAttendeeRequired ? 1 : 0;
  const ticketPrefix = input.ticketPrefix !== undefined && String(input.ticketPrefix || '').trim()
    ? sanitizeTicketPrefix(input.ticketPrefix, cleanSlug)
    : sanitizeTicketPrefix('', cleanSlug);

  const incomingTypes = Array.isArray(input.ticketTypes) ? input.ticketTypes : [];
  const singleIn = incomingTypes.find(t => t.typeKey === 'single') || input.singlePass || {};
  const coupleIn = incomingTypes.find(t => t.typeKey === 'couple') || input.couplePass || {};

  const safePrice = (v, def) => {
    if (v === undefined || v === null || v === '') return def;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? Math.round(n) : def;
  };
  const safeQty = (v, def) => {
    if (v === undefined || v === null || v === '') return def;
    const n = parseInt(v, 10);
    return Number.isFinite(n) && n >= 0 ? n : def;
  };

  const normalizedTypes = [
    {
      type_key: 'single',
      enabled: singleIn.enabled !== false ? 1 : 0,
      name: String(singleIn.name || 'Single Pass').trim() || 'Single Pass',
      price: safePrice(singleIn.price, 499),
      available_quantity: safeQty(singleIn.availableQuantity, 100),
      admits_count: 1,
      description: String(singleIn.description || '').trim(),
      display_order: 1
    },
    {
      type_key: 'couple',
      enabled: coupleIn.enabled !== false ? 1 : 0,
      name: String(coupleIn.name || 'Couple Pass').trim() || 'Couple Pass',
      price: safePrice(coupleIn.price, 899),
      available_quantity: safeQty(coupleIn.availableQuantity, 50),
      admits_count: 2,
      description: String(coupleIn.description || '').trim(),
      display_order: 2
    }
  ];

  if (pool) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO event_ticket_configs (
          event_slug, ticketing_enabled, total_capacity, sales_closed_manual,
          sales_open_at, sales_close_at, hosts_performers, upi_id, payee_name,
          payment_qr_url, payment_instructions, manual_verification_enabled,
          allow_couple_second_attendee, couple_second_attendee_required, ticket_prefix, ticket_counter, created_at, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,0,$16,$17)
        ON CONFLICT (event_slug) DO UPDATE SET
          ticketing_enabled = EXCLUDED.ticketing_enabled,
          total_capacity = EXCLUDED.total_capacity,
          sales_closed_manual = EXCLUDED.sales_closed_manual,
          sales_open_at = EXCLUDED.sales_open_at,
          sales_close_at = EXCLUDED.sales_close_at,
          hosts_performers = EXCLUDED.hosts_performers,
          upi_id = EXCLUDED.upi_id,
          payee_name = EXCLUDED.payee_name,
          payment_qr_url = EXCLUDED.payment_qr_url,
          payment_instructions = EXCLUDED.payment_instructions,
          manual_verification_enabled = EXCLUDED.manual_verification_enabled,
          allow_couple_second_attendee = EXCLUDED.allow_couple_second_attendee,
          couple_second_attendee_required = EXCLUDED.couple_second_attendee_required,
          ticket_prefix = CASE WHEN $18 THEN EXCLUDED.ticket_prefix ELSE COALESCE(event_ticket_configs.ticket_prefix, EXCLUDED.ticket_prefix) END,
          updated_at = EXCLUDED.updated_at`,
        [
          cleanSlug, ticketingEnabled, totalCapacity, salesClosedManual,
          salesOpenAt, salesCloseAt, hostsPerformersJson, upiId, payeeName,
          paymentQrUrl, paymentInstructions, manualVerificationEnabled,
          allowCoupleSecondAttendee, coupleSecondAttendeeRequired, ticketPrefix, now, now,
          Boolean(input.ticketPrefix !== undefined && String(input.ticketPrefix || '').trim())
        ]
      );

      for (const tt of normalizedTypes) {
        await client.query(
          `INSERT INTO event_ticket_types (
            event_slug, type_key, enabled, name, price, available_quantity,
            sold_quantity, admits_count, description, display_order, created_at, updated_at
          ) VALUES ($1,$2,$3,$4,$5,$6,0,$7,$8,$9,$10,$11)
          ON CONFLICT (event_slug, type_key) DO UPDATE SET
            enabled = EXCLUDED.enabled,
            name = EXCLUDED.name,
            price = EXCLUDED.price,
            available_quantity = EXCLUDED.available_quantity,
            admits_count = EXCLUDED.admits_count,
            description = EXCLUDED.description,
            display_order = EXCLUDED.display_order,
            updated_at = EXCLUDED.updated_at`,
          [
            cleanSlug, tt.type_key, tt.enabled, tt.name, tt.price, tt.available_quantity,
            tt.admits_count, tt.description, tt.display_order, now, now
          ]
        );
      }
      await client.query('COMMIT');
      return getEventTicketingConfig(cleanSlug);
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  return withLocalMutex(async () => {
    const store = getLocalStore();
    store.eventTicketConfigs = store.eventTicketConfigs || [];
    store.eventTicketTypes = store.eventTicketTypes || [];

    const existingIdx = store.eventTicketConfigs.findIndex(c => String(c.event_slug).toLowerCase() === cleanSlug);
    const existingCfg = existingIdx !== -1 ? store.eventTicketConfigs[existingIdx] : null;
    const resolvedPrefix = (input.ticketPrefix !== undefined && String(input.ticketPrefix || '').trim())
      ? ticketPrefix
      : (existingCfg?.ticket_prefix || ticketPrefix);
    const cfgRecord = {
      id: existingCfg ? existingCfg.id : (store.eventTicketConfigs.reduce((m, c) => Math.max(m, c.id || 0), 0) + 1),
      event_slug: cleanSlug,
      ticketing_enabled: ticketingEnabled,
      total_capacity: totalCapacity,
      sales_closed_manual: salesClosedManual,
      sales_open_at: salesOpenAt,
      sales_close_at: salesCloseAt,
      hosts_performers: hostsPerformersJson,
      upi_id: upiId,
      payee_name: payeeName,
      payment_qr_url: paymentQrUrl,
      payment_instructions: paymentInstructions,
      manual_verification_enabled: manualVerificationEnabled,
      allow_couple_second_attendee: allowCoupleSecondAttendee,
      couple_second_attendee_required: coupleSecondAttendeeRequired,
      ticket_prefix: resolvedPrefix,
      ticket_counter: Number(existingCfg?.ticket_counter || 0),
      created_at: existingCfg ? existingCfg.created_at : now,
      updated_at: now
    };

    if (existingIdx !== -1) store.eventTicketConfigs[existingIdx] = cfgRecord;
    else store.eventTicketConfigs.push(cfgRecord);

    for (const tt of normalizedTypes) {
      const tIdx = store.eventTicketTypes.findIndex(t => String(t.event_slug).toLowerCase() === cleanSlug && t.type_key === tt.type_key);
      if (tIdx !== -1) {
        store.eventTicketTypes[tIdx] = {
          ...store.eventTicketTypes[tIdx],
          ...tt,
          updated_at: now
        };
      } else {
        const nextId = store.eventTicketTypes.reduce((m, t) => Math.max(m, t.id || 0), 0) + 1;
        store.eventTicketTypes.push({
          id: nextId,
          event_slug: cleanSlug,
          sold_quantity: 0,
          ...tt,
          created_at: now,
          updated_at: now
        });
      }
    }

    saveLocalStore();
    const types = store.eventTicketTypes.filter(t => String(t.event_slug).toLowerCase() === cleanSlug);
    return formatTicketingConfigOutput(cfgRecord, types);
  });
}

// ─── Booking Creation & Pre-Payment Registration ──────────────────────────────

function isApprovedStatus(paymentStatus, bookingStatus) {
  const p = String(paymentStatus || '').toUpperCase();
  const b = String(bookingStatus || '').toUpperCase();
  return ['PAID', 'PAYMENT_APPROVED'].includes(p) || ['CONFIRMED', 'PAYMENT_APPROVED'].includes(b);
}

function isRejectedStatus(paymentStatus, bookingStatus) {
  const p = String(paymentStatus || '').toUpperCase();
  const b = String(bookingStatus || '').toUpperCase();
  return ['REJECTED', 'PAYMENT_REJECTED'].includes(p) || ['REJECTED', 'PAYMENT_REJECTED'].includes(b);
}

function isUnderReviewStatus(paymentStatus, bookingStatus) {
  const p = String(paymentStatus || '').toUpperCase();
  const b = String(bookingStatus || '').toUpperCase();
  return ['PAYMENT_UNDER_REVIEW', 'PENDING'].includes(p) || ['PAYMENT_UNDER_REVIEW', 'PENDING_VERIFICATION'].includes(b);
}

async function createTicketBooking(input) {
  await ensureTicketingSchema();
  const cleanSlug = String(input.eventSlug || '').trim().toLowerCase();
  const cleanEmail = String(input.customerEmail || '').trim().toLowerCase();
  const cleanPhone = String(input.customerPhone || '').replace(/\D/g, '');
  const cleanName = String(input.customerName || '').trim();
  const cleanCity = String(input.city || '').trim();
  const cleanInstagram = String(input.instagram || '').trim().replace(/^@+/, '');
  const ticketTypeKey = String(input.ticketTypeKey || '').trim().toLowerCase();
  const quantity = Math.max(1, parseInt(input.quantity, 10) || 1);
  const secondAttendeeName = input.secondAttendeeName ? String(input.secondAttendeeName).trim() : null;
  const performerSelectionMode = ['specific', 'experience', 'all'].includes(input.performerSelectionMode)
    ? input.performerSelectionMode
    : 'specific';
  const selectedPerformers = Array.isArray(input.selectedPerformers)
    ? input.selectedPerformers.map(p => String(p || '').trim()).filter(Boolean)
    : [];
  const utrNumber = input.utrNumber ? String(input.utrNumber).trim().toUpperCase() : null;
  const idempotencyKey = input.idempotencyKey ? String(input.idempotencyKey).trim() : null;
  const awaitingPayment = Boolean(input.awaitingPayment);
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const windowMinutes = Math.max(1, Number(input.paymentWindowMinutes || 30));
  const paymentDeadline = awaitingPayment
    ? new Date(nowMs + windowMinutes * 60 * 1000).toISOString()
    : null;

  const runTx = async (ctx) => {
    // 1. Idempotency check
    if (idempotencyKey) {
      const existingIdem = await ctx.getBookingByIdempotency(cleanSlug, idempotencyKey);
      if (existingIdem) {
        return { booking: existingIdem, deduplicated: true };
      }
    }

    // 2. Load config & ticket types (locked for update in Postgres)
    const { cfg, types } = await ctx.getLockedTicketingState(cleanSlug);
    const availability = computeTicketingAvailability(cfg, types);
    if (!availability.isAvailable) {
      const err = new Error(availability.reason || 'Ticket sales are currently closed for this event.');
      err.status = availability.status === 'SOLD_OUT' ? 409 : 403;
      err.code = availability.status;
      throw err;
    }

    const chosenType = types.find(t => t.type_key === ticketTypeKey);
    if (!chosenType || Number(chosenType.enabled) !== 1) {
      const err = new Error('Selected ticket pass is not available for this event.');
      err.status = 400;
      throw err;
    }

    // Check remaining inventory for type & event capacity
    const typeAvail = Number(chosenType.available_quantity || 0);
    const typeSold = Number(chosenType.sold_quantity || 0);
    const typeRemaining = typeAvail > 0 ? Math.max(0, typeAvail - typeSold) : availability.remainingInventory;

    if (typeAvail > 0 && quantity > typeRemaining) {
      const err = new Error(`Only ${typeRemaining} ${chosenType.name}(s) remaining.`);
      err.status = 409;
      err.code = 'INSUFFICIENT_INVENTORY';
      throw err;
    }
    if (Number(cfg.total_capacity || 0) > 0 && quantity > availability.remainingInventory) {
      const err = new Error(`Only ${availability.remainingInventory} ticket(s) remaining for this event.`);
      err.status = 409;
      err.code = 'INSUFFICIENT_INVENTORY';
      throw err;
    }

    // Couple pass second attendee validation
    if (ticketTypeKey === 'couple' && Number(cfg.allow_couple_second_attendee) !== 0 && Number(cfg.couple_second_attendee_required) === 1 && !secondAttendeeName) {
      const err = new Error('Second attendee name is required for Couple Pass.');
      err.status = 400;
      throw err;
    }

    // Duplicate UTR check (reject if used by another active/approved/review booking)
    if (utrNumber) {
      const dupUtr = await ctx.findActiveBookingByUtr(utrNumber);
      if (dupUtr) {
        const err = new Error('This UPI Transaction ID / UTR has already been submitted for another booking.');
        err.status = 409;
        err.code = 'DUPLICATE_UTR';
        throw err;
      }
    }

    // Server-side price calculation (NEVER trust client amounts)
    const unitPrice = Number(chosenType.price || 0);
    const totalAmount = unitPrice * quantity;
    const admitsCount = Number(chosenType.admits_count || (ticketTypeKey === 'couple' ? 2 : 1));
    const bookingId = generateBookingId();
    const statusToken = generateSecureToken(24);

    // Check payment requirement only for direct-with-proof booking path
    const manualVerif = Number(cfg.manual_verification_enabled) !== 0;
    if (!awaitingPayment && totalAmount > 0 && manualVerif) {
      if (!utrNumber || utrNumber.length < 6) {
        const err = new Error('Please enter a valid UPI Transaction ID / UTR (minimum 6 characters).');
        err.status = 400;
        throw err;
      }
      if (!input.screenshotRef) {
        const err = new Error('Payment screenshot is required.');
        err.status = 400;
        throw err;
      }
    }

    const performersList = performerSelectionMode === 'experience'
      ? ['Just here for the experience']
      : (performerSelectionMode === 'all' ? ['All performers'] : selectedPerformers);

    const initialStatus = awaitingPayment ? 'AWAITING_PAYMENT' : 'PAYMENT_UNDER_REVIEW';

    const bookingRow = await ctx.insertBooking({
      booking_id: bookingId,
      status_token: statusToken,
      event_slug: cleanSlug,
      user_id: input.userId || null,
      customer_name: cleanName,
      customer_phone: cleanPhone,
      customer_email: cleanEmail,
      city: cleanCity,
      instagram: cleanInstagram,
      ticket_type_id: chosenType.id,
      ticket_type_key: chosenType.type_key,
      ticket_type_name: chosenType.name,
      unit_price: unitPrice,
      quantity,
      total_amount: totalAmount,
      admits_count: admitsCount,
      second_attendee_name: ticketTypeKey === 'couple' ? secondAttendeeName : null,
      performer_selection_mode: performerSelectionMode,
      selected_performers_json: JSON.stringify(performersList),
      utr_number: utrNumber,
      amount_submitted: totalAmount,
      payment_screenshot_ref: input.screenshotRef || null,
      payment_screenshot_mime: input.screenshotMime || null,
      payment_screenshot_name: input.screenshotName || null,
      payment_status: initialStatus,
      booking_status: initialStatus,
      payment_deadline: paymentDeadline,
      payment_submitted_at: input.screenshotRef ? now : null,
      expired_at: null,
      reminder_sent_at: null,
      idempotency_key: idempotencyKey,
      created_at: now,
      updated_at: now
    });

    for (const pName of performersList) {
      await ctx.insertBookingPerformer({
        booking_id: bookingId,
        event_slug: cleanSlug,
        performer_name: pName,
        selection_type: performerSelectionMode === 'specific' ? 'performer' : performerSelectionMode,
        created_at: now
      });
    }

    return { booking: bookingRow, deduplicated: false };
  };

  if (pool) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const res = await runTx({
        async getBookingByIdempotency(slug, key) {
          const r = await client.query(`SELECT * FROM ticket_bookings WHERE event_slug = $1 AND idempotency_key = $2 LIMIT 1`, [slug, key]);
          return r.rows[0] || null;
        },
        async getLockedTicketingState(slug) {
          const cfgR = await client.query(`SELECT * FROM event_ticket_configs WHERE lower(event_slug) = $1 FOR UPDATE`, [slug]);
          const tR = await client.query(`SELECT * FROM event_ticket_types WHERE lower(event_slug) = $1 ORDER BY display_order ASC FOR UPDATE`, [slug]);
          return { cfg: cfgR.rows[0] || null, types: tR.rows || [] };
        },
        async findActiveBookingByUtr(utr) {
          const r = await client.query(
            `SELECT booking_id FROM ticket_bookings WHERE upper(utr_number) = $1 AND payment_status NOT IN ('REJECTED', 'PAYMENT_REJECTED', 'PAYMENT_EXPIRED') LIMIT 1`,
            [utr]
          );
          return r.rows[0] || null;
        },
        async insertBooking(b) {
          const r = await client.query(
            `INSERT INTO ticket_bookings (
              booking_id, status_token, event_slug, user_id, customer_name, customer_phone, customer_email,
              city, instagram,
              ticket_type_id, ticket_type_key, ticket_type_name, unit_price, quantity, total_amount,
              admits_count, second_attendee_name, performer_selection_mode, selected_performers_json,
              utr_number, amount_submitted, payment_screenshot_ref, payment_screenshot_mime, payment_screenshot_name,
              payment_status, booking_status, payment_deadline, payment_submitted_at, expired_at, reminder_sent_at,
              idempotency_key, created_at, updated_at
            ) VALUES (
              $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33
            ) RETURNING *`,
            [
              b.booking_id, b.status_token, b.event_slug, b.user_id, b.customer_name, b.customer_phone, b.customer_email,
              b.city, b.instagram,
              b.ticket_type_id, b.ticket_type_key, b.ticket_type_name, b.unit_price, b.quantity, b.total_amount,
              b.admits_count, b.second_attendee_name, b.performer_selection_mode, b.selected_performers_json,
              b.utr_number, b.amount_submitted, b.payment_screenshot_ref, b.payment_screenshot_mime, b.payment_screenshot_name,
              b.payment_status, b.booking_status, b.payment_deadline, b.payment_submitted_at, b.expired_at, b.reminder_sent_at,
              b.idempotency_key, b.created_at, b.updated_at
            ]
          );
          return r.rows[0];
        },
        async insertBookingPerformer(p) {
          await client.query(
            `INSERT INTO ticket_booking_performers (booking_id, event_slug, performer_name, selection_type, created_at)
             VALUES ($1,$2,$3,$4,$5)`,
            [p.booking_id, p.event_slug, p.performer_name, p.selection_type, p.created_at]
          );
        }
      });
      await client.query('COMMIT');
      return res;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  return withLocalMutex(async () => {
    const store = getLocalStore();
    store.eventTicketConfigs = store.eventTicketConfigs || [];
    store.eventTicketTypes = store.eventTicketTypes || [];
    store.ticketBookings = store.ticketBookings || [];
    store.ticketBookingPerformers = store.ticketBookingPerformers || [];

    const res = await runTx({
      async getBookingByIdempotency(slug, key) {
        return store.ticketBookings.find(b => String(b.event_slug).toLowerCase() === slug && b.idempotency_key === key) || null;
      },
      async getLockedTicketingState(slug) {
        const cfg = store.eventTicketConfigs.find(c => String(c.event_slug).toLowerCase() === slug) || null;
        const types = store.eventTicketTypes.filter(t => String(t.event_slug).toLowerCase() === slug);
        return { cfg, types };
      },
      async findActiveBookingByUtr(utr) {
        return store.ticketBookings.find(
          b => b.utr_number && String(b.utr_number).toUpperCase() === utr && !['REJECTED', 'PAYMENT_REJECTED', 'PAYMENT_EXPIRED'].includes(String(b.payment_status || '').toUpperCase())
        ) || null;
      },
      async insertBooking(b) {
        const id = store.ticketBookings.reduce((m, x) => Math.max(m, x.id || 0), 0) + 1;
        const row = { id, ...b };
        store.ticketBookings.push(row);
        return row;
      },
      async insertBookingPerformer(p) {
        const id = store.ticketBookingPerformers.reduce((m, x) => Math.max(m, x.id || 0), 0) + 1;
        store.ticketBookingPerformers.push({ id, ...p });
      }
    });
    saveLocalStore();
    return res;
  });
}

async function initiateTicketRegistration(input) {
  return createTicketBooking({ ...input, awaitingPayment: true });
}

// ─── Submit Payment Screenshot for Pre-Created Registration ───────────────────

async function submitRegistrationPaymentProof(statusToken, { utrNumber = null, screenshotRef, screenshotMime, screenshotName }) {
  await ensureTicketingSchema();
  const cleanToken = String(statusToken || '').trim();
  const cleanUtr = utrNumber ? String(utrNumber).trim().toUpperCase() : null;
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();

  const applySubmit = async (ctx) => {
    const booking = await ctx.lockByToken(cleanToken);
    if (!booking) {
      const err = new Error('Registration not found.');
      err.status = 404;
      throw err;
    }

    if (isApprovedStatus(booking.payment_status, booking.booking_status)) {
      const err = new Error('Payment has already been approved for this registration.');
      err.status = 409;
      err.code = 'ALREADY_APPROVED';
      throw err;
    }

    // Rejected + allow_resubmit=1 also uses upload cleanly if redirected to /payment/:token
    const isAllowedResubmit = isRejectedStatus(booking.payment_status, booking.booking_status) && Number(booking.allow_resubmit) === 1;
    if (isUnderReviewStatus(booking.payment_status, booking.booking_status) && booking.payment_screenshot_ref) {
      const err = new Error('Payment screenshot has already been submitted and is currently under review.');
      err.status = 409;
      err.code = 'ALREADY_SUBMITTED';
      throw err;
    }

    if (String(booking.payment_status || '').toUpperCase() === 'PAYMENT_EXPIRED') {
      const err = new Error('Your 30-minute payment window has expired. Please contact the organizer to reopen this registration.');
      err.status = 410;
      err.code = 'PAYMENT_EXPIRED';
      throw err;
    }

    if (
      String(booking.payment_status || '').toUpperCase() === 'AWAITING_PAYMENT' &&
      booking.payment_deadline &&
      new Date(booking.payment_deadline).getTime() <= nowMs
    ) {
      await ctx.markExpired(booking.id, now);
      const err = new Error('Your 30-minute payment window has expired. Please contact the organizer to reopen this registration.');
      err.status = 410;
      err.code = 'PAYMENT_EXPIRED';
      throw err;
    }

    if (!['AWAITING_PAYMENT', 'PENDING'].includes(String(booking.payment_status || '').toUpperCase()) && !isAllowedResubmit) {
      const err = new Error('Payment proof upload is not allowed for the current registration status.');
      err.status = 403;
      throw err;
    }

    if (cleanUtr) {
      const dup = await ctx.findDuplicateUtr(cleanUtr, booking.id);
      if (dup) {
        const err = new Error('This UPI Transaction ID / UTR has already been submitted for another registration.');
        err.status = 409;
        err.code = 'DUPLICATE_UTR';
        throw err;
      }
    }

    return ctx.updateSubmitted(booking.id, {
      utrNumber: cleanUtr || booking.utr_number || null,
      screenshotRef,
      screenshotMime,
      screenshotName,
      now
    });
  };

  if (pool) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const updated = await applySubmit({
        async lockByToken(tok) {
          const r = await client.query(`SELECT * FROM ticket_bookings WHERE status_token = $1 FOR UPDATE`, [tok]);
          return r.rows[0] || null;
        },
        async markExpired(id, ts) {
          await client.query(
            `UPDATE ticket_bookings SET payment_status = 'PAYMENT_EXPIRED', booking_status = 'PAYMENT_EXPIRED', expired_at = COALESCE(expired_at, $1), updated_at = $1 WHERE id = $2`,
            [ts, id]
          );
        },
        async findDuplicateUtr(utr, selfId) {
          const r = await client.query(
            `SELECT booking_id FROM ticket_bookings WHERE upper(utr_number) = $1 AND id != $2 AND payment_status NOT IN ('REJECTED', 'PAYMENT_REJECTED', 'PAYMENT_EXPIRED') LIMIT 1`,
            [utr, selfId]
          );
          return r.rows[0] || null;
        },
        async updateSubmitted(id, p) {
          const r = await client.query(
            `UPDATE ticket_bookings SET
              utr_number = $1,
              payment_screenshot_ref = $2,
              payment_screenshot_mime = $3,
              payment_screenshot_name = $4,
              payment_status = 'PAYMENT_UNDER_REVIEW',
              booking_status = 'PAYMENT_UNDER_REVIEW',
              payment_submitted_at = $5,
              rejection_reason = NULL,
              allow_resubmit = 0,
              updated_at = $5
             WHERE id = $6 RETURNING *`,
            [p.utrNumber, p.screenshotRef, p.screenshotMime, p.screenshotName, p.now, id]
          );
          return r.rows[0];
        }
      });
      await client.query('COMMIT');
      return updated;
    } catch (err) {
      // Commit markExpired if expired error was thrown after marking expired? Actually safe either way; rollback leaves cron to expire, OR commit expiration cleanly!
      if (err.code === 'PAYMENT_EXPIRED') {
        await client.query('COMMIT').catch(() => {});
      } else {
        await client.query('ROLLBACK').catch(() => {});
      }
      throw err;
    } finally {
      client.release();
    }
  }

  return withLocalMutex(async () => {
    const store = getLocalStore();
    store.ticketBookings = store.ticketBookings || [];
    const updated = await applySubmit({
      async lockByToken(tok) {
        return store.ticketBookings.find(b => b.status_token === tok) || null;
      },
      async markExpired(id, ts) {
        const b = store.ticketBookings.find(x => x.id === id);
        if (b) {
          b.payment_status = 'PAYMENT_EXPIRED';
          b.booking_status = 'PAYMENT_EXPIRED';
          b.expired_at = b.expired_at || ts;
          b.updated_at = ts;
        }
      },
      async findDuplicateUtr(utr, selfId) {
        return store.ticketBookings.find(
          b => b.utr_number && String(b.utr_number).toUpperCase() === utr && b.id !== selfId && !['REJECTED', 'PAYMENT_REJECTED', 'PAYMENT_EXPIRED'].includes(String(b.payment_status || '').toUpperCase())
        ) || null;
      },
      async updateSubmitted(id, p) {
        const b = store.ticketBookings.find(x => x.id === id);
        b.utr_number = p.utrNumber;
        b.payment_screenshot_ref = p.screenshotRef;
        b.payment_screenshot_mime = p.screenshotMime;
        b.payment_screenshot_name = p.screenshotName;
        b.payment_status = 'PAYMENT_UNDER_REVIEW';
        b.booking_status = 'PAYMENT_UNDER_REVIEW';
        b.payment_submitted_at = p.now;
        b.rejection_reason = null;
        b.allow_resubmit = 0;
        b.updated_at = p.now;
        return b;
      }
    });
    saveLocalStore();
    return updated;
  });
}

// ─── 30-Minute Expiration & Single Reminder Processor ─────────────────────────

async function processExpiredPaymentRegistrations({ sendReminderFn = null, nowOverride = null } = {}) {
  await ensureTicketingSchema();
  const nowIso = nowOverride ? new Date(nowOverride).toISOString() : new Date().toISOString();
  let newlyExpired = [];

  if (pool) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Atomic claim: expire & mark reminder_sent_at ONLY for AWAITING_PAYMENT rows past deadline with NO screenshot
      const res = await client.query(
        `UPDATE ticket_bookings
         SET payment_status = 'PAYMENT_EXPIRED',
             booking_status = 'PAYMENT_EXPIRED',
             expired_at = COALESCE(expired_at, $1),
             reminder_sent_at = COALESCE(reminder_sent_at, $1),
             updated_at = $1
         WHERE payment_status = 'AWAITING_PAYMENT'
           AND (payment_screenshot_ref IS NULL OR payment_screenshot_ref = '')
           AND payment_deadline IS NOT NULL
           AND payment_deadline <= $1
           AND reminder_sent_at IS NULL
         RETURNING *`,
        [nowIso]
      );
      newlyExpired = res.rows || [];
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  } else {
    newlyExpired = await withLocalMutex(async () => {
      const store = getLocalStore();
      store.ticketBookings = store.ticketBookings || [];
      const claimed = [];
      for (const b of store.ticketBookings) {
        if (
          String(b.payment_status || '').toUpperCase() === 'AWAITING_PAYMENT' &&
          !b.payment_screenshot_ref &&
          b.payment_deadline &&
          new Date(b.payment_deadline).getTime() <= new Date(nowIso).getTime() &&
          !b.reminder_sent_at
        ) {
          b.payment_status = 'PAYMENT_EXPIRED';
          b.booking_status = 'PAYMENT_EXPIRED';
          b.expired_at = b.expired_at || nowIso;
          b.reminder_sent_at = nowIso;
          b.updated_at = nowIso;
          claimed.push(b);
        }
      }
      if (claimed.length > 0) saveLocalStore();
      return claimed;
    });
  }

  let remindersDispatched = 0;
  if (sendReminderFn && newlyExpired.length > 0) {
    for (const booking of newlyExpired) {
      try {
        await sendReminderFn(booking);
        remindersDispatched++;
      } catch (mailErr) {
        console.warn('[TicketingDB] Reminder email failed (expired status preserved):', mailErr.message);
        await updateBookingEmailTimestamps(booking.booking_id, {
          last_email_error: mailErr.message
        }).catch(() => {});
      }
    }
  }

  return {
    expiredCount: newlyExpired.length,
    remindersDispatched,
    bookings: newlyExpired
  };
}

// ─── Admin Reopen Expired Registration ────────────────────────────────────────

async function reopenExpiredBooking(bookingId, { extensionMinutes = 30, adminEmail = 'admin' } = {}) {
  await ensureTicketingSchema();
  const cleanId = String(bookingId || '').trim().toUpperCase();
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const newDeadline = new Date(nowMs + Math.max(5, Number(extensionMinutes || 30)) * 60 * 1000).toISOString();

  if (pool) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const r = await client.query(`SELECT * FROM ticket_bookings WHERE upper(booking_id) = $1 FOR UPDATE`, [cleanId]);
      const booking = r.rows[0];
      if (!booking) {
        const err = new Error('Booking not found.');
        err.status = 404;
        throw err;
      }
      if (isApprovedStatus(booking.payment_status, booking.booking_status)) {
        const err = new Error('Cannot reopen an already approved registration.');
        err.status = 409;
        throw err;
      }
      const upd = await client.query(
        `UPDATE ticket_bookings SET
          payment_status = 'AWAITING_PAYMENT',
          booking_status = 'AWAITING_PAYMENT',
          payment_deadline = $1,
          expired_at = NULL,
          reminder_sent_at = NULL,
          updated_at = $2
         WHERE upper(booking_id) = $3 RETURNING *`,
        [newDeadline, now, cleanId]
      );
      await client.query('COMMIT');
      return upd.rows[0];
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  return withLocalMutex(async () => {
    const store = getLocalStore();
    const booking = (store.ticketBookings || []).find(b => String(b.booking_id).toUpperCase() === cleanId);
    if (!booking) {
      const err = new Error('Booking not found.');
      err.status = 404;
      throw err;
    }
    if (isApprovedStatus(booking.payment_status, booking.booking_status)) {
      const err = new Error('Cannot reopen an already approved registration.');
      err.status = 409;
      throw err;
    }
    booking.payment_status = 'AWAITING_PAYMENT';
    booking.booking_status = 'AWAITING_PAYMENT';
    booking.payment_deadline = newDeadline;
    booking.expired_at = null;
    booking.reminder_sent_at = null;
    booking.updated_at = now;
    saveLocalStore();
    return booking;
  });
}

// ─── Atomic Payment Approval & Ticket Issuance ────────────────────────────────

async function approveTicketBooking(bookingId, adminEmail = 'admin') {
  await ensureTicketingSchema();
  const cleanBookingId = String(bookingId || '').trim().toUpperCase();
  const now = new Date().toISOString();

  const runApproveTx = async (ctx) => {
    const booking = await ctx.lockBooking(cleanBookingId);
    if (!booking) {
      const err = new Error('Booking not found.');
      err.status = 404;
      throw err;
    }

    if (isApprovedStatus(booking.payment_status, booking.booking_status)) {
      const err = new Error('Payment has already been approved and ticket already issued.');
      err.status = 409;
      err.code = 'ALREADY_APPROVED';
      throw err;
    }

    if (String(booking.payment_status || '').toUpperCase() === 'PAYMENT_EXPIRED') {
      const err = new Error('This registration has expired (PAYMENT_EXPIRED). Reopen it first before approving.');
      err.status = 409;
      err.code = 'PAYMENT_EXPIRED';
      throw err;
    }

    const existingTickets = await ctx.findExistingTicketsForBooking(cleanBookingId);
    if (existingTickets && existingTickets.length > 0) {
      const err = new Error('Tickets have already been issued for this booking.');
      err.status = 409;
      err.code = 'ALREADY_APPROVED';
      throw err;
    }

    const { cfg, types } = await ctx.lockTicketingState(String(booking.event_slug).toLowerCase());
    if (!cfg) {
      const err = new Error('Event ticketing configuration not found.');
      err.status = 404;
      throw err;
    }

    const manualVerif = Number(cfg.manual_verification_enabled) !== 0;
    if (Number(booking.total_amount || 0) > 0 && manualVerif && !booking.payment_screenshot_ref) {
      const err = new Error('Cannot approve: participant has not uploaded a payment screenshot yet.');
      err.status = 400;
      err.code = 'NO_SCREENSHOT';
      throw err;
    }

    const ticketType = types.find(t => t.type_key === booking.ticket_type_key);
    if (!ticketType) {
      const err = new Error('Ticket type configuration not found.');
      err.status = 404;
      throw err;
    }

    const qty = Math.max(1, Number(booking.quantity || 1));
    const totalCapacity = Number(cfg.total_capacity || 0);
    const currentTotalSold = types.reduce((sum, t) => sum + Number(t.sold_quantity || 0), 0);

    if (totalCapacity > 0 && (currentTotalSold + qty) > totalCapacity) {
      const err = new Error(`Cannot approve: only ${Math.max(0, totalCapacity - currentTotalSold)} ticket(s) remaining in event capacity.`);
      err.status = 409;
      err.code = 'OVERSELL_PREVENTED';
      throw err;
    }

    const typeAvail = Number(ticketType.available_quantity || 0);
    const typeSold = Number(ticketType.sold_quantity || 0);
    if (typeAvail > 0 && (typeSold + qty) > typeAvail) {
      const err = new Error(`Cannot approve: only ${Math.max(0, typeAvail - typeSold)} ${ticketType.name}(s) remaining.`);
      err.status = 409;
      err.code = 'OVERSELL_PREVENTED';
      throw err;
    }

    // Deduct inventory atomically
    await ctx.incrementSoldQuantity(ticketType.id, qty, now);

    // Atomically advance per-event monotonic ticket serial counter by qty
    const { newCounter, prefix } = await ctx.allocateSerialRange(String(booking.event_slug).toLowerCase(), qty, cfg.ticket_prefix, now);
    const startSeq = newCounter - qty + 1;

    // Update booking status to PAYMENT_APPROVED
    const updatedBooking = await ctx.markBookingApproved(cleanBookingId, adminEmail, now);

    // Issue 1 sequential ticket + unique hashed QR token per ticket purchased
    const issuedTickets = [];
    for (let i = 0; i < qty; i++) {
      const seqNum = startSeq + i;
      const ticketId = formatTicketSerial(prefix, seqNum);
      const validationToken = generateSecureToken(32);
      const tokenHash = hashToken(validationToken);

      const issuedTicket = await ctx.insertIssuedTicket({
        ticket_id: ticketId,
        booking_id: cleanBookingId,
        validation_token: validationToken,
        token_hash: tokenHash,
        serial_number: seqNum,
        ticket_index: i + 1,
        event_slug: booking.event_slug,
        customer_name: booking.customer_name,
        second_attendee_name: booking.second_attendee_name || null,
        ticket_type_key: booking.ticket_type_key,
        ticket_type_name: booking.ticket_type_name,
        quantity: 1,
        admits_count: Number(booking.admits_count || (booking.ticket_type_key === 'couple' ? 2 : 1)),
        status: 'VALID',
        created_at: now,
        updated_at: now
      });

      await ctx.insertValidationLog({
        ticket_id: ticketId,
        booking_id: cleanBookingId,
        event_slug: booking.event_slug,
        action: 'ISSUED',
        result_status: 'VALID',
        actor: adminEmail,
        notes: `Approved payment UTR ${booking.utr_number || 'N/A'}`,
        created_at: now
      });

      issuedTickets.push(issuedTicket);
    }

    const newTotalSold = currentTotalSold + qty;
    const capacityReached = totalCapacity > 0 && newTotalSold >= totalCapacity;

    return {
      booking: updatedBooking,
      ticket: issuedTickets[0],
      tickets: issuedTickets,
      capacityReached
    };
  };

  if (pool) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await runApproveTx({
        async lockBooking(bId) {
          const r = await client.query(`SELECT * FROM ticket_bookings WHERE upper(booking_id) = $1 FOR UPDATE`, [bId]);
          return r.rows[0] || null;
        },
        async findExistingTicketsForBooking(bId) {
          const r = await client.query(`SELECT id FROM issued_tickets WHERE upper(booking_id) = $1 LIMIT 1`, [bId]);
          return r.rows || [];
        },
        async lockTicketingState(slug) {
          const cfgR = await client.query(`SELECT * FROM event_ticket_configs WHERE lower(event_slug) = $1 FOR UPDATE`, [slug]);
          const tR = await client.query(`SELECT * FROM event_ticket_types WHERE lower(event_slug) = $1 ORDER BY display_order ASC FOR UPDATE`, [slug]);
          return { cfg: cfgR.rows[0] || null, types: tR.rows || [] };
        },
        async incrementSoldQuantity(typeId, qty, ts) {
          await client.query(
            `UPDATE event_ticket_types SET sold_quantity = sold_quantity + $1, updated_at = $2 WHERE id = $3`,
            [qty, ts, typeId]
          );
        },
        async allocateSerialRange(slug, qty, existingPrefix, ts) {
          const maxR = await client.query(
            `SELECT COALESCE(MAX(serial_number), 0) as max_seq FROM issued_tickets WHERE lower(event_slug) = $1`,
            [slug]
          );
          const maxIssued = Number(maxR.rows[0]?.max_seq || 0);
          const r = await client.query(
            `UPDATE event_ticket_configs
             SET ticket_counter = GREATEST(COALESCE(ticket_counter, 0), $1) + $2,
                 updated_at = $3
             WHERE lower(event_slug) = $4
             RETURNING ticket_counter, ticket_prefix`,
            [maxIssued, qty, ts, slug]
          );
          const row = r.rows[0] || {};
          return {
            newCounter: Number(row.ticket_counter || qty),
            prefix: sanitizeTicketPrefix(row.ticket_prefix || existingPrefix, slug)
          };
        },
        async markBookingApproved(bId, actor, ts) {
          const r = await client.query(
            `UPDATE ticket_bookings SET
              payment_status = 'PAYMENT_APPROVED',
              booking_status = 'PAYMENT_APPROVED',
              approved_at = $1,
              approved_by = $2,
              rejection_reason = NULL,
              allow_resubmit = 0,
              updated_at = $3
            WHERE upper(booking_id) = $4 RETURNING *`,
            [ts, actor, ts, bId]
          );
          return r.rows[0];
        },
        async insertIssuedTicket(t) {
          const r = await client.query(
            `INSERT INTO issued_tickets (
              ticket_id, booking_id, validation_token, token_hash, serial_number, ticket_index,
              event_slug, customer_name, second_attendee_name,
              ticket_type_key, ticket_type_name, quantity, admits_count, status, created_at, updated_at
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING *`,
            [
              t.ticket_id, t.booking_id, t.validation_token, t.token_hash, t.serial_number, t.ticket_index,
              t.event_slug, t.customer_name, t.second_attendee_name,
              t.ticket_type_key, t.ticket_type_name, t.quantity, t.admits_count, t.status, t.created_at, t.updated_at
            ]
          );
          return r.rows[0];
        },
        async insertValidationLog(log) {
          await client.query(
            `INSERT INTO ticket_validation_logs (ticket_id, booking_id, event_slug, action, result_status, actor, notes, created_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
            [log.ticket_id, log.booking_id, log.event_slug, log.action, log.result_status, log.actor, log.notes, log.created_at]
          );
        }
      });
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  return withLocalMutex(async () => {
    const store = getLocalStore();
    store.eventTicketConfigs = store.eventTicketConfigs || [];
    store.eventTicketTypes = store.eventTicketTypes || [];
    store.ticketBookings = store.ticketBookings || [];
    store.issuedTickets = store.issuedTickets || [];
    store.ticketValidationLogs = store.ticketValidationLogs || [];

    const result = await runApproveTx({
      async lockBooking(bId) {
        return store.ticketBookings.find(b => String(b.booking_id).toUpperCase() === bId) || null;
      },
      async findExistingTicketsForBooking(bId) {
        return store.issuedTickets.filter(x => String(x.booking_id).toUpperCase() === bId);
      },
      async lockTicketingState(slug) {
        const cfg = store.eventTicketConfigs.find(c => String(c.event_slug).toLowerCase() === slug) || null;
        const types = store.eventTicketTypes.filter(t => String(t.event_slug).toLowerCase() === slug);
        return { cfg, types };
      },
      async incrementSoldQuantity(typeId, qty, ts) {
        const tt = store.eventTicketTypes.find(t => t.id === typeId);
        if (tt) {
          tt.sold_quantity = Number(tt.sold_quantity || 0) + qty;
          tt.updated_at = ts;
        }
      },
      async allocateSerialRange(slug, qty, existingPrefix, ts) {
        const cfg = store.eventTicketConfigs.find(c => String(c.event_slug).toLowerCase() === slug);
        const maxIssued = store.issuedTickets
          .filter(x => String(x.event_slug).toLowerCase() === slug)
          .reduce((m, x) => Math.max(m, Number(x.serial_number || 0)), 0);
        const baseCounter = Math.max(Number(cfg?.ticket_counter || 0), maxIssued);
        const nextCounter = baseCounter + qty;
        if (cfg) {
          cfg.ticket_counter = nextCounter;
          cfg.updated_at = ts;
        }
        return {
          newCounter: nextCounter,
          prefix: sanitizeTicketPrefix(cfg?.ticket_prefix || existingPrefix, slug)
        };
      },
      async markBookingApproved(bId, actor, ts) {
        const b = store.ticketBookings.find(x => String(x.booking_id).toUpperCase() === bId);
        b.payment_status = 'PAYMENT_APPROVED';
        b.booking_status = 'PAYMENT_APPROVED';
        b.approved_at = ts;
        b.approved_by = actor;
        b.rejection_reason = null;
        b.allow_resubmit = 0;
        b.updated_at = ts;
        return b;
      },
      async insertIssuedTicket(t) {
        const id = store.issuedTickets.reduce((m, x) => Math.max(m, x.id || 0), 0) + 1;
        const row = { id, ...t };
        store.issuedTickets.push(row);
        return row;
      },
      async insertValidationLog(log) {
        const id = store.ticketValidationLogs.reduce((m, x) => Math.max(m, x.id || 0), 0) + 1;
        store.ticketValidationLogs.push({ id, ...log });
      }
    });
    saveLocalStore();
    return result;
  });
}

// ─── Reject Booking ───────────────────────────────────────────────────────────

async function rejectTicketBooking(bookingId, { reason = '', allowResubmit = false, adminEmail = 'admin' } = {}) {
  await ensureTicketingSchema();
  const cleanBookingId = String(bookingId || '').trim().toUpperCase();
  const now = new Date().toISOString();
  const allowInt = allowResubmit ? 1 : 0;

  if (pool) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const r = await client.query(`SELECT * FROM ticket_bookings WHERE upper(booking_id) = $1 FOR UPDATE`, [cleanBookingId]);
      const booking = r.rows[0];
      if (!booking) {
        const err = new Error('Booking not found.');
        err.status = 404;
        throw err;
      }
      if (isApprovedStatus(booking.payment_status, booking.booking_status)) {
        const err = new Error('Cannot reject an already approved and ticketed booking.');
        err.status = 409;
        throw err;
      }
      const upd = await client.query(
        `UPDATE ticket_bookings SET
          payment_status = 'PAYMENT_REJECTED',
          booking_status = 'PAYMENT_REJECTED',
          rejection_reason = $1,
          allow_resubmit = $2,
          rejected_at = $3,
          rejected_by = $4,
          updated_at = $5
         WHERE upper(booking_id) = $6 RETURNING *`,
        [reason.trim(), allowInt, now, adminEmail, now, cleanBookingId]
      );
      await client.query('COMMIT');
      return upd.rows[0];
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  return withLocalMutex(async () => {
    const store = getLocalStore();
    store.ticketBookings = store.ticketBookings || [];
    const booking = store.ticketBookings.find(b => String(b.booking_id).toUpperCase() === cleanBookingId);
    if (!booking) {
      const err = new Error('Booking not found.');
      err.status = 404;
      throw err;
    }
    if (isApprovedStatus(booking.payment_status, booking.booking_status)) {
      const err = new Error('Cannot reject an already approved and ticketed booking.');
      err.status = 409;
      throw err;
    }
    booking.payment_status = 'PAYMENT_REJECTED';
    booking.booking_status = 'PAYMENT_REJECTED';
    booking.rejection_reason = reason.trim();
    booking.allow_resubmit = allowInt;
    booking.rejected_at = now;
    booking.rejected_by = adminEmail;
    booking.updated_at = now;
    saveLocalStore();
    return booking;
  });
}

// ─── Resubmit Payment Proof ───────────────────────────────────────────────────

async function resubmitBookingProof(statusToken, { utrNumber = null, screenshotRef, screenshotMime, screenshotName }) {
  await ensureTicketingSchema();
  const cleanToken = String(statusToken || '').trim();
  const cleanUtr = utrNumber ? String(utrNumber).trim().toUpperCase() : null;
  const now = new Date().toISOString();

  if (pool) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const r = await client.query(`SELECT * FROM ticket_bookings WHERE status_token = $1 FOR UPDATE`, [cleanToken]);
      const booking = r.rows[0];
      if (!booking) {
        const err = new Error('Booking not found.');
        err.status = 404;
        throw err;
      }
      if (!isRejectedStatus(booking.payment_status, booking.booking_status) || Number(booking.allow_resubmit) !== 1) {
        const err = new Error('Payment proof resubmission is not enabled for this booking.');
        err.status = 403;
        throw err;
      }
      if (cleanUtr) {
        const dup = await client.query(
          `SELECT booking_id FROM ticket_bookings WHERE upper(utr_number) = $1 AND upper(booking_id) != $2 AND payment_status NOT IN ('REJECTED', 'PAYMENT_REJECTED', 'PAYMENT_EXPIRED') LIMIT 1`,
          [cleanUtr, booking.booking_id]
        );
        if (dup.rows[0]) {
          const err = new Error('This UTR has already been used for another booking.');
          err.status = 409;
          throw err;
        }
      }
      const upd = await client.query(
        `UPDATE ticket_bookings SET
          utr_number = $1,
          payment_screenshot_ref = $2,
          payment_screenshot_mime = $3,
          payment_screenshot_name = $4,
          payment_status = 'PAYMENT_UNDER_REVIEW',
          booking_status = 'PAYMENT_UNDER_REVIEW',
          payment_submitted_at = $5,
          rejection_reason = NULL,
          allow_resubmit = 0,
          updated_at = $5
         WHERE id = $6 RETURNING *`,
        [cleanUtr || booking.utr_number || null, screenshotRef, screenshotMime, screenshotName, now, booking.id]
      );
      await client.query('COMMIT');
      return upd.rows[0];
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  return withLocalMutex(async () => {
    const store = getLocalStore();
    store.ticketBookings = store.ticketBookings || [];
    const booking = store.ticketBookings.find(b => b.status_token === cleanToken);
    if (!booking) {
      const err = new Error('Booking not found.');
      err.status = 404;
      throw err;
    }
    if (!isRejectedStatus(booking.payment_status, booking.booking_status) || Number(booking.allow_resubmit) !== 1) {
      const err = new Error('Payment proof resubmission is not enabled for this booking.');
      err.status = 403;
      throw err;
    }
    if (cleanUtr) {
      const dup = store.ticketBookings.find(b => b.utr_number && String(b.utr_number).toUpperCase() === cleanUtr && b.booking_id !== booking.booking_id && !isRejectedStatus(b.payment_status, b.booking_status));
      if (dup) {
        const err = new Error('This UTR has already been used for another booking.');
        err.status = 409;
        throw err;
      }
    }
    booking.utr_number = cleanUtr || booking.utr_number || null;
    booking.payment_screenshot_ref = screenshotRef;
    booking.payment_screenshot_mime = screenshotMime;
    booking.payment_screenshot_name = screenshotName;
    booking.payment_status = 'PAYMENT_UNDER_REVIEW';
    booking.booking_status = 'PAYMENT_UNDER_REVIEW';
    booking.payment_submitted_at = now;
    booking.rejection_reason = null;
    booking.allow_resubmit = 0;
    booking.updated_at = now;
    saveLocalStore();
    return booking;
  });
}

// ─── Queries & Admin Listing ──────────────────────────────────────────────────

async function updateBookingEmailTimestamps(bookingId, fields = {}) {
  await ensureTicketingSchema();
  const cleanId = String(bookingId || '').trim().toUpperCase();
  const now = new Date().toISOString();

  if (pool) {
    const sets = [];
    const vals = [];
    let idx = 1;
    for (const [col, val] of Object.entries(fields)) {
      if (['booking_email_sent_at', 'approval_email_sent_at', 'rejection_email_sent_at', 'ticket_email_sent_at', 'resubmit_email_sent_at', 'reminder_sent_at', 'last_email_error'].includes(col)) {
        sets.push(`${col} = $${idx++}`);
        vals.push(val);
      }
    }
    if (sets.length === 0) return;
    sets.push(`updated_at = $${idx++}`);
    vals.push(now, cleanId);
    await pool.query(`UPDATE ticket_bookings SET ${sets.join(', ')} WHERE upper(booking_id) = $${idx}`, vals).catch(() => {});
    return;
  }

  return withLocalMutex(async () => {
    const store = getLocalStore();
    const b = (store.ticketBookings || []).find(x => String(x.booking_id).toUpperCase() === cleanId);
    if (b) {
      Object.assign(b, fields, { updated_at: now });
      saveLocalStore();
    }
  });
}

async function getBookingByStatusToken(token) {
  await ensureTicketingSchema();
  const cleanToken = String(token || '').trim();
  if (!cleanToken) return null;

  if (pool) {
    const r = await pool.query(`SELECT * FROM ticket_bookings WHERE status_token = $1 LIMIT 1`, [cleanToken]);
    const booking = r.rows[0];
    if (!booking) return null;
    const tR = await pool.query(
      `SELECT * FROM issued_tickets WHERE booking_id = $1 ORDER BY COALESCE(ticket_index, 1) ASC, id ASC`,
      [booking.booking_id]
    );
    const tickets = tR.rows || [];
    return { booking, ticket: tickets[0] || null, tickets };
  }

  const store = getLocalStore();
  const booking = (store.ticketBookings || []).find(b => b.status_token === cleanToken) || null;
  if (!booking) return null;
  const tickets = (store.issuedTickets || [])
    .filter(t => t.booking_id === booking.booking_id)
    .sort((a, b) => (Number(a.ticket_index || 1) - Number(b.ticket_index || 1)) || ((a.id || 0) - (b.id || 0)));
  return { booking, ticket: tickets[0] || null, tickets };
}

async function getBookingByIdAdmin(bookingId) {
  await ensureTicketingSchema();
  const cleanId = String(bookingId || '').trim().toUpperCase();
  if (!cleanId) return null;

  if (pool) {
    const r = await pool.query(`SELECT * FROM ticket_bookings WHERE upper(booking_id) = $1 LIMIT 1`, [cleanId]);
    const booking = r.rows[0];
    if (!booking) return null;
    const tR = await pool.query(
      `SELECT * FROM issued_tickets WHERE upper(booking_id) = $1 ORDER BY COALESCE(ticket_index, 1) ASC, id ASC`,
      [cleanId]
    );
    const tickets = tR.rows || [];
    return { booking, ticket: tickets[0] || null, tickets };
  }

  const store = getLocalStore();
  const booking = (store.ticketBookings || []).find(b => String(b.booking_id).toUpperCase() === cleanId) || null;
  if (!booking) return null;
  const tickets = (store.issuedTickets || [])
    .filter(t => String(t.booking_id).toUpperCase() === cleanId)
    .sort((a, b) => (Number(a.ticket_index || 1) - Number(b.ticket_index || 1)) || ((a.id || 0) - (b.id || 0)));
  return { booking, ticket: tickets[0] || null, tickets };
}

async function listBookingsAdmin(filters = {}) {
  await ensureTicketingSchema();
  const {
    eventSlug = '',
    ticketType = 'ALL',
    paymentStatus = 'ALL',
    search = '',
    dateFrom = '',
    dateTo = '',
    page = 1,
    limit = 25
  } = filters;

  const cleanEvent = String(eventSlug || '').trim().toLowerCase();
  const cleanType = String(ticketType || 'ALL').trim().toLowerCase();
  const cleanPayStatus = String(paymentStatus || 'ALL').trim().toUpperCase();
  const cleanSearch = String(search || '').trim().toLowerCase();
  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const limitNum = Math.min(500, Math.max(1, parseInt(limit, 10) || 25));

  let allBookings = [];
  let allTickets = [];
  let configs = [];
  let types = [];

  if (pool) {
    const bRes = await pool.query(`SELECT * FROM ticket_bookings ORDER BY created_at DESC, id DESC`);
    const tRes = await pool.query(`SELECT * FROM issued_tickets`);
    const cRes = await pool.query(`SELECT * FROM event_ticket_configs`);
    const ttRes = await pool.query(`SELECT * FROM event_ticket_types`);
    allBookings = bRes.rows || [];
    allTickets = tRes.rows || [];
    configs = cRes.rows || [];
    types = ttRes.rows || [];
  } else {
    const store = getLocalStore();
    allBookings = [...(store.ticketBookings || [])].sort(
      (a, b) =>
        (new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime()) ||
        ((b.id || 0) - (a.id || 0))
    );
    allTickets = store.issuedTickets || [];
    configs = store.eventTicketConfigs || [];
    types = store.eventTicketTypes || [];
  }

  const ticketsByBooking = new Map();
  for (const t of allTickets) {
    const key = String(t.booking_id).toUpperCase();
    if (!ticketsByBooking.has(key)) ticketsByBooking.set(key, []);
    ticketsByBooking.get(key).push(t);
  }
  for (const list of ticketsByBooking.values()) {
    list.sort((a, b) => (Number(a.ticket_index || 1) - Number(b.ticket_index || 1)) || ((a.id || 0) - (b.id || 0)));
  }

  // Scope bookings to event if eventSlug specified (used for overview stats & table)
  const eventScopedBookings = cleanEvent && cleanEvent !== 'all'
    ? allBookings.filter(b => String(b.event_slug).toLowerCase() === cleanEvent)
    : allBookings;

  // Overview stats calculated from actual DB records for the selected event scope
  let totalBookings = 0;
  let awaitingPayments = 0;
  let paymentsUnderReview = 0;
  let approvedBookings = 0;
  let rejectedBookings = 0;
  let expiredRegistrations = 0;
  let totalTicketsIssued = 0;
  let totalConfirmedRevenue = 0;
  let singlePassesSold = 0;
  let couplePassesSold = 0;

  for (const b of eventScopedBookings) {
    totalBookings++;
    const pStat = String(b.payment_status || 'AWAITING_PAYMENT').toUpperCase();
    const bStat = String(b.booking_status || pStat).toUpperCase();
    const qty = Number(b.quantity || 1);
    const bTickets = ticketsByBooking.get(String(b.booking_id).toUpperCase()) || [];

    if (isApprovedStatus(pStat, bStat)) {
      approvedBookings++;
      totalConfirmedRevenue += Number(b.total_amount || 0);
      totalTicketsIssued += bTickets.length > 0 ? bTickets.length : qty;
      if (b.ticket_type_key === 'couple') couplePassesSold += qty;
      else singlePassesSold += qty;
    } else if (isRejectedStatus(pStat, bStat)) {
      rejectedBookings++;
    } else if (pStat === 'PAYMENT_EXPIRED' || bStat === 'PAYMENT_EXPIRED' || pStat === 'EXPIRED') {
      expiredRegistrations++;
    } else if (pStat === 'AWAITING_PAYMENT' || bStat === 'AWAITING_PAYMENT') {
      awaitingPayments++;
    } else {
      paymentsUnderReview++;
    }
  }

  // Calculate remaining inventory from configured event(s)
  let remainingInventory = 0;
  const relevantConfigs = cleanEvent && cleanEvent !== 'all'
    ? configs.filter(c => String(c.event_slug).toLowerCase() === cleanEvent && Number(c.ticketing_enabled) === 1)
    : configs.filter(c => Number(c.ticketing_enabled) === 1);

  for (const cfg of relevantConfigs) {
    const cfgTypes = types.filter(t => String(t.event_slug).toLowerCase() === String(cfg.event_slug).toLowerCase());
    const avail = computeTicketingAvailability(cfg, cfgTypes);
    remainingInventory += avail.remainingInventory;
  }

  // Apply table filters (supports both canonical new statuses and legacy aliases)
  const filtered = eventScopedBookings.filter(b => {
    if (cleanType && cleanType !== 'all' && String(b.ticket_type_key).toLowerCase() !== cleanType) {
      return false;
    }
    if (cleanPayStatus && cleanPayStatus !== 'ALL') {
      const pStat = String(b.payment_status || '').toUpperCase();
      const bStat = String(b.booking_status || '').toUpperCase();
      if (cleanPayStatus === 'PAYMENT_APPROVED' || cleanPayStatus === 'PAID' || cleanPayStatus === 'APPROVED') {
        if (!isApprovedStatus(pStat, bStat)) return false;
      } else if (cleanPayStatus === 'PAYMENT_REJECTED' || cleanPayStatus === 'REJECTED') {
        if (!isRejectedStatus(pStat, bStat)) return false;
      } else if (cleanPayStatus === 'PAYMENT_UNDER_REVIEW' || cleanPayStatus === 'PENDING') {
        if (!isUnderReviewStatus(pStat, bStat)) return false;
      } else if (cleanPayStatus === 'PAYMENT_EXPIRED' || cleanPayStatus === 'EXPIRED') {
        if (pStat !== 'PAYMENT_EXPIRED' && bStat !== 'PAYMENT_EXPIRED') return false;
      } else if (cleanPayStatus === 'ALL_PENDING') {
        const isPendingGroup = isUnderReviewStatus(pStat, bStat) ||
          pStat === 'AWAITING_PAYMENT' || bStat === 'AWAITING_PAYMENT' ||
          pStat === 'PAYMENT_EXPIRED' || bStat === 'PAYMENT_EXPIRED';
        if (!isPendingGroup) return false;
      } else if (pStat !== cleanPayStatus && bStat !== cleanPayStatus) {
        return false;
      }
    }
    if (dateFrom) {
      const fromTs = new Date(dateFrom).getTime();
      const bTs = new Date(b.created_at).getTime();
      if (!isNaN(fromTs) && bTs < fromTs) return false;
    }
    if (dateTo) {
      const toDate = new Date(dateTo);
      if (!isNaN(toDate.getTime())) {
        if (dateTo.length === 10) toDate.setUTCHours(23, 59, 59, 999);
        if (new Date(b.created_at).getTime() > toDate.getTime()) return false;
      }
    }
    if (cleanSearch) {
      const performers = safeJsonParse(b.selected_performers_json, []).join(' ').toLowerCase();
      const bTickets = ticketsByBooking.get(String(b.booking_id).toUpperCase()) || [];
      const serials = bTickets.map(t => t.ticket_id).join(' ').toLowerCase();
      const matches =
        String(b.booking_id || '').toLowerCase().includes(cleanSearch) ||
        String(b.customer_name || '').toLowerCase().includes(cleanSearch) ||
        String(b.customer_phone || '').toLowerCase().includes(cleanSearch) ||
        String(b.customer_email || '').toLowerCase().includes(cleanSearch) ||
        String(b.city || '').toLowerCase().includes(cleanSearch) ||
        String(b.instagram || '').toLowerCase().includes(cleanSearch) ||
        String(b.utr_number || '').toLowerCase().includes(cleanSearch) ||
        serials.includes(cleanSearch) ||
        performers.includes(cleanSearch);
      if (!matches) return false;
    }
    return true;
  });

  const enrichRow = (b) => {
    const bTickets = ticketsByBooking.get(String(b.booking_id).toUpperCase()) || [];
    return {
      ...b,
      selectedPerformers: safeJsonParse(b.selected_performers_json, []),
      issuedTicket: bTickets[0] || null,
      issuedTickets: bTickets,
      ticketSerialNumbers: bTickets.map(t => t.ticket_id)
    };
  };

  const total = filtered.length;
  const totalPages = Math.max(1, Math.ceil(total / limitNum));
  const safePage = Math.min(pageNum, totalPages);
  const start = (safePage - 1) * limitNum;
  const paged = filtered.slice(start, start + limitNum).map(enrichRow);

  return {
    stats: {
      totalBookings,
      totalRegistrations: totalBookings,
      awaitingPayments,
      paymentsUnderReview,
      pendingVerification: paymentsUnderReview,
      approvedBookings,
      approvedPayments: approvedBookings,
      rejectedBookings,
      rejectedPayments: rejectedBookings,
      expiredRegistrations,
      totalTicketsIssued,
      totalConfirmedRevenue,
      singlePassesSold,
      couplePassesSold,
      remainingInventory
    },
    bookings: paged,
    allFiltered: filtered.map(enrichRow),
    pagination: {
      page: safePage,
      limit: limitNum,
      total,
      totalPages
    }
  };
}

// ─── Digital Ticket Verification & Check-in ───────────────────────────────────

async function verifyTicketToken(validationToken) {
  await ensureTicketingSchema();
  const cleanToken = String(validationToken || '').trim();
  if (!cleanToken) return null;

  const tokenHash = hashToken(cleanToken);
  const now = new Date().toISOString();
  let ticket = null;
  let booking = null;

  if (pool) {
    const r = await pool.query(
      `SELECT * FROM issued_tickets WHERE token_hash = $1 OR validation_token = $2 LIMIT 1`,
      [tokenHash, cleanToken]
    );
    ticket = r.rows[0] || null;
    if (ticket) {
      const bR = await pool.query(`SELECT booking_id, payment_status, booking_status, city FROM ticket_bookings WHERE booking_id = $1 LIMIT 1`, [ticket.booking_id]);
      booking = bR.rows[0] || null;
      await pool.query(
        `INSERT INTO ticket_validation_logs (ticket_id, booking_id, event_slug, action, result_status, actor, notes, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [ticket.ticket_id, ticket.booking_id, ticket.event_slug, 'VERIFIED_LOOKUP', ticket.status, 'public_verify', 'QR verification lookup', now]
      ).catch(() => {});
    }
  } else {
    const store = getLocalStore();
    ticket = (store.issuedTickets || []).find(
      t => (t.token_hash && t.token_hash === tokenHash) || t.validation_token === cleanToken
    ) || null;
    if (ticket) {
      booking = (store.ticketBookings || []).find(b => b.booking_id === ticket.booking_id) || null;
      store.ticketValidationLogs = store.ticketValidationLogs || [];
      const id = store.ticketValidationLogs.reduce((m, x) => Math.max(m, x.id || 0), 0) + 1;
      store.ticketValidationLogs.push({
        id,
        ticket_id: ticket.ticket_id,
        booking_id: ticket.booking_id,
        event_slug: ticket.event_slug,
        action: 'VERIFIED_LOOKUP',
        result_status: ticket.status,
        actor: 'public_verify',
        notes: 'QR verification lookup',
        created_at: now
      });
      saveLocalStore();
    }
  }

  if (!ticket) return null;
  if (booking && !isApprovedStatus(booking.payment_status, booking.booking_status)) {
    // Unapproved booking cannot validate as entry pass
    return { ...ticket, status: 'UNAPPROVED', _booking: booking };
  }
  return { ...ticket, _booking: booking };
}

async function checkinTicketToken(validationToken, actor = 'admin') {
  await ensureTicketingSchema();
  const cleanToken = String(validationToken || '').trim();
  const tokenHash = hashToken(cleanToken);
  const now = new Date().toISOString();

  if (pool) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const r = await client.query(
        `SELECT * FROM issued_tickets WHERE token_hash = $1 OR validation_token = $2 FOR UPDATE`,
        [tokenHash, cleanToken]
      );
      const ticket = r.rows[0];
      if (!ticket) {
        const err = new Error('Ticket not found.');
        err.status = 404;
        throw err;
      }
      if (ticket.status === 'CANCELLED') {
        const err = new Error('This ticket has been cancelled and cannot be used.');
        err.status = 403;
        throw err;
      }
      if (ticket.status === 'USED') {
        const err = new Error(`Ticket already checked in at ${ticket.used_at || 'earlier'}.`);
        err.status = 409;
        err.code = 'ALREADY_CHECKED_IN';
        throw err;
      }
      const upd = await client.query(
        `UPDATE issued_tickets SET status = 'USED', used_at = $1, used_by = $2, updated_at = $3 WHERE id = $4 AND status = 'VALID' RETURNING *`,
        [now, actor, now, ticket.id]
      );
      if (!upd.rows[0]) {
        const err = new Error('Ticket already checked in or invalid.');
        err.status = 409;
        err.code = 'ALREADY_CHECKED_IN';
        throw err;
      }
      await client.query(
        `INSERT INTO ticket_validation_logs (ticket_id, booking_id, event_slug, action, result_status, actor, notes, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [ticket.ticket_id, ticket.booking_id, ticket.event_slug, 'CHECKED_IN', 'USED', actor, 'Checked in at gate', now]
      );
      await client.query('COMMIT');
      return upd.rows[0];
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  return withLocalMutex(async () => {
    const store = getLocalStore();
    const ticket = (store.issuedTickets || []).find(
      t => (t.token_hash && t.token_hash === tokenHash) || t.validation_token === cleanToken
    );
    if (!ticket) {
      const err = new Error('Ticket not found.');
      err.status = 404;
      throw err;
    }
    if (ticket.status === 'CANCELLED') {
      const err = new Error('This ticket has been cancelled and cannot be used.');
      err.status = 403;
      throw err;
    }
    if (ticket.status === 'USED') {
      const err = new Error(`Ticket already checked in at ${ticket.used_at || 'earlier'}.`);
      err.status = 409;
      err.code = 'ALREADY_CHECKED_IN';
      throw err;
    }
    ticket.status = 'USED';
    ticket.used_at = now;
    ticket.used_by = actor;
    ticket.updated_at = now;
    store.ticketValidationLogs = store.ticketValidationLogs || [];
    const id = store.ticketValidationLogs.reduce((m, x) => Math.max(m, x.id || 0), 0) + 1;
    store.ticketValidationLogs.push({
      id,
      ticket_id: ticket.ticket_id,
      booking_id: ticket.booking_id,
      event_slug: ticket.event_slug,
      action: 'CHECKED_IN',
      result_status: 'USED',
      actor,
      notes: 'Checked in at gate',
      created_at: now
    });
    saveLocalStore();
    return ticket;
  });
}

function resolveOriginalComparisonFee(slug, currentPrice) {
  const s = String(slug || '').toLowerCase();
  const priceNum = Number(currentPrice);
  if (s.includes('adhure-musafir') && priceNum > 0 && priceNum < 199) {
    return 199;
  }
  return null;
}

module.exports = {
  computeTicketingAvailability,
  getEventTicketingConfig,
  upsertEventTicketingConfig,
  createTicketBooking,
  initiateTicketRegistration,
  submitRegistrationPaymentProof,
  processExpiredPaymentRegistrations,
  reopenExpiredBooking,
  approveTicketBooking,
  rejectTicketBooking,
  resubmitBookingProof,
  updateBookingEmailTimestamps,
  getBookingByStatusToken,
  getBookingByIdAdmin,
  listBookingsAdmin,
  verifyTicketToken,
  checkinTicketToken,
  resolveOriginalComparisonFee,
  isApprovedStatus,
  isRejectedStatus,
  isUnderReviewStatus,
  safeJsonParse
};
