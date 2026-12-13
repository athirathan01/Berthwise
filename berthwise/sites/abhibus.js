// BerthWise site adapter: AbhiBus. Reads the rendered bus cards and the seat-layout page.
// content.js holds everything that is not site-specific and talks to the page only through this object.
//
// AbhiBus specifics (from captures of 2026-12-13). The site has two layouts, switched by window width:
//  - Search URL (both): /bus_search/<From>/<id>/<To>/<id>/<DD-MM-YYYY>/O
//  - Mobile (narrow window): bus list is virtualised (~8 cards in the DOM) and scrolls inside .bus-search-page.
//    Tapping a card navigates (same document) to /seat-layout-web/; .back-btn returns.
//    Card times are .start-time / .end-time, price .offer-price.
//  - Desktop (wide window): every card is in the DOM and the window scrolls. "Select Seats"
//    (button#show-service-btn-<id>) opens a drawer on the same page; a.seat-layout-drawer__close closes it.
//    The drawer body is #service-operator-bus-info-content-<id>, which ties it to card #service-<id>.
//    Card times are .departure-time / .arrival-time, price .fare-info .fare.
//  - Seat map (both): each deck is a table, td.v1-seat-cell[data-seat="7L"] > button.seat(.sleeper);
//    available seats have .seat-button and a price. The seat's bottom bar colour (<rect fill>) marks
//    ladies (#F06292) and gents (#499AF5) seats.
globalThis.__bwSite = (() => {
  const CARD = '.card.service[id^="service-"]';            // excludes "instream-…" carousel copies
  const DECK = '[data-testid="SeatLayoutV1"]';
  const SEAT = 'td.v1-seat-cell[data-seat]';
  const DRAWER = '.seat-layout-drawer__shell';
  const LADIES = '#F06292', GENTS = '#499AF5';
  const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const CTX_KEY = 'bw_abhi_ctx';

  const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const txt = (root, sel) => clean(root && root.querySelector(sel)?.textContent);
  const num = (s) => { const m = /(\d+(?:\.\d+)?)\s*([kK])?/.exec(String(s || '').replace(/,/g, '')); return m ? parseFloat(m[1]) * (m[2] ? 1000 : 1) : null; };
  const time = (s) => (/(\d{1,2}:\d{2})/.exec(s || '') || [])[1] || '';
  const onSearch = () => /^\/bus_search\//.test(location.pathname);

  function parseSearch() {
    const m = /^\/bus_search\/([^/]+)\/\d+\/([^/]+)\/\d+\/(\d{2})-(\d{2})-(\d{4})/.exec(location.pathname);
    if (!m) return null;
    const city = (s) => clean(decodeURIComponent(s).replace(/[-_+]/g, ' '));
    const from = city(m[1]), to = city(m[2]);
    const date = `${m[3]}-${MON[+m[4] - 1] || m[4]}-${m[5]}`;                 // same "13-Dec-2026" form as redBus
    return { from, to, date, key: `abhibus:${from}>${to}@${date}`, url: location.origin + location.pathname };
  }

  // Rating block: <div class="service-rating"><div class="bg-success-500"><span>4.7</span></div><div><span>213</span></div></div>
  function rating(root) {
    const r = root && root.querySelector('.service-rating');
    const score = r && r.querySelector('.bg-success-500');
    return {
      rating: score ? num(score.textContent) : null,
      reviews: score ? num(score.nextElementSibling && score.nextElementSibling.textContent) || 0 : 0
    };
  }

  // Operator name: the title's own text, without the "AD" tag and icons inside it.
  function operatorName(card) {
    const t = card.querySelector('.operator-identity .title');
    if (!t) return '';
    return clean([...t.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE).map((n) => n.textContent).join(' ')) || clean(t.textContent);
  }

  return {
    id: 'abhibus',
    name: 'AbhiBus',
    openHint: 'Tap the bus to pick your seat.',

    isSearch: () => onSearch() || !!document.querySelector(CARD),
    // The seat-layout page has no route in its URL, so remember the last search for this tab.
    ctx() {
      const c = onSearch() && parseSearch();
      if (c) { try { sessionStorage.setItem(CTX_KEY, JSON.stringify(c)); } catch (_) { /* blocked */ } return c; }
      try { const s = JSON.parse(sessionStorage.getItem(CTX_KEY) || 'null'); if (s) return s; } catch (_) { /* none */ }
      return { from: '', to: '', date: '', key: '', url: '' };
    },
    searchUrl() { return this.ctx().url || location.origin + location.pathname; },

    cards: () => [...document.querySelectorAll(CARD)],
    parseCard(card) {
      const name = operatorName(card);
      const dep = time(txt(card, '.start-time, .departure-time'));
      if (!name || !dep) return null;
      const type = txt(card, '.bus-type-chip__text span');
      return {
        name, type, dep,
        arr: time(txt(card, '.end-time, .arrival-time')),
        listed: num(txt(card, '.offer-price, .fare-info .fare')),
        ...rating(card),
        key: `${name}|${type}|${dep}`
      };
    },
    cardFromClick: (target) => target.closest(CARD),
    // Desktop: the "Select Seats" button. Mobile: the card itself opens the seat layout, so click the
    // times row, away from chips and pop-up triggers.
    openButton: (card) => card.querySelector('button[id^="show-service-btn-"]') ||
      card.querySelector('.travel-distance') || card.querySelector('.service-time-price') || card,
    // Mobile scrolls inside .bus-search-page; desktop scrolls the window.
    scroller() {
      const s = document.querySelector('.bus-search-page');
      return s && s.scrollHeight > s.clientHeight + 10 && /auto|scroll/.test(getComputedStyle(s).overflowY) ? s : null;
    },

    seatsOpen: () => !!document.querySelector(SEAT),
    overlayOpen: () => !!document.querySelector(DRAWER) || !!document.querySelector('.seat-layout-page') || !!document.querySelector(SEAT), // even mid-load
    seatCount: () => document.querySelectorAll(SEAT).length,
    rawSeats() {
      const out = [];
      for (const deckEl of document.querySelectorAll(DECK)) {
        const head = txt(deckEl, '.header').toLowerCase();
        for (const td of deckEl.querySelectorAll(SEAT)) {
          const btn = td.querySelector('button.seat');
          if (!btn) continue;
          const no = td.dataset.seat || '';
          const price = num(txt(btn, '.seat-v1-price'));
          const fill = (btn.querySelector('rect[fill]')?.getAttribute('fill') || '').toUpperCase();
          out.push({
            el: btn,
            deck: /upper/.test(head) ? 'upper' : /lower/.test(head) ? 'lower' : /U$/i.test(no) ? 'upper' : 'lower',
            kind: btn.classList.contains('sleeper') ? 'sleeper' : 'seater',
            price: price == null ? NaN : price,
            avail: btn.classList.contains('seat-button') && price != null,
            ladies: fill === LADIES,
            gents: fill === GENTS,
            no
          });
        }
      }
      return out;
    },
    // Which bus the open seat layout belongs to, for seat maps the user opens themselves.
    busFromSeatPage() {
      // Desktop drawer: its body id carries the service id of the card it was opened from.
      const body = document.querySelector('[id^="service-operator-bus-info-content-"]');
      const sid = body && body.id.replace('service-operator-bus-info-content-', '');
      const card = sid && document.getElementById(`service-${sid}`);
      const fromCard = card && this.parseCard(card);
      if (fromCard) return fromCard;
      // Mobile seat-layout page: header subtitle "Sun 13 Dec 2026, 21:40 | Operator" + bottom sheet.
      const w = document.querySelector('.more-bus-info-wrapper');
      const name = txt(w, '.title'), type = txt(w, '.sub-title');
      const dep = time(txt(document, '.nav-subtitle-text'));
      if (!name || !dep) return null;
      return { name, type, dep, arr: '', listed: null, ...rating(w), key: `${name}|${type}|${dep}` };
    },
    async closeSeats({ waitFor, sleep }) {
      const close = document.querySelector('.seat-layout-drawer__close');          // desktop drawer
      if (close) {
        close.click();
        await waitFor(() => !document.querySelector(SEAT) && !document.querySelector(DRAWER), 5000);
        await sleep(600);
        return;
      }
      const back = document.querySelector('.seat-layout-page .back-btn');           // mobile page
      if (back) back.click();
      if (!(await waitFor(() => !document.querySelector(SEAT), 3000))) history.back();
      await waitFor(() => !document.querySelector(SEAT) && document.querySelector(CARD), 10000);
      await sleep(800);
    }
  };
})();
