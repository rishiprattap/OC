// Offstage Creators — Core UI Scripts & Dynamic Event Hydration
(function () {
  'use strict';

  // 1. Mobile Drawer Navigation
  const toggleBtn = document.getElementById('mobileToggle');
  const mobileDrawer = document.getElementById('mobileDrawer');

  if (toggleBtn && mobileDrawer) {
    toggleBtn.addEventListener('click', () => {
      mobileDrawer.classList.toggle('open');
      const isOpen = mobileDrawer.classList.contains('open');
      toggleBtn.innerHTML = isOpen ? '✕' : '☰';
      toggleBtn.setAttribute('aria-expanded', isOpen);
    });

    mobileDrawer.querySelectorAll('a').forEach(link => {
      link.addEventListener('click', () => {
        mobileDrawer.classList.remove('open');
        toggleBtn.innerHTML = '☰';
      });
    });
  }

  // 2. Header elevation on scroll
  const navHeader = document.querySelector('.nav-header');
  if (navHeader) {
    window.addEventListener('scroll', () => {
      if (window.scrollY > 20) {
        navHeader.style.background = 'rgba(10, 9, 8, 0.96)';
        navHeader.style.boxShadow = '0 10px 30px rgba(0, 0, 0, 0.4)';
      } else {
        navHeader.style.background = 'rgba(10, 9, 8, 0.88)';
        navHeader.style.boxShadow = 'none';
      }
    });
  }

  // 3. Dynamic Active Event Loader & Zero-Flash Hydration
  function applyEventToUI(evt) {
    if (!evt) return;

    const heroSection = document.getElementById('openmic');

    // Update Document Title
    if (evt.title || evt.name) {
      document.title = `${evt.title || evt.name} | Offstage Creators`;
    }

    // 1. Poster & Badge
    const posterImg = document.getElementById('heroPosterImg');
    const posterSkeleton = document.getElementById('heroPosterSkeleton');
    if (posterImg && evt.posterUrl) {
      posterImg.onload = function () {
        posterImg.style.opacity = '1';
        if (posterSkeleton) posterSkeleton.style.display = 'none';
      };
      posterImg.src = evt.posterUrl;
      posterImg.alt = evt.title || evt.name || 'Offstage Creators Event Poster';
      if (posterImg.complete) {
        posterImg.style.opacity = '1';
        if (posterSkeleton) posterSkeleton.style.display = 'none';
      }
    } else if (posterSkeleton) {
      posterSkeleton.style.display = 'none';
    }

    const posterBadge = document.getElementById('heroPosterBadge');
    if (posterBadge) {
      if (evt.status === 'event_completed' || evt.isCompleted) {
        posterBadge.textContent = '✓ EVENT COMPLETED';
        posterBadge.style.background = '#1b4d2e';
        posterBadge.style.color = '#7ef5a7';
        posterBadge.style.borderColor = '#2e8b57';
      } else if (evt.registrationOpen) {
        posterBadge.textContent = '● REGISTRATION OPEN';
        posterBadge.style.background = '#2a2012';
        posterBadge.style.color = '#e4ad57';
        posterBadge.style.borderColor = '#e4ad57';
      } else if (evt.status === 'registration_closed') {
        posterBadge.textContent = '✕ REGISTRATIONS CLOSED';
        posterBadge.style.background = '#2c140d';
        posterBadge.style.color = '#e26947';
        posterBadge.style.borderColor = '#e26947';
      } else {
        posterBadge.textContent = 'OFFSTAGE CREATORS';
        posterBadge.style.background = '#1a1612';
        posterBadge.style.color = '#8e8477';
        posterBadge.style.borderColor = '#2a231c';
      }
      posterBadge.style.opacity = '1';
    }

    // 2. Titles & Subtitle
    const heroTitle = document.getElementById('heroTitle');
    if (heroTitle && (evt.title || evt.name)) {
      const displayTitle = evt.title || evt.name;
      const words = displayTitle.split(' ');
      if (words.length > 1) {
        heroTitle.innerHTML = `${words[0]}<br><span>${words.slice(1).join(' ')}</span>`;
      } else {
        heroTitle.textContent = displayTitle;
      }
    }

    const heroQuote = document.getElementById('heroQuote');
    if (heroQuote) {
      const quoteText = evt.subtitle || evt.shortDescription || evt.description;
      if (quoteText) {
        heroQuote.textContent = `“${quoteText}”`;
        heroQuote.style.display = 'block';
      } else {
        heroQuote.style.display = 'none';
      }
    }

    const hasTicketingPrice = Boolean(evt.ticketing && evt.ticketing.enabled && evt.ticketing.startingPrice !== null && evt.ticketing.startingPrice !== undefined);
    const effectiveFee = hasTicketingPrice ? Number(evt.ticketing.startingPrice) : (evt.isPaid ? Number(evt.fee || 0) : 0);
    const effectiveOriginalFee = hasTicketingPrice
      ? (evt.ticketing.originalStartingPrice ? Number(evt.ticketing.originalStartingPrice) : null)
      : (evt.originalFee ? Number(evt.originalFee) : null);
    const hasDiscountDisplay = Boolean(effectiveOriginalFee && effectiveFee > 0 && effectiveOriginalFee > effectiveFee);

    const heroBadgeNotice = document.getElementById('heroBadgeNotice');
    if (heroBadgeNotice) {
      heroBadgeNotice.textContent = '';
      if (evt.status === 'event_completed' || evt.isCompleted) {
        heroBadgeNotice.textContent = '✦ Event Concluded • Download official certificates & browse moments below';
        heroBadgeNotice.style.display = 'inline-block';
      } else if (evt.registrationOpen || (evt.ticketing && evt.ticketing.enabled && evt.ticketing.isAvailable)) {
        if (hasDiscountDisplay) {
          heroBadgeNotice.appendChild(document.createTextNode('✦ Registrations Open • '));
          const strikeEl = document.createElement('del');
          strikeEl.className = 'price-original-strike';
          strikeEl.textContent = `₹${effectiveOriginalFee}`;
          heroBadgeNotice.appendChild(strikeEl);
          const discEl = document.createElement('strong');
          discEl.className = 'price-discounted';
          discEl.textContent = `₹${effectiveFee}`;
          heroBadgeNotice.appendChild(discEl);
          heroBadgeNotice.appendChild(document.createTextNode(' Entry • Limited Slots'));
        } else {
          heroBadgeNotice.textContent = `✦ Registrations Open • ${effectiveFee > 0 ? '₹' + effectiveFee : 'Free'} Entry • Limited Slots`;
        }
        heroBadgeNotice.style.display = 'inline-block';
      } else {
        heroBadgeNotice.style.display = 'none';
      }
    }

    // 3. Meta strip
    const metaDateVal = document.getElementById('metaDateVal');
    if (metaDateVal) {
      metaDateVal.textContent = (evt.date || evt.eventDate || 'TBA') + (evt.isCompleted ? ' (Completed)' : '');
    }

    const metaTimeVal = document.getElementById('metaTimeVal');
    if (metaTimeVal) {
      metaTimeVal.textContent = evt.time || evt.startTime || 'Evening';
    }

    const metaVenueVal = document.getElementById('metaVenueVal');
    if (metaVenueVal) {
      const venueText = evt.venue
        ? (evt.city && !evt.venue.includes(evt.city) ? `${evt.venue}, ${evt.city}` : evt.venue)
        : (evt.venueName || 'Online (Google Meet)');
      metaVenueVal.textContent = venueText;
    }

    const metaFeeVal = document.getElementById('metaFeeVal');
    if (metaFeeVal) {
      metaFeeVal.textContent = '';
      if (hasDiscountDisplay) {
        const strikeEl = document.createElement('del');
        strikeEl.className = 'price-original-strike';
        strikeEl.textContent = `₹${effectiveOriginalFee}`;
        const discEl = document.createElement('span');
        discEl.className = 'price-discounted';
        discEl.textContent = `₹${effectiveFee}`;
        metaFeeVal.appendChild(strikeEl);
        metaFeeVal.appendChild(discEl);
      } else {
        metaFeeVal.textContent = effectiveFee > 0 ? `₹${effectiveFee}` : 'FREE';
      }
    }

    // Registration Provider Notice
    const regNoticeEl = document.getElementById('heroRegProviderNotice');
    const regNoticeTextEl = document.getElementById('heroRegProviderNoticeText');
    if (regNoticeEl && regNoticeTextEl) {
      if (evt.registrationMethodNotice && !evt.isCompleted) {
        regNoticeTextEl.textContent = evt.registrationMethodNotice;
        regNoticeEl.style.display = 'block';
      } else {
        regNoticeEl.style.display = 'none';
      }
    }

    // 4. Hero & Details Action CTAs (Strictly mutually exclusive single CTA)
    function resolveFallbackPrimaryCta(eventObj) {
      if (!eventObj) return { mode: 'NONE', showButton: false };
      if (eventObj.primaryCta && typeof eventObj.primaryCta === 'object') {
        return eventObj.primaryCta;
      }
      const slugEnc = encodeURIComponent(eventObj.slug || '');
      const isExternal = eventObj.registrationProvider === 'external';
      const regOpen = Boolean(eventObj.registrationOpen);
      const ticketingEnabled = !isExternal && Boolean(eventObj.ticketing && eventObj.ticketing.enabled);

      if (isExternal) {
        if (regOpen && eventObj.externalRegistrationUrl) {
          return {
            mode: 'EXTERNAL_REG',
            showButton: true,
            label: eventObj.registrationButtonText || 'REGISTER NOW ↗',
            href: eventObj.externalRegistrationUrl,
            target: eventObj.externalOpenNewTab !== false ? '_blank' : null,
            rel: eventObj.externalOpenNewTab !== false ? 'noopener noreferrer' : null,
            disabled: false,
            variant: 'external'
          };
        }
        if (eventObj.isCompleted) {
          return { mode: 'COMPLETED', showButton: true, label: 'DOWNLOAD CERTIFICATE', href: `/certificate?event=${slugEnc}`, variant: 'completed' };
        }
        return { mode: 'NONE', showButton: false };
      }

      if (ticketingEnabled) {
        const salesStatus = eventObj.ticketing.salesStatus || 'DISABLED';
        if (salesStatus === 'SOLD_OUT') {
          return { mode: 'TICKETING_CLOSED', showButton: true, label: 'PASSES SOLD OUT', href: `/event/${slugEnc}/book`, disabled: true, variant: 'ticketing-closed' };
        }
        if (salesStatus === 'MANUALLY_CLOSED' || salesStatus === 'SALES_ENDED' || salesStatus === 'NOT_STARTED') {
          return { mode: 'TICKETING_CLOSED', showButton: true, label: 'TICKET SALES CLOSED', href: `/event/${slugEnc}/book`, disabled: true, variant: 'ticketing-closed' };
        }
        return { mode: 'TICKETING_OPEN', showButton: true, label: 'BOOK YOUR PASS', href: `/event/${slugEnc}/book`, disabled: false, variant: 'ticketing-open' };
      }

      if (eventObj.registrationProvider === 'internal' && regOpen) {
        return { mode: 'INTERNAL_REG', showButton: true, label: eventObj.registrationButtonText || 'REGISTER NOW', href: `/register?event=${slugEnc}`, disabled: false, variant: 'internal' };
      }

      if (eventObj.isCompleted) {
        return { mode: 'COMPLETED', showButton: true, label: 'DOWNLOAD CERTIFICATE', href: `/certificate?event=${slugEnc}`, variant: 'completed' };
      }

      return { mode: 'NONE', showButton: false };
    }

    function buildPrimaryCtaElement(ctaCfg, id, extraStyle) {
      const el = document.createElement(ctaCfg.disabled ? 'span' : 'a');
      el.className = 'cta';
      el.id = id;
      if (!ctaCfg.disabled && ctaCfg.href) {
        el.href = ctaCfg.href;
        if (ctaCfg.target) el.setAttribute('target', ctaCfg.target);
        if (ctaCfg.rel) el.setAttribute('rel', ctaCfg.rel);
      }
      if (ctaCfg.mode === 'TICKETING_OPEN') {
        el.style.cssText = `background: #e4ad57; color: #0d0c0a; box-shadow: 0 8px 26px rgba(228, 173, 87, 0.35);${extraStyle || ''}`;
      } else if (ctaCfg.mode === 'TICKETING_CLOSED') {
        el.style.cssText = `background: rgba(255, 255, 255, 0.08); color: #d8cebe; border: 1px solid rgba(255, 255, 255, 0.16); cursor: default;${extraStyle || ''}`;
      } else if (extraStyle) {
        el.style.cssText = extraStyle;
      }

      const span = document.createElement('span');
      span.id = `${id}Text`;
      span.textContent = ctaCfg.label || '';
      el.appendChild(span);

      if (!ctaCfg.disabled) {
        const arrow = document.createElement('b');
        arrow.textContent = ctaCfg.mode === 'EXTERNAL_REG' ? '↗' : '→';
        el.appendChild(arrow);
      }
      return el;
    }

    const primaryCta = resolveFallbackPrimaryCta(evt);
    const heroActions = document.getElementById('heroActions');
    const ctaSecondary = document.getElementById('heroCtaSecondary');
    const ctaSecondaryText = document.getElementById('heroCtaSecondaryText');

    if (heroActions) {
      const prevHeroPrimary = document.getElementById('heroPrimaryCta');
      if (prevHeroPrimary) prevHeroPrimary.remove();

      if (primaryCta.showButton && primaryCta.label) {
        const heroPrimaryEl = buildPrimaryCtaElement(primaryCta, 'heroPrimaryCta', '');
        if (ctaSecondary && ctaSecondary.parentNode === heroActions) {
          heroActions.insertBefore(heroPrimaryEl, ctaSecondary);
        } else {
          heroActions.prepend(heroPrimaryEl);
        }
      }
    }

    if (ctaSecondary && ctaSecondaryText) {
      ctaSecondary.href = `/gallery?event=${encodeURIComponent(evt.slug)}`;
      ctaSecondaryText.textContent = 'VIEW EVENT GALLERY';
    }

    const detailsActions = document.getElementById('detailsActions');
    if (detailsActions) {
      const prevDetailsPrimary = document.getElementById('detailsPrimaryCta');
      if (prevDetailsPrimary) prevDetailsPrimary.remove();
      if (primaryCta.showButton && primaryCta.label && !primaryCta.disabled) {
        const detailsPrimaryEl = buildPrimaryCtaElement(primaryCta, 'detailsPrimaryCta', ' padding: 13px 28px; font-weight: 700;');
        detailsActions.prepend(detailsPrimaryEl);
      }
    }

    // 5. Update nav bar CTA button cleanly (remove if neither registration nor open ticketing is active)
    const navRegBtn = document.getElementById('navRegBtn') || document.querySelector('.nav-reg-btn');
    if (navRegBtn) {
      navRegBtn.removeAttribute('target');
      navRegBtn.removeAttribute('rel');
      if (primaryCta.mode === 'EXTERNAL_REG' || primaryCta.mode === 'INTERNAL_REG' || primaryCta.mode === 'TICKETING_OPEN' || primaryCta.mode === 'COMPLETED') {
        navRegBtn.href = primaryCta.href;
        if (primaryCta.target) navRegBtn.setAttribute('target', primaryCta.target);
        if (primaryCta.rel) navRegBtn.setAttribute('rel', primaryCta.rel);
        if (primaryCta.mode === 'COMPLETED') {
          navRegBtn.textContent = 'GET CERTIFICATE';
        } else if (primaryCta.mode === 'EXTERNAL_REG') {
          navRegBtn.textContent = 'REGISTER NOW ↗';
        } else if (primaryCta.mode === 'TICKETING_OPEN') {
          navRegBtn.textContent = 'BOOK YOUR PASS';
        } else {
          navRegBtn.textContent = 'REGISTER NOW';
        }
      } else {
        navRegBtn.remove();
      }
    }

    // Reveal hero section smoothly
    if (heroSection) {
      heroSection.classList.remove('is-loading');
      heroSection.classList.add('is-loaded');
    }

    // 6. Home Gallery Preview scoped to this event
    initHomeGallery(evt.slug);
  }

  async function loadActiveEvent() {
    // If SSR or server pre-injected event data, hydrate immediately with zero delay
    if (window.__INITIAL_EVENT__ && typeof window.__INITIAL_EVENT__ === 'object') {
      applyEventToUI(window.__INITIAL_EVENT__);
      return;
    }

    try {
      const pathParts = window.location.pathname.split('/').filter(Boolean);
      const isEventPath = pathParts[0] === 'event' && pathParts[1] && pathParts[1] !== 'active';
      const searchParam = new URLSearchParams(window.location.search).get('event');
      const targetSlug = isEventPath ? pathParts[1] : (searchParam || null);

      const endpoint = targetSlug
        ? `/api/events/${encodeURIComponent(targetSlug)}`
        : '/api/events/active';

      const res = await fetch(endpoint, {
        cache: 'no-store',
        headers: { 'Cache-Control': 'no-cache, no-store, must-revalidate', 'Pragma': 'no-cache' }
      });
      if (!res.ok) throw new Error('API response not ok');
      const data = await res.json();
      if (!data.success || !data.event) throw new Error('No event returned');

      applyEventToUI(data.event);
    } catch (err) {
      console.warn('[Main] Notice during event hydration:', err);
      const heroSection = document.getElementById('openmic');
      if (heroSection) {
        heroSection.classList.remove('is-loading');
        heroSection.classList.add('is-loaded');
      }
    }
  }

  loadActiveEvent();

  // 4. Dynamic Home Gallery Preview
  async function initHomeGallery(eventId = 'online-open-mic-2026') {
    const container = document.getElementById('homeGalleryContainer');
    if (!container) return;

    try {
      const url = eventId ? `/api/gallery?eventId=${encodeURIComponent(eventId)}` : '/api/gallery';
      const res = await fetch(url);
      const data = await res.json();

      if (res.ok && data.success && Array.isArray(data.images) && data.images.length > 0) {
        const previewImages = data.images.slice(0, 4);
        const grid = document.createElement('div');
        grid.style.display = 'grid';
        grid.style.gridTemplateColumns = 'repeat(auto-fit, minmax(min(100%, 220px), 1fr))';
        grid.style.gap = '16px';
        grid.style.width = '100%';
        grid.style.maxWidth = '100%';
        grid.style.boxSizing = 'border-box';

        previewImages.forEach(img => {
          const a = document.createElement('a');
          a.href = `/gallery?event=${encodeURIComponent(eventId)}`;
          a.style.display = 'block';
          a.style.position = 'relative';
          a.style.borderRadius = '10px';
          a.style.overflow = 'hidden';
          a.style.aspectRatio = '4/3';
          a.style.border = '1px solid var(--line)';
          a.style.background = '#141210';
          a.style.transition = 'transform 0.3s ease, border-color 0.3s ease';

          a.onmouseenter = () => { a.style.transform = 'translateY(-4px)'; a.style.borderColor = '#e4ad57'; };
          a.onmouseleave = () => { a.style.transform = 'none'; a.style.borderColor = 'var(--line)'; };

          a.innerHTML = `
            <img src="${img.imageUrl}" alt="${img.caption || 'Event Moment'}" style="width:100%; height:100%; object-fit:cover; display:block;" loading="lazy">
            <div style="position:absolute; inset:0; background:linear-gradient(to top, rgba(10,8,7,0.85) 0%, transparent 60%); display:flex; align-items:flex-end; padding:12px;">
              <span style="color:#f7eee1; font-size:12.5px; font-weight:600; text-shadow:0 1px 3px rgba(0,0,0,0.8);">${img.caption || 'Event Moment'}</span>
            </div>
          `;
          grid.appendChild(a);
        });

        container.innerHTML = '';
        container.appendChild(grid);
      }
    } catch (_) {}
  }

  // 5. Analytics
  if (typeof window.trackEvent === 'function') {
    window.trackEvent('online_open_mic_viewed');

    document.querySelectorAll('a[href*="/register"]').forEach(btn => {
      btn.addEventListener('click', () => {
        window.trackEvent('registration_cta_clicked');
      });
    });
  }

})();
