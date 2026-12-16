(function () {
  'use strict';
  const parts = window.location.pathname.split('/').filter(Boolean);
  const queryToken = new URLSearchParams(window.location.search).get('token');
  const token = queryToken || (parts[0] === 'ticket' && parts[1] === 'verify' ? parts[2] : '') || '';

  async function verify() {
    const loading = document.getElementById('verifyLoading');
    const result = document.getElementById('verifyResult');
    if (!token) {
      loading.style.display = 'none';
      result.style.display = 'block';
      document.getElementById('verifyBadge').innerHTML = '<span class="badge" style="background:rgba(226,105,71,0.16); border:1px solid #e26947; color:#ff9e85;">INVALID</span>';
      document.getElementById('verifyTitle').textContent = 'No Ticket Token';
      document.getElementById('verifySub').textContent = 'Please scan a valid Offstage Creators ticket QR code.';
      return;
    }

    try {
      const res = await fetch(`/api/tickets/verify/${encodeURIComponent(token)}`, { cache: 'no-store' });
      const data = await res.json();
      loading.style.display = 'none';
      result.style.display = 'block';

      if (!res.ok || !data.success) {
        document.getElementById('verifyBadge').innerHTML = '<span class="badge" style="background:rgba(226,105,71,0.16); border:1px solid #e26947; color:#ff9e85;">INVALID TICKET</span>';
        document.getElementById('verifyTitle').textContent = 'Invalid or Unknown Ticket';
        document.getElementById('verifySub').textContent = data.error || 'This ticket QR code could not be verified.';
        return;
      }

      const t = data.ticket;
      const badgeColor = data.status === 'VALID'
        ? 'background:rgba(110,219,140,0.16); border:1px solid #6edb8c; color:#88f0a4;'
        : (data.status === 'USED'
          ? 'background:rgba(228,173,87,0.16); border:1px solid #e4ad57; color:#e4ad57;'
          : 'background:rgba(226,71,71,0.16); border:1px solid #e24747; color:#ff8585;');

      document.getElementById('verifyBadge').innerHTML = `<span class="badge" style="${badgeColor}">${data.status}</span>`;
      document.getElementById('verifyTitle').textContent = t.event?.title || 'Offstage Creators Event';
      document.getElementById('verifySub').textContent = data.status === 'VALID'
        ? 'Authentic pass verified. Ready for entry.'
        : (data.status === 'USED' ? `Checked in at ${t.usedAt || 'earlier'}.` : 'This ticket has been cancelled.');

      document.getElementById('verifyDetails').innerHTML = `
        <div class="info-row"><span style="color:#8e8477;">Ticket ID</span><strong style="font-family:monospace; color:#e4ad57;">${t.ticketId}</strong></div>
        <div class="info-row"><span style="color:#8e8477;">Holder</span><strong>${t.holderName}${t.secondAttendeeName ? ' & ' + t.secondAttendeeName : ''}</strong></div>
        <div class="info-row"><span style="color:#8e8477;">Pass</span><strong>${t.ticketTypeName} × ${t.quantity}</strong></div>
        <div class="info-row"><span style="color:#8e8477;">Admission</span><strong style="color:#88f0a4;">${t.admitsBadge}</strong></div>
        <div class="info-row"><span style="color:#8e8477;">Event Date</span><strong>${t.event?.date || 'TBA'}</strong></div>
        <div class="info-row"><span style="color:#8e8477;">Venue</span><strong>${t.event?.venue || 'TBA'}</strong></div>
      `;
    } catch (_) {
      loading.textContent = 'Network error verifying ticket.';
    }
  }
  verify();
})();
