(function () {
  'use strict';

  const parts = window.location.pathname.split('/').filter(Boolean);
  const token = parts[parts.length - 1] || '';
  let resubmitFile = null;

  function esc(str) {
    return String(str || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  async function loadStatus() {
    if (!token) {
      showErr('Missing booking status token.');
      return;
    }
    try {
      const res = await fetch(`/api/tickets/bookings/status/${encodeURIComponent(token)}`, { cache: 'no-store' });
      const data = await res.json();
      if (!res.ok || !data.success) {
        showErr(data.error || 'Booking not found.');
        return;
      }

      const b = data.booking;
      const evt = data.event || {};
      const tickets = Array.isArray(data.tickets) && data.tickets.length > 0 ? data.tickets : (data.ticket ? [data.ticket] : []);
      const t = tickets[0] || null;

      document.getElementById('statusLoading').style.display = 'none';
      document.getElementById('statusContent').style.display = 'block';

      document.getElementById('bsBookingId').textContent = b.bookingId;
      document.getElementById('bsEvent').textContent = evt.title || b.eventSlug;
      document.getElementById('bsName').textContent = b.customerName;
      document.getElementById('bsPass').textContent = `${b.ticketTypeName} × ${b.quantity}`;
      document.getElementById('bsAmount').textContent = `₹${Number(b.totalAmount || 0).toLocaleString('en-IN')}`;
      document.getElementById('bsPerformers').textContent = (b.selectedPerformers || []).join(', ') || '—';
      document.getElementById('bsUtr').textContent = b.utrNumber || '—';
      document.getElementById('bsPaymentStatus').textContent = b.paymentStatus;

      const pillWrap = document.getElementById('statusPillWrap');
      const heading = document.getElementById('statusHeading');
      const subheading = document.getElementById('statusSubheading');

      const pStat = String(b.paymentStatus || '').toUpperCase();
      const bStat = String(b.bookingStatus || '').toUpperCase();
      const isApproved = ['PAYMENT_APPROVED', 'PAID'].includes(pStat) || ['PAYMENT_APPROVED', 'CONFIRMED'].includes(bStat);
      const isRejected = ['PAYMENT_REJECTED', 'REJECTED'].includes(pStat) || ['PAYMENT_REJECTED', 'REJECTED'].includes(bStat);

      if (isApproved && t) {
        pillWrap.innerHTML = '<span class="badge" style="background:rgba(110,219,140,0.15); border:1px solid #6edb8c; color:#88f0a4;">✓ APPROVED · TICKET ISSUED</span>';
        heading.textContent = tickets.length > 1 ? 'Your Digital Passes' : 'Your Digital Pass';
        subheading.textContent = 'Present your QR code or downloadable PDF ticket at the event entry desk.';

        document.getElementById('digitalTicketCard').style.display = 'block';
        document.getElementById('dtEventName').textContent = t.eventName || evt.title || 'Offstage Creators';
        document.getElementById('dtStatusBadge').textContent = t.status;
        document.getElementById('dtAdmitsBanner').textContent = t.admitsBadge;
        document.getElementById('dtHolder').textContent = t.customerName;
        if (t.secondAttendeeName) {
          document.getElementById('dtSecondRow').style.display = 'flex';
          document.getElementById('dtSecond').textContent = t.secondAttendeeName;
        }
        document.getElementById('dtType').textContent = `${b.ticketTypeName} × ${b.quantity}`;
        document.getElementById('dtTicketId').textContent = tickets.map(tk => tk.ticketNumber || tk.ticketId).join(', ');
        document.getElementById('dtBookingId').textContent = b.bookingId;
        document.getElementById('dtDateTime').textContent = [t.eventDate, t.eventTime].filter(Boolean).join(' · ') || 'TBA';
        document.getElementById('dtVenue').textContent = t.venue || 'TBA';

        const pdfDownloadHref = b.pdfDownloadUrl || `/api/tickets/bookings/status/${encodeURIComponent(token)}/pdf`;
        const pdfInlineHref = `${pdfDownloadHref}${pdfDownloadHref.includes('?') ? '&' : '?'}inline=1`;
        const pdfBtn = document.getElementById('dtDownloadPdfBtn');
        const previewBtn = document.getElementById('dtPreviewPdfBtn');
        const embedWrap = document.getElementById('dtPdfEmbedWrap');
        const embedFrame = document.getElementById('dtPdfEmbedFrame');
        if (pdfBtn) pdfBtn.href = pdfDownloadHref;
        if (previewBtn) previewBtn.href = pdfInlineHref;
        if (embedWrap && embedFrame) {
          embedFrame.src = pdfInlineHref;
          embedWrap.style.display = 'block';
        }

        const qrContainer = document.getElementById('dtQrContainer');
        if (tickets.length === 1) {
          document.getElementById('dtQrImg').src = t.qrCodeDataUrl || '';
          document.getElementById('dtQrCaption').textContent = `${t.ticketId} · ${b.bookingId}`;
        } else if (qrContainer) {
          qrContainer.innerHTML = tickets.map((tk, idx) => `
            <div style="background:#0a0908; border:1px solid #2a231c; border-radius:12px; padding:16px; margin-bottom:14px;">
              <div style="font-size:11px; font-weight:800; color:#e4ad57; letter-spacing:0.1em; margin-bottom:10px;">
                TICKET ${idx + 1} OF ${tickets.length} · ${esc(tk.ticketId)} (${esc(tk.status)})
              </div>
              <div class="qr-box"><img src="${tk.qrCodeDataUrl || ''}" alt="QR ${esc(tk.ticketId)}"></div>
              <div style="font-family:monospace; font-size:12px; color:#8e8477; margin-top:8px;">
                <a href="${esc(tk.verifyUrl)}" style="color:#e4ad57;">Verify ${esc(tk.ticketId)} ↗</a>
              </div>
            </div>
          `).join('');
        }
      } else if (isRejected) {
        pillWrap.innerHTML = '<span class="badge" style="background:rgba(226,105,71,0.16); border:1px solid #e26947; color:#ff9e85;">✕ PAYMENT REJECTED</span>';
        heading.textContent = 'Verification Required';
        subheading.textContent = 'Your payment proof could not be verified.';
        document.getElementById('resubmitCard').style.display = 'block';
        document.getElementById('rejectionReasonBox').textContent = `Reason: ${b.rejectionReason || 'Verification failed.'}`;
        if (b.allowResubmit) {
          document.getElementById('resubmitFormWrap').style.display = 'block';
        }
      } else if (pStat === 'AWAITING_PAYMENT') {
        pillWrap.innerHTML = '<span class="badge badge-gold">⏳ AWAITING PAYMENT</span>';
        heading.textContent = 'Complete Your Payment';
        subheading.innerHTML = `Your registration details are saved. <a href="/payment/${encodeURIComponent(token)}" class="cta" style="margin-top:14px; display:inline-flex;">PROCEED TO PAYMENT PAGE →</a>`;
      } else if (pStat === 'PAYMENT_EXPIRED') {
        pillWrap.innerHTML = '<span class="badge" style="background:rgba(226,105,71,0.16); border:1px solid #e26947; color:#ff9e85;">⌛ PAYMENT EXPIRED</span>';
        heading.textContent = 'Payment Window Expired';
        subheading.textContent = 'Your 30-minute payment timer expired before a screenshot was uploaded. Contact support@offstagecreators.in if you need your registration reopened.';
      } else {
        pillWrap.innerHTML = '<span class="badge badge-gold">⏳ PAYMENT UNDER REVIEW</span>';
        heading.textContent = 'Payment Under Review';
        subheading.textContent = 'Your payment screenshot has been submitted successfully. Your payment is currently under review. Your ticket will be emailed once the payment is approved.';
      }
    } catch (err) {
      showErr('Network error loading booking status.');
    }
  }

  function showErr(msg) {
    document.getElementById('statusLoading').style.display = 'none';
    document.getElementById('statusError').style.display = 'block';
    document.getElementById('statusErrorMsg').textContent = msg;
  }

  const dz = document.getElementById('resubmitDropzone');
  const fi = document.getElementById('resubmitFileInput');
  if (dz && fi) {
    dz.addEventListener('click', () => fi.click());
    fi.addEventListener('change', (e) => {
      if (e.target.files?.[0]) {
        resubmitFile = e.target.files[0];
        document.getElementById('resubmitFileLabel').textContent = `✓ Selected: ${resubmitFile.name}`;
      }
    });
  }

  const btnResubmit = document.getElementById('btnResubmitProof');
  if (btnResubmit) {
    btnResubmit.addEventListener('click', async () => {
      const alertBox = document.getElementById('resubmitAlert');
      const utr = document.getElementById('resubmitUtr').value.trim().toUpperCase();
      if (utr && !/^[a-zA-Z0-9_-]{6,40}$/.test(utr)) {
        alertBox.style.display = 'block';
        alertBox.style.background = 'rgba(226,105,71,0.15)';
        alertBox.style.color = '#ff9e85';
        alertBox.textContent = 'UTR must be 6–40 alphanumeric characters.';
        return;
      }
      if (!resubmitFile) {
        alertBox.style.display = 'block';
        alertBox.style.background = 'rgba(226,105,71,0.15)';
        alertBox.style.color = '#ff9e85';
        alertBox.textContent = 'Please select your payment screenshot or PDF receipt.';
        return;
      }

      btnResubmit.disabled = true;
      btnResubmit.textContent = 'SUBMITTING…';
      try {
        const fd = new FormData();
        if (utr) fd.append('utrNumber', utr);
        fd.append('screenshot', resubmitFile);
        const res = await fetch(`/api/tickets/bookings/status/${encodeURIComponent(token)}/resubmit`, {
          method: 'POST',
          body: fd
        });
        const data = await res.json();
        if (!res.ok || !data.success) {
          alertBox.style.display = 'block';
          alertBox.style.background = 'rgba(226,105,71,0.15)';
          alertBox.style.color = '#ff9e85';
          alertBox.textContent = data.error || 'Resubmission failed.';
          btnResubmit.disabled = false;
          btnResubmit.textContent = 'RESUBMIT PAYMENT PROOF →';
          return;
        }
        window.location.reload();
      } catch (_) {
        btnResubmit.disabled = false;
        btnResubmit.textContent = 'RESUBMIT PAYMENT PROOF →';
      }
    });
  }

  loadStatus();
})();
