/**
 * Offstage Creators — Dedicated Payment & Screenshot Upload Page (/payment/:token)
 */
(function () {
  'use strict';

  const parts = window.location.pathname.split('/').filter(Boolean);
  const token = parts[parts.length - 1] || '';

  let selectedFile = null;
  let isUploading = false;
  let timerInterval = null;
  let deadlineMs = null;
  let serverClockOffsetMs = 0;

  function showError(msg) {
    const errEl = document.getElementById('payAlertError');
    const okEl = document.getElementById('payAlertSuccess');
    if (okEl) okEl.classList.remove('show');
    if (errEl) {
      errEl.textContent = msg;
      errEl.classList.add('show');
      errEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }

  function clearAlerts() {
    document.getElementById('payAlertError')?.classList.remove('show');
    document.getElementById('payAlertSuccess')?.classList.remove('show');
  }

  function startCountdown() {
    if (timerInterval) clearInterval(timerInterval);
    if (!deadlineMs) return;

    const tick = () => {
      const nowAdj = Date.now() + serverClockOffsetMs;
      const diff = Math.max(0, deadlineMs - nowAdj);
      const totalSecs = Math.floor(diff / 1000);
      const mins = Math.floor(totalSecs / 60);
      const secs = totalSecs % 60;
      const clock = document.getElementById('payCountdownClock');
      if (clock) {
        clock.textContent = `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
      }
      if (diff <= 0) {
        clearInterval(timerInterval);
        loadPaymentRegistration();
      }
    };
    tick();
    timerInterval = setInterval(tick, 1000);
  }

  function renderRegistrationState(data) {
    const b = data.booking;
    const evt = data.event || {};

    document.getElementById('payLoading').style.display = 'none';
    document.getElementById('payContent').style.display = 'block';

    document.getElementById('payRegIdTop').textContent = b.registrationId || b.bookingId;
    document.getElementById('payEventName').textContent = evt.title || b.eventSlug;
    document.getElementById('payParticipantName').textContent = b.customerName;
    document.getElementById('payRegId').textContent = b.registrationId || b.bookingId;
    document.getElementById('payCategoryQty').textContent = `${b.ticketTypeName} × ${b.quantity}`;
    document.getElementById('payTotalAmount').textContent = `₹${Number(b.totalAmount || 0).toLocaleString('en-IN')}`;
    document.getElementById('payStatusText').textContent = b.paymentStatus;
    if (evt.slug) {
      document.getElementById('backToEventsLink').href = `/event/${encodeURIComponent(evt.slug)}`;
    }

    // Event Payment Info
    const qrImg = document.getElementById('payQrImg');
    const qrFrame = document.getElementById('payQrFrame');
    const noQr = document.getElementById('payNoQr');
    if (evt.paymentQrUrl) {
      qrImg.src = evt.paymentQrUrl;
      qrFrame.style.display = 'inline-block';
      noQr.style.display = 'none';
    } else {
      qrFrame.style.display = 'none';
      noQr.style.display = 'block';
    }
    document.getElementById('payPayeeName').textContent = evt.payeeName || 'Offstage Creators';
    document.getElementById('payUpiId').textContent = evt.upiId || 'Not configured';
    document.getElementById('payUpiRow').style.display = evt.upiId ? 'flex' : 'none';
    document.getElementById('payInstructions').textContent =
      evt.paymentInstructions || 'Scan the QR code or transfer using the UPI ID above, then upload your payment screenshot.';

    const pStat = String(b.paymentStatus || '').toUpperCase();
    const bStat = String(b.bookingStatus || '').toUpperCase();

    const timerBanner = document.getElementById('payTimerBanner');
    const uploadSec = document.getElementById('payUploadSection');
    const underReviewBox = document.getElementById('payUnderReviewBox');
    const approvedBox = document.getElementById('payApprovedBox');
    const expiredBox = document.getElementById('payExpiredBox');
    const rejectedBox = document.getElementById('payRejectedBox');
    const badge = document.getElementById('payStatusBadge');

    timerBanner.style.display = 'none';
    uploadSec.style.display = 'none';
    underReviewBox.style.display = 'none';
    approvedBox.style.display = 'none';
    expiredBox.style.display = 'none';
    rejectedBox.style.display = 'none';
    if (timerInterval) clearInterval(timerInterval);

    if (['PAYMENT_APPROVED', 'PAID'].includes(pStat) || ['PAYMENT_APPROVED', 'CONFIRMED'].includes(bStat)) {
      badge.className = 'badge';
      badge.style.cssText = 'background:rgba(110,219,140,0.16); border:1px solid #6edb8c; color:#88f0a4;';
      badge.textContent = '✓ APPROVED';
      document.getElementById('payHeading').textContent = 'Payment Approved';
      document.getElementById('paySubheading').textContent = 'Your official pass has been generated.';
      approvedBox.style.display = 'block';
      document.getElementById('payOpenPassBtn').href = `/booking-status/${encodeURIComponent(token)}`;
      document.getElementById('payDownloadPdfBtn').href = b.pdfDownloadUrl || `/api/tickets/bookings/status/${encodeURIComponent(token)}/pdf`;
    } else if (['PAYMENT_UNDER_REVIEW', 'PENDING'].includes(pStat)) {
      badge.className = 'badge badge-gold';
      badge.textContent = '⏳ PAYMENT UNDER REVIEW';
      document.getElementById('payHeading').textContent = 'Payment Under Review';
      document.getElementById('paySubheading').textContent = 'Your payment proof has been received and queued for verification.';
      underReviewBox.style.display = 'block';
      document.getElementById('payTrackStatusBtn').href = `/booking-status/${encodeURIComponent(token)}`;
    } else if (pStat === 'PAYMENT_EXPIRED' || bStat === 'PAYMENT_EXPIRED') {
      badge.className = 'badge';
      badge.style.cssText = 'background:rgba(226,105,71,0.16); border:1px solid #e26947; color:#ff9e85;';
      badge.textContent = '⌛ PAYMENT EXPIRED';
      document.getElementById('payHeading').textContent = 'Payment Window Expired';
      document.getElementById('paySubheading').textContent = 'The 30-minute timer elapsed before a screenshot was submitted.';
      expiredBox.style.display = 'block';
    } else if (['PAYMENT_REJECTED', 'REJECTED'].includes(pStat)) {
      badge.className = 'badge';
      badge.style.cssText = 'background:rgba(226,105,71,0.16); border:1px solid #e26947; color:#ff9e85;';
      badge.textContent = '✕ PAYMENT REJECTED';
      document.getElementById('payHeading').textContent = 'Upload Corrected Screenshot';
      document.getElementById('paySubheading').textContent = 'Your previous payment proof could not be verified.';
      rejectedBox.style.display = 'block';
      document.getElementById('payRejectedReason').textContent = b.rejectionReason || 'Verification failed.';
      if (b.allowResubmit) {
        uploadSec.style.display = 'block';
      }
    } else {
      // AWAITING_PAYMENT
      badge.className = 'badge badge-gold';
      badge.textContent = '⏳ AWAITING PAYMENT';
      uploadSec.style.display = 'block';
      if (b.paymentDeadline) {
        if (data.serverNow) {
          serverClockOffsetMs = new Date(data.serverNow).getTime() - Date.now();
        }
        deadlineMs = new Date(b.paymentDeadline).getTime();
        timerBanner.style.display = 'flex';
        startCountdown();
      }
    }
  }

  async function loadPaymentRegistration() {
    if (!token) {
      document.getElementById('payLoading').style.display = 'none';
      document.getElementById('payErrorPage').style.display = 'block';
      document.getElementById('payErrorPageMsg').textContent = 'Missing registration token.';
      return;
    }

    try {
      const res = await fetch(`/api/tickets/registrations/${encodeURIComponent(token)}`, { cache: 'no-store' });
      const data = await res.json();
      if (!res.ok || !data.success) {
        document.getElementById('payLoading').style.display = 'none';
        document.getElementById('payErrorPage').style.display = 'block';
        document.getElementById('payErrorPageMsg').textContent = data.error || 'Could not load registration.';
        return;
      }
      renderRegistrationState(data);
    } catch (_) {
      document.getElementById('payLoading').textContent = 'Network error loading payment page. Please refresh.';
    }
  }

  // Copy UPI
  document.getElementById('payCopyUpiBtn')?.addEventListener('click', async () => {
    const upi = document.getElementById('payUpiId').textContent.trim();
    if (!upi) return;
    try {
      await navigator.clipboard.writeText(upi);
      const btn = document.getElementById('payCopyUpiBtn');
      btn.textContent = 'COPIED ✓';
      setTimeout(() => { btn.textContent = 'COPY'; }, 1800);
    } catch (_) {}
  });

  // File Selection & Preview
  const dropzone = document.getElementById('payDropzone');
  const fileInput = document.getElementById('payFileInput');
  const previewBox = document.getElementById('payPreviewBox');
  const previewImg = document.getElementById('payPreviewImg');
  const previewPdf = document.getElementById('payPreviewPdf');

  function handleSelectedProof(file) {
    clearAlerts();
    const allowed = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'application/pdf'];
    if (!allowed.includes(String(file.type || '').toLowerCase())) {
      showError('Only JPG, JPEG, PNG, WebP, or PDF files are allowed.');
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      showError('File size must be under 5 MB.');
      return;
    }
    selectedFile = file;
    previewBox.style.display = 'block';
    if (file.type === 'application/pdf') {
      previewImg.style.display = 'none';
      previewPdf.style.display = 'block';
      previewPdf.textContent = `📄 ${file.name} (${Math.round(file.size / 1024)} KB)`;
    } else {
      previewPdf.style.display = 'none';
      const reader = new FileReader();
      reader.onload = (e) => {
        previewImg.src = e.target.result;
        previewImg.style.display = 'block';
      };
      reader.readAsDataURL(file);
    }
  }

  if (dropzone && fileInput) {
    dropzone.addEventListener('click', () => fileInput.click());
    dropzone.addEventListener('dragover', (e) => { e.preventDefault(); dropzone.classList.add('dragover'); });
    dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
    dropzone.addEventListener('drop', (e) => {
      e.preventDefault();
      dropzone.classList.remove('dragover');
      if (e.dataTransfer.files?.[0]) handleSelectedProof(e.dataTransfer.files[0]);
    });
    fileInput.addEventListener('change', (e) => {
      if (e.target.files?.[0]) handleSelectedProof(e.target.files[0]);
    });
  }

  document.getElementById('payRemoveFileBtn')?.addEventListener('click', () => {
    selectedFile = null;
    if (fileInput) fileInput.value = '';
    previewImg.src = '';
    previewBox.style.display = 'none';
  });

  // Upload Proof with Real XHR Progress & Duplicate Submit Guard
  document.getElementById('btnUploadProof')?.addEventListener('click', () => {
    if (isUploading) return;
    clearAlerts();

    const utr = (document.getElementById('payUtrInput')?.value || '').trim().toUpperCase();
    if (utr && !/^[a-zA-Z0-9_-]{6,40}$/.test(utr)) {
      return showError('UPI Reference / UTR must be 6–40 alphanumeric characters.');
    }
    if (!selectedFile) {
      return showError('Please select a payment screenshot (JPG, JPEG, PNG, or PDF).');
    }

    isUploading = true;
    const btn = document.getElementById('btnUploadProof');
    const progWrap = document.getElementById('payProgressWrap');
    const progFill = document.getElementById('payProgressFill');
    const progPct = document.getElementById('payProgressPct');
    const progLabel = document.getElementById('payProgressLabel');

    btn.disabled = true;
    btn.textContent = 'UPLOADING SCREENSHOT…';
    if (progWrap) progWrap.style.display = 'block';
    if (progFill) progFill.style.width = '5%';
    if (progPct) progPct.textContent = '5%';

    const fd = new FormData();
    if (utr) fd.append('utrNumber', utr);
    fd.append('screenshot', selectedFile);

    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/tickets/registrations/${encodeURIComponent(token)}/payment-proof`, true);
    xhr.withCredentials = true;

    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && e.total > 0) {
        const pct = Math.min(98, Math.round((e.loaded / e.total) * 100));
        if (progFill) progFill.style.width = `${pct}%`;
        if (progPct) progPct.textContent = `${pct}%`;
      }
    };

    xhr.onload = () => {
      isUploading = false;
      let data = null;
      try { data = JSON.parse(xhr.responseText || '{}'); } catch (_) { data = {}; }

      if (xhr.status >= 200 && xhr.status < 300 && data.success) {
        if (progFill) progFill.style.width = '100%';
        if (progPct) progPct.textContent = '100%';
        if (progLabel) progLabel.textContent = 'Uploaded ✓';
        const okEl = document.getElementById('payAlertSuccess');
        if (okEl) {
          okEl.textContent = data.message || 'Your payment screenshot has been submitted successfully. Your payment is currently under review. Your ticket will be emailed once the payment is approved.';
          okEl.classList.add('show');
        }
        loadPaymentRegistration();
      } else {
        if (progWrap) progWrap.style.display = 'none';
        btn.disabled = false;
        btn.textContent = 'SUBMIT PAYMENT SCREENSHOT →';
        showError(data.error || 'Could not upload payment screenshot.');
        if (xhr.status === 409 || xhr.status === 410) {
          loadPaymentRegistration();
        }
      }
    };

    xhr.onerror = () => {
      isUploading = false;
      if (progWrap) progWrap.style.display = 'none';
      btn.disabled = false;
      btn.textContent = 'SUBMIT PAYMENT SCREENSHOT →';
      showError('Network error uploading file. Please try again.');
    };

    xhr.send(fd);
  });

  loadPaymentRegistration();
})();
