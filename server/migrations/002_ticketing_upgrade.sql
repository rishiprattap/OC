-- ==============================================================================
-- Offstage Creators — Event Ticketing System Upgrade Migration (002)
-- Safe additive migration preserving all existing events, registrations, and bookings.
-- ==============================================================================

-- 1. Configurable sequential ticket serial prefix & atomic counter per event
ALTER TABLE event_ticket_configs ADD COLUMN IF NOT EXISTS ticket_prefix TEXT NOT NULL DEFAULT 'OC';
ALTER TABLE event_ticket_configs ADD COLUMN IF NOT EXISTS ticket_counter INTEGER NOT NULL DEFAULT 0;

-- 2. Pre-payment registration fields & 30-minute timer tracking on ticket_bookings
ALTER TABLE ticket_bookings ADD COLUMN IF NOT EXISTS city TEXT DEFAULT '';
ALTER TABLE ticket_bookings ADD COLUMN IF NOT EXISTS instagram TEXT DEFAULT '';
ALTER TABLE ticket_bookings ADD COLUMN IF NOT EXISTS payment_deadline TEXT;
ALTER TABLE ticket_bookings ADD COLUMN IF NOT EXISTS payment_submitted_at TEXT;
ALTER TABLE ticket_bookings ADD COLUMN IF NOT EXISTS expired_at TEXT;
ALTER TABLE ticket_bookings ADD COLUMN IF NOT EXISTS reminder_sent_at TEXT;

CREATE INDEX IF NOT EXISTS idx_tb_payment_deadline ON ticket_bookings(payment_deadline);
CREATE INDEX IF NOT EXISTS idx_tb_reminder_sent ON ticket_bookings(reminder_sent_at);

-- 3. Multi-ticket sequential serial numbers & hashed verification tokens on issued_tickets
ALTER TABLE issued_tickets DROP CONSTRAINT IF EXISTS issued_tickets_booking_id_key;
ALTER TABLE issued_tickets ADD COLUMN IF NOT EXISTS serial_number INTEGER;
ALTER TABLE issued_tickets ADD COLUMN IF NOT EXISTS ticket_index INTEGER NOT NULL DEFAULT 1;
ALTER TABLE issued_tickets ADD COLUMN IF NOT EXISTS token_hash TEXT;

CREATE INDEX IF NOT EXISTS idx_it_token_hash ON issued_tickets(token_hash);
CREATE INDEX IF NOT EXISTS idx_it_event_serial ON issued_tickets(event_slug, serial_number);
