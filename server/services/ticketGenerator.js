/**
 * Offstage Creators — Digital Ticket & QR Code Generator
 * Generates unguessable QR validation payloads, PNG/DataURL QR images,
 * and structured digital ticket data for UI and email delivery.
 */
const QRCode = require('qrcode');
const config = require('../config');

function buildVerificationUrl(validationToken) {
  const baseUrl = (config.APP_URL || 'https://offstagecreators.in').replace(/\/+$/, '');
  return `${baseUrl}/ticket/verify/${encodeURIComponent(validationToken)}`;
}

async function generateTicketQrDataUrl(validationToken) {
  const verifyUrl = buildVerificationUrl(validationToken);
  return QRCode.toDataURL(verifyUrl, {
    width: 320,
    margin: 2,
    color: { dark: '#0d0c0a', light: '#ffffff' },
    errorCorrectionLevel: 'H'
  });
}

async function generateTicketQrBuffer(validationToken) {
  const verifyUrl = buildVerificationUrl(validationToken);
  return QRCode.toBuffer(verifyUrl, {
    width: 320,
    margin: 2,
    color: { dark: '#0d0c0a', light: '#ffffff' },
    errorCorrectionLevel: 'H'
  });
}

function formatDigitalTicket(ticket, eventObj = {}) {
  if (!ticket) return null;
  const isCouple = ticket.ticket_type_key === 'couple' || Number(ticket.admits_count) >= 2;
  const totalAdmits = Number(ticket.quantity || 1) * Number(ticket.admits_count || (isCouple ? 2 : 1));
  return {
    ticketId: ticket.ticket_id,
    bookingId: ticket.booking_id,
    validationToken: ticket.validation_token,
    verifyUrl: buildVerificationUrl(ticket.validation_token),
    eventSlug: ticket.event_slug,
    eventName: eventObj.title || eventObj.name || 'Offstage Creators Event',
    eventDate: eventObj.event_date || eventObj.date || 'TBA',
    eventTime: eventObj.start_time
      ? (eventObj.end_time ? `${eventObj.start_time} – ${eventObj.end_time}` : eventObj.start_time)
      : (eventObj.time || ''),
    venue: eventObj.venue_name || eventObj.venue || 'Venue TBA',
    venueAddress: eventObj.venue_address || '',
    customerName: ticket.customer_name,
    secondAttendeeName: ticket.second_attendee_name || null,
    ticketTypeKey: ticket.ticket_type_key,
    ticketTypeName: ticket.ticket_type_name,
    quantity: Number(ticket.quantity || 1),
    admitsPerPass: Number(ticket.admits_count || (isCouple ? 2 : 1)),
    totalAdmits,
    isCouplePass: isCouple,
    admitsBadge: isCouple ? `ADMITS 2 ATTENDEES PER PASS (Total Admits: ${totalAdmits})` : `ADMITS ${totalAdmits} ATTENDEE${totalAdmits > 1 ? 'S' : ''}`,
    status: ticket.status || 'VALID',
    usedAt: ticket.used_at || null,
    createdAt: ticket.created_at
  };
}

module.exports = {
  buildVerificationUrl,
  generateTicketQrDataUrl,
  generateTicketQrBuffer,
  formatDigitalTicket
};
