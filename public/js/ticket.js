(function () {
  'use strict';

  const parts = window.location.pathname.split('/').filter(Boolean);
  const queryToken = new URLSearchParams(window.location.search).get('token');
  let token = queryToken || '';
  if (!token) {
    if (parts[0] === 'verify' && parts[1]) token = parts[1];
    else if (parts[0] === 'ticket' && parts[1] === 'verify' && parts[2]) token = parts[2];
  }

  function esc(str) {
    return String(str || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  async function verify() {
    const loading = document.getElementById('verifyLoading');
    const result = document.getElementById('verifyResult');
    const actionsEl = document.getElementById('verifyActions');

    if (!token) {
      loading.style.display = 'none';
      result.style.display = 'block';
      document.getElementById('verifyBadge').innerHTML = '<span class="badge" style="background:rgba(226,105,71,0.16); border:1px solid #e26947; color:#ff9e85;">INVALID TICKET</span>';
      document.getElementById('verifyTitle').textContent = 'Invalid Ticket';
      document.getElementById('verifySub').textContent = 'Please scan a valid Offstage Creators ticket QR code.';
      return;
    }

    try {
      const [verifyRes, sessionRes] = await Promise.all([
        fetch(`/api/tickets/verify/${encodeURIComponent(token)}`, { cache: 'no-store' }),
        fetch('/api/admin/session', { cache: 'no-store' }).catch(() => null)
      ]);
      const data = await verifyRes.json();
      const sessionData = sessionRes && sessionRes.ok ? await sessionRes.json().catch(() => ({})) : {};
      const isAdmin = Boolean(sessionData?.authenticated);

      loading.style.display = 'none';
      result.style.display = 'block';

      if (!verifyRes.ok || !data.success) {
        document.getElementById('verifyBadge').innerHTML = '<span class="badge" style="background:rgba(226,105,71,0.16); border:1px solid #e26947; color:#ff9e85;">INVALID TICKET</span>';
        document.getElementById('verifyTitle').textContent = 'INVALID TICKET';
        document.getElementById('verifySub').textContent = data.error || 'This ticket is invalid, cancelled, or unapproved.';
        document.getElementById('verifyDetails').innerHTML = '';
        if (actionsEl) actionsEl.innerHTML = '';
        return;
      }

      const t = data.ticket;
      const isValid = data.status === 'VALID';
      const isUsed = data.status === 'USED';

      const badgeColor = isValid
        ? 'background:rgba(110,219,140,0.16); border:1px solid #6edb8c; color:#88f0a4;'
        : (isUsed
          ? 'background:rgba(228,173,87,0.16); border:1px solid #e4ad57; color:#e4ad57;'
          : 'background:rgba(226,71,71,0.16); border:1px solid #e24747; color:#ff8585;');

      const badgeText = isValid ? 'VALID TICKET' : (isUsed ? 'ALREADY CHECKED IN' : 'INVALID TICKET');

      document.getElementById('verifyBadge').innerHTML = `<span class="badge" style="${badgeColor}">${badgeText}</span>`;
      document.getElementById('verifyTitle').textContent = badgeText;
      document.getElementById('verifySub').textContent = isValid
        ? 'Authentic pass verified. Ready for venue entry.'
        : (isUsed ? `Checked in at ${t.usedAt || 'earlier'}.` : 'This ticket cannot be used for entry.');

      document.getElementById('verifyDetails').innerHTML = `
        <div class="info-row"><span style="color:#8e8477;">Participant</span><strong>${esc(t.holderName)}${t.secondAttendeeName ? ' &amp; ' + esc(t.secondAttendeeName) : ''}</strong></div>
        <div class="info-row"><span style="color:#8e8477;">Ticket Number</span><strong style="font-family:monospace; color:#e4ad57; font-size:15px;">${esc(t.ticketNumber || t.ticketId)}</strong></div>
        <div class="info-row"><span style="color:#8e8477;">Event</span><strong>${esc(t.event?.title || 'Offstage Creators Event')}</strong></div>
        <div class="info-row"><span style="color:#8e8477;">Pass</span><strong>${esc(t.ticketTypeName)} (${esc(t.admitsBadge)})</strong></div>
        <div class="info-row"><span style="color:#8e8477;">Payment</span><strong style="color:#88f0a4;">${esc(t.paymentStatusLabel || 'Verified')}</strong></div>
        <div class="info-row"><span style="color:#8e8477;">Entry Status</span><strong style="color:${isValid ? '#88f0a4' : '#e4ad57'};">${esc(t.entryStatusLabel || (isUsed ? 'Already Checked In' : 'Not Checked In'))}</strong></div>
        <div class="info-row"><span style="color:#8e8477;">Event Date</span><strong>${esc(t.event?.date || 'TBA')}</strong></div>
        <div class="info-row"><span style="color:#8e8477;">Venue</span><strong>${esc(t.event?.venue || 'TBA')}</strong></div>
      `;

      if (actionsEl) {
        let btns = '';
        if (t.pdfDownloadUrl) {
          btns += `<a href="${esc(t.pdfDownloadUrl)}" class="cta cta-secondary" style="min-height:44px; font-size:12px;">📄 DOWNLOAD PDF TICKET</a>`;
        }
        if (isAdmin && isValid) {
          btns += `<button type="button" id="btnVerifyCheckin" class="cta" style="min-height:44px; font-size:12px;">✓ MARK CHECKED IN</button>`;
        }
        actionsEl.innerHTML = btns;

        const chkBtn = document.getElementById('btnVerifyCheckin');
        if (chkBtn) {
          chkBtn.addEventListener('click', async () => {
            chkBtn.disabled = true;
            chkBtn.textContent = 'CHECKING IN…';
            try {
              const r = await fetch(`/api/admin/tickets/verify/${encodeURIComponent(token)}/checkin`, {
                method: 'POST',
                credentials: 'include'
              });
              const j = await r.json();
              if (!r.ok || !j.success) {
                alert(j.error || 'Check-in failed.');
                chkBtn.disabled = false;
                chkBtn.textContent = '✓ MARK CHECKED IN';
                return;
              }
              await verify();
            } catch (_) {
              chkBtn.disabled = false;
              chkBtn.textContent = '✓ MARK CHECKED IN';
            }
          });
        }
      }
    } catch (_) {
      loading.textContent = 'Network error verifying ticket.';
    }
  }
  verify();
})();
