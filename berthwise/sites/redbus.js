// BerthWise site adapter: redBus. Reads redBus's accessibility labels (bus cards + seat maps).
// content.js holds everything that is not site-specific and talks to the page only through this object.
globalThis.__bwSite = (() => {
  // aria-based selectors: more stable than redBus's hashed class names
  const SEL = {
    tuple: 'li[aria-label*=" Departs "]',
    viewBtn: 'button[aria-label^="View seats"], button[class*="viewSeatsBtn"]',
    seat: '[aria-label^="Seat number"]',
    close: 'button[aria-label="Close"]'
  };

  function parseLabel(a) {
    if (!a || !a.includes(' Departs ')) return null;
    const head = /^(?:Previously booked by you\.\s*)?(.+?), (.+?)\. Departs/.exec(a);
    if (!head) return null;
    const num = (re) => { const m = re.exec(a); return m ? parseFloat(m[1]) : null; };
    const name = head[1].trim(), type = head[2].trim();
    const dep = (/Departs (\d{1,2}:\d{2})/.exec(a) || [])[1] || '';
    const arr = (/arrives (\d{1,2}:\d{2})/.exec(a) || [])[1] || '';
    return {
      name, type, dep, arr,
      listed: num(/Price (\d+(?:\.\d+)?) INR/),
      rating: num(/Rated ([\d.]+) out of 5/),
      reviews: num(/Total reviewers (\d+)/) || 0,
      key: `${name}|${type}|${dep}`
    };
  }

  return {
    id: 'redbus',
    name: 'redBus',
    openHint: 'Tap "View seats" to book.',

    // redBus serves route results on several URL shapes (/search?…, /bus-tickets/a-to-b?…), so
    // treat any page with a route in the query, or with bus cards on it, as a search page.
    isSearch() {
      const p = new URLSearchParams(location.search);
      return !!(p.get('fromCityName') && p.get('toCityName')) || !!document.querySelector(SEL.tuple);
    },
    ctx() {
      const p = new URLSearchParams(location.search);
      const from = p.get('fromCityName') || '', to = p.get('toCityName') || '', date = p.get('onward') || p.get('doj') || '';
      return { from, to, date, key: `${from}>${to}@${date}` };
    },
    searchUrl() { const u = new URL(location.href); u.searchParams.delete('step'); u.hash = ''; return u.toString(); },

    cards: () => [...document.querySelectorAll(SEL.tuple)],
    parseCard: (li) => parseLabel(li.getAttribute('aria-label')),
    cardFromClick(target) { const btn = target.closest(SEL.viewBtn); return btn && btn.closest(SEL.tuple); },
    openButton: (li) => li.querySelector(SEL.viewBtn),
    scroller: () => null, // the window scrolls

    seatsOpen: () => !!document.querySelector(SEL.seat),
    overlayOpen: () => !!document.querySelector(SEL.seat) || !!document.querySelector(SEL.close), // seat map, even mid-load
    seatCount: () => document.querySelectorAll(SEL.seat).length,
    // Every seat on the map: { el, deck, kind, price, avail, ladies, gents, no }
    rawSeats() {
      return [...document.querySelectorAll(SEL.seat)].map((el) => {
        const a = el.getAttribute('aria-label') || '';
        const typ = ((/seat type ([a-z ]+?),/i.exec(a) || [])[1] || '').toLowerCase();
        return {
          el,
          deck: /upper deck/i.test(a) ? 'upper' : 'lower',
          kind: /sleeper/.test(typ) && !/semi/.test(typ) ? 'sleeper' : 'seater',
          price: parseFloat((/price ([\d.]+)/i.exec(a) || [])[1]),
          avail: /availability available/i.test(a),
          ladies: /female|ladies|women/i.test(a),
          gents: false,
          no: (/Seat number ([^,]+)/.exec(a) || [])[1] || ''
        };
      });
    },
    async closeSeats({ waitFor, sleep }) {
      const c = document.querySelector(SEL.close);
      if (c) c.click();
      await waitFor(() => !document.querySelector(SEL.seat), 5000);
      await sleep(600);
    }
  };
})();
