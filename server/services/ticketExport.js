/**
 * Offstage Creators — Ticket Bookings Export Service (CSV & XLSX)
 * Follows the exact security & formatting standards of export.js:
 * - Formula injection sanitization
 * - UTF-8 BOM for CSV
 * - Phone number text preservation
 * - Admin screenshot links instead of raw binary/base64
 */
const ExcelJS = require('exceljs');

const HEADERS = [
  { key: 'bookingId', header: 'Booking ID', width: 18 },
  { key: 'eventName', header: 'Event', width: 26 },
  { key: 'customerName', header: 'Customer Name', width: 24 },
  { key: 'customerPhone', header: 'Mobile Number', width: 18, isPhone: true },
  { key: 'customerEmail', header: 'Email Address', width: 28 },
  { key: 'city', header: 'City', width: 18 },
  { key: 'instagram', header: 'Instagram', width: 18 },
  { key: 'secondAttendeeName', header: 'Second Attendee', width: 22 },
  { key: 'ticketTypeName', header: 'Ticket Type', width: 18 },
  { key: 'quantity', header: 'Quantity', width: 12, isNumber: true },
  { key: 'unitPrice', header: 'Unit Price (INR)', width: 16, isNumber: true },
  { key: 'totalAmount', header: 'Total Amount (INR)', width: 18, isNumber: true },
  { key: 'selectedPerformers', header: 'Selected Performers', width: 32, wrap: true },
  { key: 'utrNumber', header: 'UTR / Transaction ID', width: 24 },
  { key: 'paymentStatus', header: 'Payment Status', width: 22 },
  { key: 'bookingStatus', header: 'Booking Status', width: 22 },
  { key: 'ticketId', header: 'Ticket Serial Number(s)', width: 24 },
  { key: 'rejectionReason', header: 'Rejection Reason', width: 26, wrap: true },
  { key: 'createdAt', header: 'Registration Date', width: 22 },
  { key: 'paymentDeadline', header: 'Payment Deadline', width: 22 },
  { key: 'paymentSubmittedAt', header: 'Screenshot Uploaded At', width: 22 },
  { key: 'approvedAt', header: 'Approved At', width: 22 },
  { key: 'screenshotUrl', header: 'Payment Screenshot (Admin)', width: 42 }
];

function sanitizeFormula(val) {
  if (val === null || val === undefined) return '';
  let str = String(val);
  if (/^[=+\-@\t\r]/.test(str)) str = "'" + str;
  return str;
}

function formatDate(val) {
  if (!val) return '';
  try {
    const d = new Date(val);
    if (isNaN(d.getTime())) return String(val);
    return d.toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC');
  } catch (_) {
    return String(val || '');
  }
}

function mapBookingRow(b, eventMap = {}, baseUrl = 'https://offstagecreators.in') {
  const performers = Array.isArray(b.selectedPerformers)
    ? b.selectedPerformers.join(', ')
    : (b.selected_performers_json || '');
  const screenshotUrl = b.payment_screenshot_ref
    ? `${baseUrl}/api/admin/tickets/bookings/${encodeURIComponent(b.booking_id)}/screenshot`
    : '';
  const ticketSerials = Array.isArray(b.ticketSerialNumbers) && b.ticketSerialNumbers.length > 0
    ? b.ticketSerialNumbers.join(', ')
    : (b.issuedTicket?.ticket_id || '');
  return {
    bookingId: b.booking_id || '',
    eventName: eventMap[b.event_slug] || b.event_slug || '',
    customerName: b.customer_name || '',
    customerPhone: String(b.customer_phone || '').trim(),
    customerEmail: b.customer_email || '',
    city: b.city || '',
    instagram: b.instagram ? `@${String(b.instagram).replace(/^@+/, '')}` : '',
    secondAttendeeName: b.second_attendee_name || '',
    ticketTypeName: b.ticket_type_name || '',
    quantity: Number(b.quantity || 1),
    unitPrice: Number(b.unit_price || 0),
    totalAmount: Number(b.total_amount || 0),
    selectedPerformers: performers,
    utrNumber: b.utr_number || '',
    paymentStatus: String(b.payment_status || 'AWAITING_PAYMENT').toUpperCase(),
    bookingStatus: String(b.booking_status || 'AWAITING_PAYMENT').toUpperCase(),
    ticketId: ticketSerials,
    rejectionReason: b.rejection_reason || '',
    createdAt: formatDate(b.created_at),
    paymentDeadline: formatDate(b.payment_deadline),
    paymentSubmittedAt: formatDate(b.payment_submitted_at),
    approvedAt: formatDate(b.approved_at),
    screenshotUrl
  };
}

function generateTicketBookingsCsv(rows, eventMap = {}, baseUrl = 'https://offstagecreators.in') {
  const headerLine = HEADERS.map(h => `"${h.header.replace(/"/g, '""')}"`).join(',');
  const lines = [headerLine];
  for (const r of rows) {
    const data = mapBookingRow(r, eventMap, baseUrl);
    const cells = HEADERS.map(h => {
      const val = data[h.key];
      if (val === null || val === undefined) return '""';
      if (h.isNumber) return typeof val === 'number' ? String(val) : '0';
      if (h.isPhone) {
        let p = String(val).trim();
        if (/^[=+\-@\t\r0]/.test(p) || p.length >= 11) {
          if (!p.startsWith("'")) p = "'" + p;
        }
        return `"${p.replace(/"/g, '""')}"`;
      }
      const safe = sanitizeFormula(val);
      return `"${safe.replace(/"/g, '""')}"`;
    });
    lines.push(cells.join(','));
  }
  return '\uFEFF' + lines.join('\r\n');
}

async function generateTicketBookingsXlsx(rows, eventMap = {}, baseUrl = 'https://offstagecreators.in') {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Offstage Creators';
  workbook.created = new Date();
  const ws = workbook.addWorksheet('Ticket Bookings', {
    views: [{ state: 'frozen', xSplit: 0, ySplit: 1 }]
  });
  ws.columns = HEADERS.map(h => ({ header: h.header, key: h.key, width: h.width || 20 }));

  const headerRow = ws.getRow(1);
  headerRow.height = 28;
  headerRow.font = { name: 'Segoe UI', size: 10.5, bold: true, color: { argb: 'FFFFFFFF' } };
  headerRow.eachCell(cell => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E293B' } };
  });

  ws.autoFilter = {
    from: { row: 1, column: 1 },
    to: { row: 1, column: HEADERS.length }
  };

  rows.forEach((r, idx) => {
    const data = mapBookingRow(r, eventMap, baseUrl);
    const row = ws.addRow(data);
    row.height = 22;
    HEADERS.forEach(h => {
      const cell = row.getCell(h.key);
      if (idx % 2 === 1) {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8FAFC' } };
      }
      if (h.isPhone) {
        cell.numFmt = '@';
        cell.value = String(data[h.key] || '');
      } else if (h.isNumber) {
        cell.numFmt = '#,##0';
        cell.value = Number(data[h.key] || 0);
      } else {
        cell.value = sanitizeFormula(data[h.key]);
        if (h.wrap) cell.alignment = { vertical: 'top', horizontal: 'left', wrapText: true };
      }
    });
  });

  return workbook.xlsx.writeBuffer();
}

module.exports = {
  generateTicketBookingsCsv,
  generateTicketBookingsXlsx
};
