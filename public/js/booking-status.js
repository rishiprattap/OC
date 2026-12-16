(function () {
  'use strict';

  const parts = window.location.pathname.split('/').filter(Boolean);
  const token = parts[parts.length - 1] || '';

  let resubmitFile = null;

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
      const t = data.ticket;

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

      if (b.bookingStatus === 'CONFIRMED' && t) {
        pillWrap.innerHTML = '<span class="badge" style="background:rgba(110,219,140,0.15); border:1px solid #6edb8c; color:#88f0a4;">✓ CONFIRMED · TICKET ISSUED</span>';
        heading.textContent = 'Your Digital Pass';
        subheading.textContent = 'Present the QR code below at the event entry desk.';

        document.getElementById('digitalTicketCard').style.display = 'block';
        document.getElementById('dtEventName').textContent = t.eventName || evt.title || 'Offstage Creators';
        document.getElementById('dtStatusBadge').textContent = t.status;
        document.getElementById('dtAdmitsBanner').textContent = t.admitsBadge;
        document.getElementById('dtHolder').textContent = t.customerName;
        if (t.secondAttendeeName) {
          document.getElementById('dtSecondRow').style.display = 'flex';
          document.getElementById('dtSecond').textContent = t.secondAttendeeName;
        }
        document.getElementById('dtType').textContent = `${t.ticketTypeName} × ${t.quantity}`;
        document.getElementById('dtTicketId').textContent = t.ticketId;
        document.getElementById('dtBookingId').textContent = t.bookingId;
        document.getElementById('dtDateTime').textContent = [t.eventDate, t.eventTime].filter(Boolean).join(' · ') || 'TBA';
        document.getElementById('dtVenue').textContent = t.venue || 'TBA';
        document.getElementById('dtQrImg').src = t.qrCodeDataUrl || '';
        document.getElementById('dtQrCaption').textContent = `${t.ticketId} · ${t.bookingId}`;
      } else if (b.bookingStatus === 'REJECTED') {
        pillWrap.innerHTML = '<span class="badge" style="background:rgba(226,105,71,0.16); border:1px solid #e26947; color:#ff9e85;">✕ PAYMENT REJECTED</span>';
        heading.textContent = 'Verification Required';
        subheading.textContent = 'Your payment proof could not be verified.';
        document.getElementById('resubmitCard').style.display = 'block';
        document.getElementById('rejectionReasonBox').textContent = `Reason: ${b.rejectionReason || 'Verification failed.'}`;
        if (b.allowResubmit) {
          document.getElementById('resubmitFormWrap').style.display = 'block';
        }
      } else {
        pillWrap.innerHTML = '<span class="badge badge-gold">⏳ PENDING VERIFICATION</span>';
        heading.textContent = 'Booking Under Review';
        subheading.textContent = 'Your digital ticket will appear here and be emailed once our team approves your payment.';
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
      if (!/^[a-zA-Z0-9_-]{6,40}$/.test(utr)) {
        alertBox.style.display = 'block';
        alertBox.style.background = 'rgba(226,105,71,0.15)';
        alertBox.style.color = '#ff9e85';
        alertBox.textContent = 'Please enter a valid UTR (6–40 alphanumeric characters).';
        return;
      }
      if (!resubmitFile) {
        alertBox.style.display = 'block';
        alertBox.style.background = 'rgba(226,105,71,0.15)';
        alertBox.style.color = '#ff9e85';
        alertBox.textContent = 'Please select your payment screenshot.';
        return;
      }

      btnResubmit.disabled = true;
      btnResubmit.textContent = 'SUBMITTING…';
      try {
        const fd = new FormData();
        fd.append('utrNumber', utr);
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
