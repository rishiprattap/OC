-- ==============================================================================
-- Offstage Creators — Event Ticketing System Migration (001)
-- PostgreSQL / Neon compatible idempotent schema migration.
-- Separate from performer registrations to preserve 100% backward compatibility.
-- ==============================================================================

CREATE TABLE IF NOT EXISTS event_ticket_configs (
  id SERIAL PRIMARY KEY,
  event_slug TEXT UNIQUE NOT NULL REFERENCES events(slug) ON DELETE CASCADE,
  ticketing_enabled INTEGER NOT NULL DEFAULT 0,
  total_capacity INTEGER NOT NULL DEFAULT 0,
  sales_closed_manual INTEGER NOT NULL DEFAULT 0,
  sales_open_at TEXT,
  sales_close_at TEXT,
  hosts_performers TEXT NOT NULL DEFAULT '[]',
  upi_id TEXT DEFAULT '',
  payee_name TEXT DEFAULT '',
  payment_qr_url TEXT DEFAULT '',
  payment_instructions TEXT DEFAULT '',
  manual_verification_enabled INTEGER NOT NULL DEFAULT 1,
  allow_couple_second_attendee INTEGER NOT NULL DEFAULT 1,
  couple_second_attendee_required INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ticket_cfg_event ON event_ticket_configs(event_slug);
CREATE INDEX IF NOT EXISTS idx_ticket_cfg_enabled ON event_ticket_configs(ticketing_enabled);

CREATE TABLE IF NOT EXISTS event_ticket_types (
  id SERIAL PRIMARY KEY,
  event_slug TEXT NOT NULL REFERENCES events(slug) ON DELETE CASCADE,
  type_key TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  name TEXT NOT NULL,
  price INTEGER NOT NULL DEFAULT 499,
  available_quantity INTEGER NOT NULL DEFAULT 0,
  sold_quantity INTEGER NOT NULL DEFAULT 0,
  admits_count INTEGER NOT NULL DEFAULT 1,
  description TEXT DEFAULT '',
  display_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(event_slug, type_key)
);

CREATE INDEX IF NOT EXISTS idx_ticket_types_event ON event_ticket_types(event_slug);
CREATE INDEX IF NOT EXISTS idx_ticket_types_key ON event_ticket_types(event_slug, type_key);

CREATE TABLE IF NOT EXISTS ticket_bookings (
  id SERIAL PRIMARY KEY,
  booking_id TEXT UNIQUE NOT NULL,
  status_token TEXT UNIQUE NOT NULL,
  event_slug TEXT NOT NULL,
  user_id INTEGER,
  customer_name TEXT NOT NULL,
  customer_phone TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  ticket_type_id INTEGER,
  ticket_type_key TEXT NOT NULL,
  ticket_type_name TEXT NOT NULL,
  unit_price INTEGER NOT NULL,
  quantity INTEGER NOT NULL DEFAULT 1,
  total_amount INTEGER NOT NULL,
  admits_count INTEGER NOT NULL DEFAULT 1,
  second_attendee_name TEXT,
  performer_selection_mode TEXT NOT NULL DEFAULT 'specific',
  selected_performers_json TEXT NOT NULL DEFAULT '[]',
  utr_number TEXT,
  amount_submitted INTEGER,
  payment_screenshot_ref TEXT,
  payment_screenshot_mime TEXT,
  payment_screenshot_name TEXT,
  payment_status TEXT NOT NULL DEFAULT 'PENDING',
  booking_status TEXT NOT NULL DEFAULT 'PENDING_VERIFICATION',
  rejection_reason TEXT,
  allow_resubmit INTEGER NOT NULL DEFAULT 0,
  approved_at TEXT,
  approved_by TEXT,
  rejected_at TEXT,
  rejected_by TEXT,
  booking_email_sent_at TEXT,
  approval_email_sent_at TEXT,
  rejection_email_sent_at TEXT,
  ticket_email_sent_at TEXT,
  resubmit_email_sent_at TEXT,
  last_email_error TEXT,
  idempotency_key TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tb_booking_id ON ticket_bookings(booking_id);
CREATE INDEX IF NOT EXISTS idx_tb_status_token ON ticket_bookings(status_token);
CREATE INDEX IF NOT EXISTS idx_tb_event_slug ON ticket_bookings(event_slug);
CREATE INDEX IF NOT EXISTS idx_tb_payment_status ON ticket_bookings(payment_status);
CREATE INDEX IF NOT EXISTS idx_tb_booking_status ON ticket_bookings(booking_status);
CREATE INDEX IF NOT EXISTS idx_tb_utr ON ticket_bookings(utr_number);
CREATE INDEX IF NOT EXISTS idx_tb_email ON ticket_bookings(customer_email);
CREATE INDEX IF NOT EXISTS idx_tb_created_at ON ticket_bookings(created_at);
CREATE INDEX IF NOT EXISTS idx_tb_idempotency ON ticket_bookings(idempotency_key);

CREATE TABLE IF NOT EXISTS ticket_booking_performers (
  id SERIAL PRIMARY KEY,
  booking_id TEXT NOT NULL REFERENCES ticket_bookings(booking_id) ON DELETE CASCADE,
  event_slug TEXT NOT NULL,
  performer_name TEXT NOT NULL,
  selection_type TEXT NOT NULL DEFAULT 'performer',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tbp_booking ON ticket_booking_performers(booking_id);
CREATE INDEX IF NOT EXISTS idx_tbp_event ON ticket_booking_performers(event_slug);

CREATE TABLE IF NOT EXISTS issued_tickets (
  id SERIAL PRIMARY KEY,
  ticket_id TEXT UNIQUE NOT NULL,
  booking_id TEXT UNIQUE NOT NULL REFERENCES ticket_bookings(booking_id) ON DELETE CASCADE,
  validation_token TEXT UNIQUE NOT NULL,
  event_slug TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  second_attendee_name TEXT,
  ticket_type_key TEXT NOT NULL,
  ticket_type_name TEXT NOT NULL,
  quantity INTEGER NOT NULL DEFAULT 1,
  admits_count INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'VALID',
  used_at TEXT,
  used_by TEXT,
  cancelled_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_it_ticket_id ON issued_tickets(ticket_id);
CREATE INDEX IF NOT EXISTS idx_it_booking_id ON issued_tickets(booking_id);
CREATE INDEX IF NOT EXISTS idx_it_token ON issued_tickets(validation_token);
CREATE INDEX IF NOT EXISTS idx_it_event ON issued_tickets(event_slug);
CREATE INDEX IF NOT EXISTS idx_it_status ON issued_tickets(status);

CREATE TABLE IF NOT EXISTS ticket_validation_logs (
  id SERIAL PRIMARY KEY,
  ticket_id TEXT NOT NULL,
  booking_id TEXT NOT NULL,
  event_slug TEXT NOT NULL,
  action TEXT NOT NULL,
  result_status TEXT NOT NULL,
  actor TEXT,
  notes TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tvl_ticket ON ticket_validation_logs(ticket_id);
CREATE INDEX IF NOT EXISTS idx_tvl_booking ON ticket_validation_logs(booking_id);

CREATE TABLE IF NOT EXISTS ticket_media_files (
  id SERIAL PRIMARY KEY,
  storage_key TEXT UNIQUE NOT NULL,
  is_public INTEGER NOT NULL DEFAULT 0,
  mime_type TEXT NOT NULL,
  original_name TEXT,
  size_bytes INTEGER NOT NULL,
  data BYTEA NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tmf_key ON ticket_media_files(storage_key);
