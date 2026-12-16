/**
 * Offstage Creators — Digital Ticket, Sequential Pass & PDF/QR Generator
 * Generates unguessable QR validation URLs, PNG/DataURL QR images,
 * formatted digital ticket payloads, and printable/mobile-friendly PDF tickets.
 */
const QRCode = require('qrcode');
const config = require('../config');

function buildVerificationUrl(validationToken) {
  const baseUrl = (config.APP_URL || 'https://offstagecreators.in').replace(/\/+$/, '');
  return `${baseUrl}/verify/${encodeURIComponent(validationToken)}`;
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

function formatDigitalTicket(ticket, eventObj = {}, booking = null) {
  if (!ticket) return null;
  const isCouple = ticket.ticket_type_key === 'couple' || Number(ticket.admits_count) >= 2;
  const perTicketAdmits = Number(ticket.admits_count || (isCouple ? 2 : 1));
  const qty = Number(ticket.quantity || 1);
  const totalAdmits = qty * perTicketAdmits;
  const status = String(ticket.status || 'VALID').toUpperCase();
  const payStatus = String(booking?.payment_status || 'PAYMENT_APPROVED').toUpperCase();
  const isVerifiedPay = ['PAID', 'PAYMENT_APPROVED'].includes(payStatus);

  return {
    ticketId: ticket.ticket_id,
    ticketNumber: ticket.ticket_id,
    serialNumber: ticket.serial_number || null,
    ticketIndex: Number(ticket.ticket_index || 1),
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
    quantity: qty,
    admitsPerPass: perTicketAdmits,
    totalAdmits,
    isCouplePass: isCouple,
    admitsBadge: isCouple
      ? `ADMITS 2 ATTENDEES`
      : `ADMITS ${perTicketAdmits} ATTENDEE${perTicketAdmits > 1 ? 'S' : ''}`,
    status,
    paymentVerified: isVerifiedPay,
    paymentStatusLabel: isVerifiedPay ? 'Verified' : payStatus,
    entryStatusLabel: status === 'USED'
      ? 'Already Checked In'
      : (status === 'VALID' ? 'Not Checked In' : 'Cancelled / Invalid'),
    usedAt: ticket.used_at || null,
    createdAt: ticket.created_at
  };
}

function pdfTextEscape(str) {
  return String(str || '')
    .replace(/₹/g, 'Rs. ')
    .replace(/[–—]/g, '-')
    .replace(/[•·]/g, '|')
    .replace(/[^\x20-\x7e]/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)')
    .trim();
}

function buildTicketPageStream(ticket, booking = {}, eventObj = {}) {
  const fmt = formatDigitalTicket(ticket, eventObj, booking);
  const verifyUrl = fmt.verifyUrl;
  const qr = QRCode.create(verifyUrl, { errorCorrectionLevel: 'H' });
  const size = qr.modules.size;

  const lines = [];
  const txt = (font, pt, x, y, r, g, b, str) => {
    lines.push(`${r.toFixed(3)} ${g.toFixed(3)} ${b.toFixed(3)} rg`);
    lines.push(`BT /${font} ${pt} Tf 1 0 0 1 ${x} ${y} Tm (${pdfTextEscape(str)}) Tj ET`);
  };
  const rect = (x, y, w, h, r, g, b) => {
    lines.push(`${r.toFixed(3)} ${g.toFixed(3)} ${b.toFixed(3)} rg`);
    lines.push(`${x.toFixed(2)} ${y.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re f`);
  };
  const strokeRect = (x, y, w, h, lw, r, g, b) => {
    lines.push(`${lw} w ${r.toFixed(3)} ${g.toFixed(3)} ${b.toFixed(3)} RG`);
    lines.push(`${x.toFixed(2)} ${y.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re S`);
  };

  // Page size: 595 x 842 (A4)
  // Soft warm paper background + outer bordered card
  rect(0, 0, 595, 842, 0.985, 0.975, 0.955);
  rect(42, 92, 511, 680, 1, 1, 1);
  strokeRect(42, 92, 511, 680, 2, 0.894, 0.678, 0.341); // Gold border (#e4ad57)

  // Dark Offstage Creators header banner
  rect(42, 652, 511, 120, 0.055, 0.047, 0.039); // #0e0c0a
  rect(42, 650, 511, 3, 0.894, 0.678, 0.341);

  txt('F2', 10, 68, 742, 0.894, 0.678, 0.341, 'OFFSTAGE CREATORS  |  OFFICIAL EVENT ENTRY PASS');
  txt('F2', 24, 68, 706, 0.97, 0.935, 0.88, fmt.eventName.slice(0, 38));
  txt('F1', 11, 68, 676, 0.82, 0.77, 0.69, `${fmt.eventDate}${fmt.eventTime ? '  |  ' + fmt.eventTime : ''}`);

  // Sequential Ticket Number Pill (top-right inside header)
  rect(395, 692, 136, 42, 0.14, 0.11, 0.08);
  strokeRect(395, 692, 136, 42, 1.2, 0.894, 0.678, 0.341);
  txt('F2', 8.5, 408, 720, 0.75, 0.69, 0.60, 'TICKET NUMBER');
  txt('F2', 17, 408, 701, 0.894, 0.678, 0.341, fmt.ticketNumber);

  // Admission & Verified Badge Strip
  rect(68, 598, 459, 32, 0.96, 0.935, 0.88);
  strokeRect(68, 598, 459, 32, 0.8, 0.894, 0.678, 0.341);
  txt('F2', 11, 82, 610, 0.45, 0.31, 0.10, `${fmt.ticketTypeName.toUpperCase()}  |  ${fmt.admitsBadge}  |  PAYMENT: VERIFIED`);

  // Detail Rows (Left column: Participant & Event Info)
  const fields = [
    ['PARTICIPANT', fmt.secondAttendeeName ? `${fmt.customerName} & ${fmt.secondAttendeeName}` : fmt.customerName],
    ['REGISTRATION ID', fmt.bookingId],
    ['TICKET NUMBER', fmt.ticketNumber],
    ['TICKET CATEGORY', fmt.ticketTypeName],
    ['EVENT DATE & TIME', `${fmt.eventDate}${fmt.eventTime ? ' | ' + fmt.eventTime : ''}`],
    ['VENUE', fmt.venue],
    ['CITY', booking.city || eventObj.city || 'India'],
    ['AMOUNT PAID', `Rs. ${Number(booking.total_amount || 0).toLocaleString('en-IN')}`]
  ];

  let yPos = 558;
  fields.forEach(([label, val]) => {
    txt('F2', 8.5, 68, yPos + 14, 0.52, 0.47, 0.42, label);
    txt('F2', 12, 68, yPos, 0.09, 0.08, 0.07, String(val || '-').slice(0, 42));
    rect(68, yPos - 9, 250, 0.7, 0.90, 0.88, 0.85);
    yPos -= 42;
  });

  // Right column: High-contrast QR Verification Box
  const qrBoxSize = 184;
  const qrBoxX = 342;
  const qrBoxY = 365;
  rect(qrBoxX, qrBoxY, qrBoxSize, qrBoxSize, 1, 1, 1);
  strokeRect(qrBoxX, qrBoxY, qrBoxSize, qrBoxSize, 1.4, 0.82, 0.78, 0.72);

  const margin = 12;
  const qrArea = qrBoxSize - margin * 2;
  const cell = qrArea / size;
  const startX = qrBoxX + margin;
  const topY = qrBoxY + qrBoxSize - margin;

  lines.push('0.051 0.047 0.039 rg');
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (qr.modules.get(r, c)) {
        const rx = (startX + c * cell).toFixed(2);
        const ry = (topY - (r + 1) * cell).toFixed(2);
        const cw = (cell + 0.05).toFixed(2);
        lines.push(`${rx} ${ry} ${cw} ${cw} re f`);
      }
    }
  }

  txt('F2', 9.5, 365, 344, 0.15, 0.13, 0.11, 'SCAN AT ENTRY DESK TO VERIFY');
  txt('F1', 8, 355, 330, 0.50, 0.46, 0.41, `Serial: ${fmt.ticketNumber}  |  Single-Use Entry`);

  // Security / Verification URL Note + Footer
  rect(68, 128, 459, 64, 0.975, 0.965, 0.945);
  strokeRect(68, 128, 459, 64, 0.7, 0.88, 0.85, 0.80);
  txt('F2', 9, 82, 172, 0.45, 0.31, 0.10, 'IMPORTANT CHECK-IN INSTRUCTIONS');
  txt('F1', 9, 82, 156, 0.25, 0.23, 0.20, '1. Present this PDF or your digital QR code at the Offstage Creators check-in desk.');
  txt('F1', 9, 82, 141, 0.25, 0.23, 0.20, '2. Each ticket QR is cryptographically secured and valid for single entry check-in.');

  txt('F1', 8.5, 68, 106, 0.55, 0.50, 0.45, 'Offstage Creators  |  https://offstagecreators.in  |  support@offstagecreators.in');

  return Buffer.from(lines.join('\n'), 'latin1');
}

/**
 * Generate a multi-page printable PDF (1 pass per page) containing official branding,
 * participant/event details, sequential ticket serial number, and scannable vector QR code.
 */
async function generateTicketPdfBuffer({ tickets = [], ticket = null, booking = {}, event = {} }) {
  const list = Array.isArray(tickets) && tickets.length > 0 ? tickets : (ticket ? [ticket] : []);
  if (!list.length) {
    throw new Error('At least one issued ticket is required to generate a PDF.');
  }

  // Object allocation:
  // 1 = Catalog, 2 = Pages, 3 = Font F1 (Helvetica), 4 = Font F2 (Helvetica-Bold)
  // Per page i (0..N-1): pageObjId = 5 + i*2, contentObjId = 6 + i*2
  const objects = [];
  const pageIds = [];

  objects.push({ id: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' });
  objects.push({ id: 2, body: '' }); // placeholder, updated after pages created
  objects.push({ id: 3, body: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>' });
  objects.push({ id: 4, body: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>' });

  list.forEach((t, idx) => {
    const pageId = 5 + idx * 2;
    const contentId = 6 + idx * 2;
    pageIds.push(`${pageId} 0 R`);

    const streamBuf = buildTicketPageStream(t, booking, event);
    objects.push({
      id: pageId,
      body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentId} 0 R >>`
    });
    objects.push({
      id: contentId,
      stream: streamBuf
    });
  });

  objects[1].body = `<< /Type /Pages /Kids [ ${pageIds.join(' ')} ] /Count ${pageIds.length} >>`;

  const chunks = [Buffer.from('%PDF-1.4\n%\xFF\xFF\xFF\xFF\n', 'latin1')];
  let offset = chunks[0].length;
  const offsets = [0]; // object 0

  for (const obj of objects) {
    offsets.push(offset);
    if (obj.stream) {
      const head = Buffer.from(`${obj.id} 0 obj\n<< /Length ${obj.stream.length} >>\nstream\n`, 'latin1');
      const tail = Buffer.from('\nendstream\nendobj\n', 'latin1');
      chunks.push(head, obj.stream, tail);
      offset += head.length + obj.stream.length + tail.length;
    } else {
      const part = Buffer.from(`${obj.id} 0 obj\n${obj.body}\nendobj\n`, 'latin1');
      chunks.push(part);
      offset += part.length;
    }
  }

  const xrefStart = offset;
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  const trailer = `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  chunks.push(Buffer.from(xref + trailer, 'latin1'));

  return Buffer.concat(chunks);
}

module.exports = {
  buildVerificationUrl,
  generateTicketQrDataUrl,
  generateTicketQrBuffer,
  formatDigitalTicket,
  generateTicketPdfBuffer
};
