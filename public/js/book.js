/**
 * Offstage Creators — Customer Multi-Step Ticket Booking Flow
 */
(function () {
  'use strict';

  const mobileToggle = document.getElementById('mobileToggle');
  const mobileDrawer = document.getElementById('mobileDrawer');
  if (mobileToggle && mobileDrawer) {
    mobileToggle.addEventListener('click', () => {
      mobileDrawer.classList.toggle('open');
      mobileToggle.textContent = mobileDrawer.classList.contains('open') ? '✕' : '☰';
    });
  }

  // Determine event slug from /event/:slug/book or ?event=:slug
  const pathMatch = window.location.pathname.match(/\/event\/([^/]+)\/book/);
  const querySlug = new URLSearchParams(window.location.search).get('event');
  const initialSlug = pathMatch ? decodeURIComponent(pathMatch[1]) : (querySlug || (window.__INITIAL_EVENT__?.slug) || '');

  let eventData = null;
  let ticketingData = null;
  let selectedTypeKey = null;
  let quantity = 1;
  let performerMode = 'specific'; // 'specific' | 'experience' | 'all'
  const selectedPerformers = new Set();
  let screenshotFile = null;
  let idempotencyKey = `tkt_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;

  const errorAlert = document.getElementById('bookErrorAlert');
  const successAlert = document.getElementById('bookSuccessAlert');

  function showError(msg) {
    if (!errorAlert) return;
    errorAlert.textContent = msg;
    errorAlert.classList.add('show');
    if (successAlert) successAlert.classList.remove('show');
    errorAlert.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  function clearAlerts() {
    if (errorAlert) errorAlert.classList.remove('show');
    if (successAlert) successAlert.classList.remove('show');
  }

  function esc(str) {
    return String(str || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function goToStep(step) {
    clearAlerts();
    for (let i = 1; i <= 5; i++) {
      const card = document.getElementById(`stepCard${i}`);
      const pill = document.getElementById(`pill${i}`);
      if (card) card.style.display = (i === step) ? 'block' : 'none';
      if (pill) {
        pill.className = 'step-pill';
        if (i < step) pill.classList.add('done');
        else if (i === step) pill.classList.add('active');
      }
    }
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  async function loadUserAuthPrefill() {
    try {
      const res = await fetch('/api/auth/me', { headers: { 'Cache-Control': 'no-cache' } });
      if (!res.ok) return;
      const data = await res.json();
      if (data.success && data.authenticated && data.user) {
        const u = data.user;
        const nameEl = document.getElementById('custName');
        const phoneEl = document.getElementById('custPhone');
        const emailEl = document.getElementById('custEmail');
        const cityEl = document.getElementById('custCity');
        const igEl = document.getElementById('custInstagram');
        if (nameEl && !nameEl.value) nameEl.value = u.name || '';
        if (phoneEl && !phoneEl.value) phoneEl.value = u.phone || '';
        if (emailEl && !emailEl.value) emailEl.value = u.email || '';
        if (cityEl && !cityEl.value && u.city) cityEl.value = u.city;
        if (igEl && !igEl.value && u.instagram) igEl.value = u.instagram;
        const notice = document.getElementById('loggedInNotice');
        if (notice) {
          notice.innerHTML = `● Logged in as <strong>${esc(u.name)}</strong>. Your saved details are pre-filled (editable).`;
          notice.style.display = 'block';
        }
      }
    } catch (_) {}
  }

  async function initTicketingPage() {
    try {
      let targetSlug = initialSlug;
      if (!targetSlug) {
        const activeRes = await fetch('/api/events/active', { cache: 'no-store' });
        const activeJson = await activeRes.json();
        targetSlug = activeJson?.event?.slug || '';
      }
      if (!targetSlug) throw new Error('No event selected.');

      const res = await fetch(`/api/tickets/event/${encodeURIComponent(targetSlug)}`, { cache: 'no-store' });
      const data = await res.json();

      if (!res.ok || !data.success || !data.ticketing?.enabled) {
        document.getElementById('stepsBar').style.display = 'none';
        document.getElementById('unavailableBox').style.display = 'block';
        document.getElementById('unavailableMsg').textContent = data?.error || 'Ticket sales are not enabled for this event.';
        return;
      }

      eventData = data.event;
      ticketingData = data.ticketing;

      document.title = `Book Your Pass | ${eventData.title || eventData.name} — Offstage Creators`;
      document.getElementById('backToEventLink').href = `/event/${encodeURIComponent(eventData.slug)}`;
      document.getElementById('bookEventKicker').textContent = (eventData.name || eventData.title || '').toUpperCase();
      document.getElementById('summaryEventTitle').textContent = eventData.title || eventData.name;
      document.getElementById('summaryEventDateTime').textContent = [eventData.date, eventData.time].filter(Boolean).join(' · ') || 'TBA';
      document.getElementById('summaryEventVenue').textContent = [eventData.venue, eventData.city].filter(Boolean).join(', ') || 'TBA';
      document.getElementById('summaryRemaining').textContent =
        ticketingData.availability.totalCapacity > 0 || ticketingData.availability.remainingInventory > 0
          ? `${ticketingData.availability.remainingInventory} left`
          : 'Open';

      if (!ticketingData.availability.isAvailable) {
        document.getElementById('stepsBar').style.display = 'none';
        document.getElementById('unavailableBox').style.display = 'block';
        document.getElementById('unavailableTitle').textContent =
          ticketingData.availability.status === 'SOLD_OUT' ? 'Tickets Sold Out' : 'Ticket Sales Closed';
        document.getElementById('unavailableMsg').textContent = ticketingData.availability.reason;
        return;
      }

      renderPassCards();
      renderPerformerPills();
      renderPaymentInfo();
      goToStep(1);
    } catch (err) {
      document.getElementById('stepsBar').style.display = 'none';
      document.getElementById('unavailableBox').style.display = 'block';
      document.getElementById('unavailableMsg').textContent = err.message || 'Unable to load event ticket booking.';
    }
  }

  function getSelectedTypeObj() {
    return (ticketingData?.ticketTypes || []).find(t => t.typeKey === selectedTypeKey) || null;
  }

  function getMaxQtyForSelected() {
    const t = getSelectedTypeObj();
    if (!t) return 1;
    const stock = Number(t.remainingQuantity || 0);
    if (stock <= 0 && (t.availableQuantity > 0 || ticketingData.totalCapacity > 0)) return 0;
    return stock > 0 ? Math.min(10, stock) : 10;
  }

  function renderPassCards() {
    const container = document.getElementById('passCardsContainer');
    const types = (ticketingData?.ticketTypes || []).filter(t => t.enabled);
    if (!selectedTypeKey) {
      const firstAvail = types.find(t => t.remainingQuantity > 0 || (t.availableQuantity === 0 && ticketingData.totalCapacity === 0));
      selectedTypeKey = firstAvail ? firstAvail.typeKey : (types[0]?.typeKey || null);
    }

    container.innerHTML = types.map(t => {
      const soldOut = (t.availableQuantity > 0 || ticketingData.totalCapacity > 0) && t.remainingQuantity <= 0;
      const isSelected = selectedTypeKey === t.typeKey && !soldOut;
      const admitText = t.typeKey === 'couple' ? 'Admits 2 Attendees' : 'Admits 1 Attendee';
      const stockText = soldOut
        ? 'SOLD OUT'
        : (t.availableQuantity > 0 || ticketingData.totalCapacity > 0 ? `${t.remainingQuantity} left` : 'Available');

      const hasCardDiscount = Boolean(t.originalPrice && Number(t.originalPrice) > Number(t.price || 0));
      return `
        <button type="button" class="pass-card ${isSelected ? 'selected' : ''} ${soldOut ? 'disabled' : ''}" data-type="${esc(t.typeKey)}" ${soldOut ? 'disabled' : ''}>
          <div>
            <div class="pass-card-top">
              <span class="pass-name">${esc(t.name)}</span>
              <span class="pass-price">${hasCardDiscount ? `<del style="font-family:'Inter',sans-serif; font-size:15px; font-weight:500; color:#8e8477; text-decoration:line-through; text-decoration-thickness:1.5px; margin-right:8px; vertical-align:middle; opacity:0.82;">₹${Number(t.originalPrice).toLocaleString('en-IN')}</del>` : ''}₹${Number(t.price || 0).toLocaleString('en-IN')}</span>
            </div>
            <div class="pass-desc">${esc(t.description || (t.typeKey === 'couple' ? 'Entry pass valid for two attendees together.' : 'Standard individual entry pass.'))}</div>
          </div>
          <div class="pass-meta-row">
            <span class="pass-badge">${admitText}</span>
            <span class="pass-stock ${t.remainingQuantity <= 5 ? 'low' : ''}">${stockText}</span>
          </div>
        </button>
      `;
    }).join('');

    container.querySelectorAll('.pass-card:not(.disabled)').forEach(btn => {
      btn.addEventListener('click', () => {
        selectedTypeKey = btn.getAttribute('data-type');
        quantity = 1;
        renderPassCards();
        updatePassSummary();
      });
    });

    updatePassSummary();
  }

  function updatePassSummary() {
    const t = getSelectedTypeObj();
    const maxQ = getMaxQtyForSelected();
    if (quantity > maxQ && maxQ > 0) quantity = maxQ;
    if (quantity < 1) quantity = 1;

    document.getElementById('qtyDisplay').textContent = String(quantity);
    document.getElementById('qtyMinusBtn').disabled = quantity <= 1;
    document.getElementById('qtyPlusBtn').disabled = quantity >= maxQ;

    const secondField = document.getElementById('secondAttendeeField');
    const secondReqTag = document.getElementById('secondAttendeeReqTag');
    if (t && t.typeKey === 'couple' && ticketingData.allowCoupleSecondAttendee) {
      secondField.style.display = 'block';
      secondReqTag.textContent = ticketingData.coupleSecondAttendeeRequired ? '*' : '(Optional)';
      secondReqTag.style.color = ticketingData.coupleSecondAttendeeRequired ? '#e4ad57' : '#8e8477';
    } else {
      secondField.style.display = 'none';
    }

    const total = t ? Number(t.price || 0) * quantity : 0;
    document.getElementById('selectedPassSummary').textContent = t ? `${t.name} × ${quantity}` : '—';
    document.getElementById('totalPayableDisplay').textContent = `₹${total.toLocaleString('en-IN')}`;
    document.getElementById('payPassSummary').textContent = t ? `${t.name} × ${quantity}` : '—';
    document.getElementById('payExactAmount').textContent = `₹${total.toLocaleString('en-IN')}`;
  }

  document.getElementById('qtyMinusBtn').addEventListener('click', () => {
    if (quantity > 1) { quantity--; updatePassSummary(); }
  });
  document.getElementById('qtyPlusBtn').addEventListener('click', () => {
    if (quantity < getMaxQtyForSelected()) { quantity++; updatePassSummary(); }
  });

  function renderPerformerPills() {
    const container = document.getElementById('performerPillsContainer');
    const hosts = Array.isArray(ticketingData?.hostsPerformers) ? ticketingData.hostsPerformers : [];

    if (hosts.length === 0 && performerMode === 'specific') {
      performerMode = 'experience';
    }

    const pillsHtml = hosts.map(name => {
      const active = performerMode === 'specific' && selectedPerformers.has(name);
      return `<button type="button" class="performer-pill ${active ? 'selected' : ''}" data-performer="${esc(name)}">${active ? '✓ ' : ''}${esc(name)}</button>`;
    }).join('');

    const expActive = performerMode === 'experience';
    const allActive = performerMode === 'all';

    container.innerHTML = `
      ${pillsHtml}
      <button type="button" class="performer-pill special ${allActive ? 'selected' : ''}" data-special="all">${allActive ? '✓ ' : '✦ '}All performers</button>
      <button type="button" class="performer-pill special ${expActive ? 'selected' : ''}" data-special="experience">${expActive ? '✓ ' : '🎭 '}Just here for the experience</button>
    `;

    container.querySelectorAll('[data-performer]').forEach(btn => {
      btn.addEventListener('click', () => {
        const name = btn.getAttribute('data-performer');
        performerMode = 'specific';
        if (selectedPerformers.has(name)) selectedPerformers.delete(name);
        else selectedPerformers.add(name);
        renderPerformerPills();
      });
    });

    container.querySelectorAll('[data-special]').forEach(btn => {
      btn.addEventListener('click', () => {
        performerMode = btn.getAttribute('data-special');
        selectedPerformers.clear();
        renderPerformerPills();
      });
    });
  }

  function renderPaymentInfo() {
    const qrImg = document.getElementById('eventPayQrImg');
    const qrFrame = document.getElementById('qrFrameWrap');
    const noQr = document.getElementById('noQrNotice');
    if (ticketingData.paymentQrUrl) {
      qrImg.src = ticketingData.paymentQrUrl;
      qrFrame.style.display = 'inline-block';
      noQr.style.display = 'none';
    } else {
      qrFrame.style.display = 'none';
      noQr.style.display = 'block';
    }
    document.getElementById('eventPayeeName').textContent = ticketingData.payeeName || 'Offstage Creators';
    document.getElementById('eventUpiId').textContent = ticketingData.upiId || 'Not configured';
    document.getElementById('upiCopyRow').style.display = ticketingData.upiId ? 'flex' : 'none';
    document.getElementById('eventPayInstructions').textContent =
      ticketingData.paymentInstructions || 'Scan the QR code or pay using the UPI ID, then enter your UTR and upload the payment screenshot.';

    const manual = ticketingData.manualVerificationEnabled !== false;
    document.getElementById('utrFieldWrap').style.display = manual ? 'block' : 'none';
    document.getElementById('screenshotFieldWrap').style.display = manual ? 'block' : 'none';
  }

  // Copy UPI
  document.getElementById('copyTicketUpiBtn').addEventListener('click', async () => {
    const upi = document.getElementById('eventUpiId').textContent.trim();
    if (!upi) return;
    try {
      await navigator.clipboard.writeText(upi);
      const btn = document.getElementById('copyTicketUpiBtn');
      btn.textContent = 'COPIED ✓';
      setTimeout(() => { btn.textContent = 'COPY'; }, 1800);
    } catch (_) {}
  });

  // Screenshot picker & preview
  const dropzone = document.getElementById('proofDropzone');
  const fileInput = document.getElementById('proofFileInput');
  const previewBox = document.getElementById('proofPreviewBox');
  const previewImg = document.getElementById('proofPreviewImg');

  function handleProofFile(file) {
    clearAlerts();
    const allowed = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'];
    if (!allowed.includes(String(file.type || '').toLowerCase())) {
      showError('Only JPG, JPEG, PNG, and WebP images are allowed.');
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      showError('Screenshot size must be under 5 MB.');
      return;
    }
    screenshotFile = file;
    const reader = new FileReader();
    reader.onload = (e) => {
      previewImg.src = e.target.result;
      previewBox.style.display = 'block';
    };
    reader.readAsDataURL(file);
  }

  dropzone.addEventListener('click', () => fileInput.click());
  dropzone.addEventListener('dragover', (e) => { e.preventDefault(); dropzone.classList.add('dragover'); });
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('dragover');
    if (e.dataTransfer.files?.[0]) handleProofFile(e.dataTransfer.files[0]);
  });
  fileInput.addEventListener('change', (e) => {
    if (e.target.files?.[0]) handleProofFile(e.target.files[0]);
  });
  document.getElementById('proofRemoveBtn').addEventListener('click', () => {
    screenshotFile = null;
    fileInput.value = '';
    previewImg.src = '';
    previewBox.style.display = 'none';
  });

  // Step Navigation Buttons
  document.getElementById('btnStep1Next').addEventListener('click', () => {
    const name = document.getElementById('custName').value.trim();
    const phone = document.getElementById('custPhone').value.replace(/\D/g, '');
    const email = document.getElementById('custEmail').value.trim();
    const city = document.getElementById('custCity').value.trim();
    if (name.length < 2) return showError('Please enter your full name.');
    if (phone.length < 10 || phone.length > 15) return showError('Please enter a valid 10-digit mobile number.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return showError('Please enter a valid email address.');
    if (city.length < 2) return showError('Please enter your city.');
    goToStep(2);
  });

  document.getElementById('btnStep2Back').addEventListener('click', () => goToStep(1));
  document.getElementById('btnStep2Next').addEventListener('click', () => {
    const t = getSelectedTypeObj();
    if (!t) return showError('Please select a ticket pass.');
    if (t.typeKey === 'couple' && ticketingData.allowCoupleSecondAttendee && ticketingData.coupleSecondAttendeeRequired) {
      if (!document.getElementById('secondAttendeeName').value.trim()) {
        return showError('Please enter the second attendee name for Couple Pass.');
      }
    }
    goToStep(3);
  });

  document.getElementById('btnStep3Back').addEventListener('click', () => goToStep(2));
  document.getElementById('btnStep3Next').addEventListener('click', async () => {
    if (performerMode === 'specific' && selectedPerformers.size === 0) {
      return showError('Please select at least one performer or choose "All performers" / "Just here for the experience".');
    }
    const t = getSelectedTypeObj();
    if (!t) return showError('Please select a ticket pass.');

    const btn = document.getElementById('btnStep3Next');
    const origText = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'SAVING REGISTRATION…';
    clearAlerts();

    try {
      const payload = {
        eventSlug: eventData.slug,
        customerName: document.getElementById('custName').value.trim(),
        customerPhone: document.getElementById('custPhone').value.replace(/\D/g, ''),
        customerEmail: document.getElementById('custEmail').value.trim().toLowerCase(),
        city: document.getElementById('custCity').value.trim(),
        instagram: (document.getElementById('custInstagram')?.value || '').trim().replace(/^@+/, ''),
        ticketTypeKey: t.typeKey,
        quantity,
        secondAttendeeName: (document.getElementById('secondAttendeeName')?.value || '').trim(),
        performerSelectionMode: performerMode,
        selectedPerformers: Array.from(selectedPerformers),
        idempotencyKey
      };

      const res = await fetch('/api/tickets/registrations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        showError(data.error || 'Could not save registration. Please try again.');
        btn.disabled = false;
        btn.textContent = origText;
        return;
      }

      window.location.href = data.paymentUrl || `/payment/${encodeURIComponent(data.statusToken)}`;
    } catch (err) {
      showError('Network error while saving your registration. Please try again.');
      btn.disabled = false;
      btn.textContent = origText;
    }
  });

  document.getElementById('btnStep4Back').addEventListener('click', () => goToStep(3));

  // Final Submit Booking
  document.getElementById('btnSubmitBooking').addEventListener('click', async () => {
    clearAlerts();
    const btn = document.getElementById('btnSubmitBooking');
    const t = getSelectedTypeObj();
    const total = Number(t?.price || 0) * quantity;
    const manual = ticketingData.manualVerificationEnabled !== false;
    const utr = document.getElementById('ticketUtrInput').value.trim().toUpperCase();

    if (total > 0 && manual) {
      if (!/^[a-zA-Z0-9_-]{6,40}$/.test(utr)) {
        return showError('Please enter a valid UPI Transaction ID / UTR (6–40 alphanumeric characters).');
      }
      if (!screenshotFile) {
        return showError('Please upload your payment screenshot.');
      }
    }

    btn.disabled = true;
    btn.textContent = 'SUBMITTING BOOKING…';

    try {
      const fd = new FormData();
      fd.append('eventSlug', eventData.slug);
      fd.append('customerName', document.getElementById('custName').value.trim());
      fd.append('customerPhone', document.getElementById('custPhone').value.replace(/\D/g, ''));
      fd.append('customerEmail', document.getElementById('custEmail').value.trim().toLowerCase());
      fd.append('ticketTypeKey', t.typeKey);
      fd.append('quantity', String(quantity));
      fd.append('secondAttendeeName', document.getElementById('secondAttendeeName').value.trim());
      fd.append('performerSelectionMode', performerMode);
      fd.append('selectedPerformers', JSON.stringify(Array.from(selectedPerformers)));
      fd.append('utrNumber', utr);
      fd.append('idempotencyKey', idempotencyKey);
      if (screenshotFile) {
        fd.append('screenshot', screenshotFile);
      }

      const res = await fetch('/api/tickets/bookings', {
        method: 'POST',
        body: fd,
        credentials: 'include'
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        showError(data.error || 'Could not submit booking.');
        btn.disabled = false;
        btn.textContent = 'SUBMIT BOOKING →';
        return;
      }

      const b = data.booking;
      document.getElementById('confBookingId').textContent = b.bookingId;
      document.getElementById('confPass').textContent = `${b.ticketTypeName} × ${b.quantity}`;
      document.getElementById('confAmount').textContent = `₹${Number(b.totalAmount || 0).toLocaleString('en-IN')}`;
      document.getElementById('confStatusLink').href = b.statusUrl || `/booking-status/${encodeURIComponent(b.statusToken)}`;
      goToStep(5);
    } catch (err) {
      showError('Network error while submitting booking. Please try again.');
      btn.disabled = false;
      btn.textContent = 'SUBMIT BOOKING →';
    }
  });

  loadUserAuthPrefill();
  initTicketingPage();
})();
