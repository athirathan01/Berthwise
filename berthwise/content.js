// BerthWise content script — runs on redBus and AbhiBus search pages.
// Everything site-specific (URLs, bus cards, seat maps) lives in sites/<site>.js, loaded first as
// globalThis.__bwSite. This file reads only what those adapters return. No site APIs are called.
(() => {
  if (window.__bwLoaded) return;
  window.__bwLoaded = true;
  const SITE = globalThis.__bwSite;
  if (!SITE) return;

  const DEFAULT_PREF = {
    seatType: 'sleeper',   // 'sleeper' | 'seater'
    deck: 'any',           // sleeper only: 'any' | 'lower' | 'upper'
    side: 'single',        // 'single' | 'double' | 'any'
    depFrom: '18:00',      // leaves at or after
    arrBy: '',             // arrives at or before (blank = no limit)
    minRating: 4.3,
    maxPrice: 1500,
    pax: 1,
    lady: false,
    avoidLastRow: false    // skip the back-row berths (bumpy, over the wheels)
  };
  const MIN_REVIEWS = 30;           // ignore ratings based on very few reviews
  const FRESH_MS = 45 * 60 * 1000;  // seat data older than this is ignored

  const state = { pref: { ...DEFAULT_PREF }, obs: {}, current: null, scanning: false, stop: false, lastRun: 0 };

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const isSearch = () => SITE.isSearch();
  const toMin = (t) => { const m = /^(\d{1,2}):(\d{2})/.exec(t || ''); return m ? +m[1] * 60 + +m[2] : null; };
  const t12 = (t) => { const m = toMin(t); if (m == null) return t || ''; const h = Math.floor(m / 60), mm = String(m % 60).padStart(2, '0'); return `${((h + 11) % 12) + 1}:${mm} ${h < 12 ? 'AM' : 'PM'}`; };
  const rupee = (n) => `₹${Number(n).toLocaleString('en-IN')}`;

  async function waitFor(fn, timeout = 10000, step = 250) {
    const end = Date.now() + timeout;
    while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(step); }
    return null;
  }

  // ---------- Search context ----------
  const ctx = () => SITE.ctx();
  const cleanUrl = () => SITE.searchUrl();

  // ---------- Bus cards ----------
  const tuples = () => SITE.cards();
  // Every bus card seen this page session, so a seat page that shows less (e.g. no rating) can be filled in.
  const known = new Map();
  const busOf = (li) => { const b = SITE.parseCard(li); if (b) { const { ...plain } = b; known.set(b.key, plain); b.li = li; } return b; };
  const allBuses = () => tuples().map(busOf).filter(Boolean);
  const findCard = (key) => tuples().find((l) => busOf(l)?.key === key);

  // ---------- Scrolling (the window on redBus, an inner container on AbhiBus) ----------
  function scrollStep(dy) {
    const s = SITE.scroller();
    if (s) { s.scrollTop += dy; s.dispatchEvent(new Event('scroll')); }
    else { window.scrollBy(0, dy); window.dispatchEvent(new Event('scroll')); }
  }
  function scrollToTop() { const s = SITE.scroller(); if (s) s.scrollTop = 0; else window.scrollTo(0, 0); }
  function atBottom() {
    const s = SITE.scroller();
    return s ? s.scrollTop + s.clientHeight >= s.scrollHeight - 4 : innerHeight + scrollY >= document.documentElement.scrollHeight - 4;
  }
  // Find a card that may not be rendered yet (lazy-loaded or virtualised list): scroll from the top until it shows up.
  async function seek(find, max = 120) {
    let el = find();
    if (el) return el;
    scrollToTop();
    await sleep(400);
    for (let i = 0, bottom = 0; i < max && bottom < 3; i++) {
      if ((el = find())) return el;
      bottom = atBottom() ? bottom + 1 : 0;   // give lazy loading a few tries at the end
      scrollStep(1000);
      await sleep(400);
    }
    return find() || null;
  }

  // ---------- Bus-level filters (time, rating, bus type) ----------
  function busMatches(b, p = state.pref) {
    if (p.seatType === 'sleeper' && !/sleeper/i.test(b.type.replace(/semi[\s-]?sleeper/ig, ''))) return false;
    if (p.seatType === 'seater' && !/seater|semi[\s-]?sleeper/i.test(b.type)) return false;
    if (b.rating == null || b.rating < p.minRating || b.reviews < MIN_REVIEWS) return false;
    const d = toMin(b.dep), from = toMin(p.depFrom);
    if (d != null && from != null && d < from) return false;
    const a = toMin(b.arr), by = toMin(p.arrBy);
    if (a != null && by != null && d != null) {
      const arrAbs = a < d ? a + 1440 : a;     // overnight arrival = next day
      const byAbs = by < d ? by + 1440 : by;
      if (arrAbs > byAbs) return false;
    }
    if (b.listed != null && b.listed > p.maxPrice) return false; // listed = cheapest seat of any kind
    return true;
  }

  // ---------- Seat map reading ----------
  // Returns every AVAILABLE seat: { deck: 'lower'|'upper', kind: 'sleeper'|'seater', single: bool, price, ladies: bool, gents: bool, no }
  function readSeats() {
    const raw = SITE.rawSeats().map(({ el, ...s }) => {
      const r = el.getBoundingClientRect();
      return { ...s, x: r.left + r.width / 2, w: r.width, top: r.top, bottom: r.bottom, h: r.height };
    }).filter((s) => s.w > 0);
    if (!raw.length) return null;

    // In a 2+1 layout the single-side column is the one with no close neighbour on its deck.
    for (const deck of ['lower', 'upper']) {
      const ds = raw.filter((s) => s.deck === deck);
      if (!ds.length) continue;
      const tol = Math.max(4, Math.min(...ds.map((s) => s.w)) * 0.3);
      const cols = [];
      [...new Set(ds.map((s) => Math.round(s.x)))].sort((p, q) => p - q).forEach((x) => { if (!cols.length || x - cols[cols.length - 1] > tol) cols.push(x); });
      let singleCols;
      if (cols.length <= 2) singleCols = cols; // 1 or 1+1 layout: every berth is single-side
      else {
        const gaps = cols.map((c, i) => Math.min(i > 0 ? c - cols[i - 1] : Infinity, i < cols.length - 1 ? cols[i + 1] - c : Infinity));
        const mg = Math.min(...gaps);
        singleCols = cols.filter((c, i) => gaps[i] > mg * 1.6);
      }
      ds.forEach((s) => { s.single = singleCols.some((c) => Math.abs(c - s.x) <= tol); });
      // Row position: the layout is drawn front (steering) at the top, back at the bottom.
      const ytol = Math.max(4, Math.min(...ds.map((d) => d.h)) * 0.4);
      const maxBottom = Math.max(...ds.map((d) => d.bottom));
      const minTop = Math.min(...ds.map((d) => d.top));
      ds.forEach((d) => { d.lastRow = d.bottom >= maxBottom - ytol; d.frontRow = d.top <= minTop + ytol; });
    }
    return raw.filter((s) => s.avail && Number.isFinite(s.price))
      .map(({ deck, kind, single, price, ladies, gents, no, lastRow, frontRow }) => ({ deck, kind, single, price, ladies, gents: !!gents, no, lastRow, frontRow }));
  }

  // Price for the seat the user actually wants (never the card's default "Onwards" price).
  function evaluate(seats, p = state.pref) {
    if (!seats) return null;
    const m = seats.filter((s) =>
      s.kind === p.seatType &&
      (p.seatType !== 'sleeper' || p.deck === 'any' || s.deck === p.deck) &&
      (p.side === 'any' || (p.side === 'single') === s.single) &&
      (p.lady ? !s.gents : !s.ladies) &&            // ladies-only seats only for a lady; gents-only never for her
      (!p.avoidLastRow || !s.lastRow) &&
      s.price <= p.maxPrice
    ).sort((a, b) => a.price - b.price || (a.lastRow ? 1 : 0) - (b.lastRow ? 1 : 0));
    if (m.length < p.pax) return { ok: false, left: m.length };
    // Price ladder: matching seats grouped by price, cheapest first.
    const tiers = [];
    for (const x of m) {
      let t = tiers[tiers.length - 1];
      if (!t || t.price !== x.price) { t = { price: x.price, count: 0, last: 0, front: 0, seats: [] }; tiers.push(t); }
      t.count++;
      if (x.lastRow) t.last++;
      if (x.frontRow) t.front++;
      t.seats.push(x);
    }
    return {
      ok: true,
      price: m[0].price,
      total: m.slice(0, p.pax).reduce((t, s) => t + s.price, 0),
      left: m.length,
      lower: m.filter((s) => s.deck === 'lower').length,
      upper: m.filter((s) => s.deck === 'upper').length,
      tiers,
      seats: m,
      hasRows: m.some((x) => x.lastRow !== undefined)
    };
  }

  // "last row" / "front row" note for a price level
  function tierNote(t) {
    if (t.last && t.last === t.count) return 'last row';
    if (t.last) return `${t.last} in last row`;
    if (t.front && t.front === t.count) return 'front row';
    return '';
  }

  function prefLabel(p = state.pref) {
    if (p.seatType === 'seater') return `${p.side === 'any' ? '' : p.side === 'single' ? 'Single-side ' : 'Double-side '}seat`;
    const deck = p.deck === 'any' ? '' : `${p.deck} `;
    const side = p.side === 'any' ? '' : p.side === 'single' ? 'single-side ' : 'double-side ';
    return `${side}${deck}sleeper`.replace(/^./, (c) => c.toUpperCase());
  }

  // ---------- Observations ----------
  async function record(bus, seats) {
    if (!bus || !seats) return;
    const c = ctx();
    const { obs2 = {} } = await chrome.storage.local.get('obs2');
    obs2[c.key] = obs2[c.key] || {};
    obs2[c.key][bus.key] = { seats, ts: Date.now(), name: bus.name, type: bus.type, dep: bus.dep, arr: bus.arr, rating: bus.rating, reviews: bus.reviews, listed: bus.listed };
    const cutoff = Date.now() - 3 * 864e5;
    for (const k of Object.keys(obs2)) {
      const v = Object.values(obs2[k]);
      if (v.length && Math.max(...v.map((x) => x.ts || 0)) < cutoff) delete obs2[k];
    }
    await chrome.storage.local.set({ obs2 });
    state.obs = obs2;
    decorate();
  }
  function freshObs() {
    const o = state.obs[ctx().key] || {};
    return Object.entries(o).filter(([, v]) => Date.now() - v.ts < FRESH_MS).map(([key, v]) => ({ key, ...v }));
  }
  function results() {
    return freshObs()
      .filter((v) => busMatches(v))
      .map((v) => ({ ...v, r: evaluate(v.seats) }))
      .filter((v) => v.r && v.r.ok)
      .sort((a, b) => a.r.price - b.r.price || (b.rating || 0) - (a.rating || 0));
  }

  // ---------- Share ----------
  const shareLink = (b) => `${cleanUrl()}#bw=${encodeURIComponent(JSON.stringify({ n: b.name, t: b.type, d: b.dep }))}`;
  function shareText(b, r) {
    const c = ctx();
    return [
      `${b.name} · ${b.type}`,
      `${c.date}: ${c.from.split(',')[0]} → ${c.to.split(',')[0]}`,
      `${t12(b.dep)} → ${t12(b.arr)} · ★${b.rating ?? '-'} (${b.reviews} reviews)`,
      r && r.ok ? `${prefLabel()}: ${(r.tiers || [{ price: r.price, count: r.left }]).slice(0, 3).map((t) => `${rupee(t.price)} (${t.count})${tierNote(t) ? ' ' + tierNote(t) : ''}`).join(', ')}` : '',
      shareLink(b)
    ].filter(Boolean).join('\n');
  }
  async function copyShare(b, r) {
    try { await navigator.clipboard.writeText(shareText(b, r)); toast('Bus details and link copied. Paste it anywhere.'); }
    catch (_) { prompt('Copy this link:', shareLink(b)); }
  }

  // ---------- Card badges: only after a bus is checked, only the user's seat price ----------
  function decorate() {
    if (!isSearch()) return;
    const o = state.obs[ctx().key] || {};
    for (const li of tuples()) {
      const b = busOf(li);
      if (!b) continue;
      const ob = o[b.key];
      let bar = li.querySelector(':scope > .bw-bar');
      if (!ob || Date.now() - ob.ts > FRESH_MS) { if (bar) bar.remove(); continue; }
      const r = evaluate(ob.seats);
      const sig = JSON.stringify([ob.ts, state.pref, r && r.price, r && r.left]);
      if (!bar) {
        bar = document.createElement('div');
        bar.className = 'bw-bar';
        bar.addEventListener('click', (e) => {
          if (e.target.closest('[data-bw="share"]')) { e.preventDefault(); const bus = busOf(li); copyShare(bus, evaluate((state.obs[ctx().key] || {})[bus.key]?.seats)); }
          e.stopPropagation();
        });
        li.appendChild(bar);
      } else if (bar.dataset.sig === sig) continue;
      bar.dataset.sig = sig;
      const first = r && r.ok && r.tiers ? r.tiers[0] : null;
      const next = r && r.ok && r.tiers && r.tiers[1];
      bar.innerHTML = r && r.ok
        ? `<span class="bw-tag bw-ok"><b>${esc(prefLabel())}</b> from ${rupee(r.price)}${first && tierNote(first) ? ` (${tierNote(first)})` : ''}</span>${next ? `<span class="bw-tag">next ${rupee(next.price)}</span>` : ''}<span class="bw-tag">${r.left} left</span><span class="bw-spacer"></span><button type="button" class="bw-pill" data-bw="share">Share</button>`
        : `<span class="bw-tag bw-no">No ${esc(prefLabel().toLowerCase())} available${state.pref.pax > 1 ? ` for ${state.pref.pax}` : ''}</span>`;
    }
  }

  // Passive capture: the user opens a seat map themselves.
  document.addEventListener('click', (e) => {
    const li = e.target.closest && SITE.cardFromClick(e.target);
    if (li) state.current = busOf(li);
  }, true);
  let seatTimer = null, lastSig = '';
  // The bus whose seat map is open: what the user clicked, unless the seat page names a different bus.
  function openBus() {
    const cur = state.current;
    const page = SITE.busFromSeatPage && SITE.busFromSeatPage();
    if (page && (!cur || cur.name !== page.name || cur.dep !== page.dep)) {
      const card = known.get(page.key);
      return card ? { ...page, ...card } : page;
    }
    return cur;
  }
  function onSeatMap() {
    if (state.scanning) return;
    clearTimeout(seatTimer);
    seatTimer = setTimeout(() => {
      const bus = openBus();
      const n = SITE.seatCount();
      if (!bus || !n || lastSig === bus.key + n) return;
      lastSig = bus.key + n;
      record(bus, readSeats());
    }, 900);
  }

  // ---------- Same-page check (real clicks via chrome.debugger in this tab) ----------
  // Scroll the whole list, collecting every bus seen. Collecting matters on AbhiBus, whose list is
  // virtualised: cards scrolled past are removed from the page.
  async function loadAll(onTick) {
    const seen = new Map();
    const take = () => allBuses().forEach(({ li, ...b }) => seen.set(b.key, b));
    scrollToTop();
    await sleep(400);
    take();
    let last = -1, stable = 0;
    for (let i = 0; i < 160 && stable < 5 && !state.stop; i++) {
      scrollStep(1200);
      await sleep(400);
      take();
      stable = seen.size === last && atBottom() ? stable + 1 : seen.size === last ? stable + 0.5 : 0;
      last = seen.size;
      onTick && onTick(seen.size);
    }
    scrollToTop();
    return [...seen.values()];
  }
  async function openSeatsFor(bus) {
    const li = await seek(() => findCard(bus.key));
    const btn = li && SITE.openButton(li);
    if (!btn) return false;
    btn.scrollIntoView({ block: 'center' });
    await sleep(450);
    const r = btn.getBoundingClientRect();
    state.current = bus;
    const res = await chrome.runtime.sendMessage({ type: 'bw:click', x: r.left + r.width / 2, y: r.top + r.height / 2 });
    if (!res || !res.ok) throw new Error(res && res.error ? res.error : 'click failed');
    return !!(await waitFor(() => SITE.seatsOpen(), 12000));
  }
  const overlayOpen = () => (SITE.overlayOpen ? SITE.overlayOpen() : SITE.seatsOpen());
  // Only when a seat map is actually open: on AbhiBus closing means going back a page.
  async function closeSeats() {
    if (!overlayOpen()) return;
    await SITE.closeSeats({ waitFor, sleep });
  }

  async function checkBuses() {
    if (state.scanning) return;
    state.scanning = true; state.stop = false; state.lastRun = Date.now();
    view('progress');
    progress(0, 'Getting the full list of buses on this route…');
    let checked = 0, found = 0, cands = [];
    try {
      const all = await loadAll((n) => progress(0.03, `Getting the full list of buses on this route… ${n} so far`));
      const total = all.length;
      if (!total) {
        progress(1, `Couldn't read the bus list on this page. ${SITE.name} may have changed its layout, so BerthWise needs an update.`);
        return;
      }
      cands = all.filter((b) => busMatches(b)).sort((a, b) => (a.listed || 0) - (b.listed || 0));
      if (!cands.length) {
        progress(1, `None of the ${total} buses match your times, rating and budget.`);
        return;
      }
      progress(0.05, `${cands.length} of ${total} buses match your times and rating. Checking which have your seat…`);
      for (let i = 0; i < cands.length && !state.stop; i++) {
        const b = cands[i];
        const best = results().map((v) => v.r.price);
        if (best.length >= 8 && b.listed >= best[7]) {
          progress(1, 'The remaining buses cost more than your top picks, so we stopped early.');
          break;
        }
        progress(0.05 + 0.95 * (i / cands.length), `Checking seats on ${b.name} (${b.dep}) · bus ${i + 1} of ${cands.length}${found ? ` · ${found} with your seat so far` : ''}`);
        let seats = null;
        try {
          if (await openSeatsFor(b)) { await sleep(700); seats = readSeats(); }
        } catch (err) {
          progress(1, 'Chrome blocked the seat check. Allow BerthWise when Chrome asks, then try again.');
          break;
        } finally {
          await closeSeats();
        }
        checked++;
        if (seats) {
          await record(b, seats);
          if (evaluate(seats)?.ok) found++;
          renderResults();
        }
      }
    } finally {
      await chrome.runtime.sendMessage({ type: 'bw:detach' }).catch(() => {});
      state.scanning = false;
    }
    const res = results();
    if (state.stop) progress(1, `Stopped. Checked ${checked} buses.`);
    else if (res.length) progress(1, `Done! ${res.length} bus${res.length > 1 ? 'es have' : ' has'} your ${prefLabel().toLowerCase()}. Cheapest is ${rupee(res[0].r.price)}.`);
    else if (cands.length) progress(1, `Checked ${checked} buses. None has a ${prefLabel().toLowerCase()} within ${rupee(state.pref.maxPrice)}. Try "Any" side or deck.`);
    view('results');
  }

  // ---------- Deep link (#bw=) ----------
  const findLi = (t) => tuples().find((l) => { const b = busOf(l); return b && b.name === t.n && b.dep === t.d && (!t.t || b.type === t.t); });
  function highlight(li) {
    document.querySelectorAll('.bw-highlight').forEach((e) => e.classList.remove('bw-highlight'));
    li.classList.add('bw-highlight');
    li.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }
  async function goTo(t, quiet) {
    await waitFor(() => tuples().length, 30000);
    const li = await seek(() => findLi(t), 80);
    if (li) { highlight(li); if (!quiet) toast(`Here's the shared bus: ${t.n}, ${t12(t.d)}. ${SITE.openHint}`, 7000); return true; }
    scrollToTop();
    toast(`Couldn't find ${t.n} (${t12(t.d)}). It may be sold out.`, 7000);
    return false;
  }

  // "View bus": close whatever seat map is open, jump to the chosen bus and open its seats.
  async function viewBus(v, btn) {
    if (state.scanning) return;
    const label = btn && btn.textContent;
    if (btn) { btn.disabled = true; btn.textContent = 'Opening…'; }
    try {
      await closeSeats();
      const t = { n: v.name, t: v.type, d: v.dep };
      if (!(await goTo(t, true))) return;
      await sleep(500);
      const bus = { ...t, name: v.name, type: v.type, dep: v.dep, arr: v.arr, rating: v.rating, reviews: v.reviews, listed: v.listed, key: v.key };
      let opened = false;
      try { opened = await openSeatsFor(bus); } catch (_) { opened = false; }
      finally { chrome.runtime.sendMessage({ type: 'bw:detach' }).catch(() => {}); }
      if (opened) {
        $('panel').classList.remove('open');           // get out of the way of the seat map
        await sleep(700);
        record(bus, readSeats());                       // refresh this bus's prices
        toast(`${v.name} (${v.dep}) is open. Pick your ${prefLabel().toLowerCase()}.`, 5000);
      } else {
        toast(`Here's ${v.name} (${v.dep}). ${SITE.openHint}`, 6000);
      }
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = label; }
    }
  }

  // ---------- Panel (shadow DOM) ----------
  let host, root;
  const $ = (id) => root.getElementById(id);

  function buildPanel() {
    host = document.createElement('div');
    host.id = 'bw-host';
    root = host.attachShadow({ mode: 'open' });
    const ICON = {
      seat: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 18v-6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v6"/><path d="M3 14h18"/><path d="M5 10V7a2 2 0 0 1 2-2h3a2 2 0 0 1 2 2v3"/><path d="M3 18v2M21 18v2"/></svg>',
      close: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>',
      minus: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M5 12h14"/></svg>',
      plus: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>'
    };
    root.innerHTML = `
<style>
  :host { all: initial; }
  * { box-sizing: border-box; font-family: Inter, -apple-system, "Segoe UI", Roboto, sans-serif; -webkit-font-smoothing: antialiased; }
  button { font-family: inherit; }
  /* tokens taken from redBus's live UI */
  .panel, .fab { --red: #D63941; --red-d: #B82E36; --red-t: #FDEDEE; --ink: #1D1D1D; --ink2: rgba(29,29,29,.64); --line: #B0B0B0;
                 --line2: #E7E7EC; --bg: #F2F2F8; --card: #FDFDFD; --green: #007B28; --green-t: #E2EEE3;
                 --shadow: 0 2px 4px rgba(0,0,0,.08), 0 4px 8px rgba(0,0,0,.08); }

  .fab { position: fixed; left: 24px; bottom: 24px; z-index: 2147483000; display: inline-flex; align-items: center; gap: 8px; height: 48px; padding: 0 20px;
         border: 0; border-radius: 999px; background: var(--red); color: #fff; font-size: 16px; font-weight: 700; letter-spacing: -.18px; cursor: pointer;
         box-shadow: 0 6px 16px rgba(214,57,65,.35); transition: background .15s, transform .15s; }
  .fab:hover { background: var(--red-d); transform: translateY(-1px); }

  .panel { position: fixed; left: 24px; bottom: 84px; width: 400px; max-height: calc(100vh - 108px); z-index: 2147483000; display: none; flex-direction: column;
           overflow: hidden; background: var(--card); color: var(--ink); border-radius: 20px; box-shadow: 0 12px 32px rgba(0,0,0,.18), var(--shadow); font-size: 14px; }
  .panel.open { display: flex; animation: rise .18s ease-out; }
  @keyframes rise { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: none; } }

  header { flex: 0 0 auto; display: flex; align-items: flex-start; gap: 12px; padding: 18px 20px 14px; border-bottom: 1px solid var(--line2); }
  header .t { flex: 1; min-width: 0; }
  header h1 { margin: 0; font-size: 20px; font-weight: 700; letter-spacing: -.3px; }
  header p { margin: 4px 0 0; font-size: 12px; color: var(--ink2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .icon-btn { width: 32px; height: 32px; border-radius: 50%; border: 0; background: var(--bg); color: var(--ink); display: grid; place-items: center; cursor: pointer; flex: 0 0 auto; }
  .icon-btn:hover { background: #e6e6ef; }

  .body { flex: 1 1 auto; min-height: 0; overflow-y: auto; overscroll-behavior: contain; padding: 16px 20px 20px; }
  .lbl { font-size: 14px; font-weight: 700; margin: 18px 0 10px; }
  #form > .lbl:first-child { margin-top: 0; }

  .seg { display: flex; flex-wrap: wrap; gap: 8px; }
  .seg button { height: 36px; padding: 0 14px; border: 1px solid var(--line); border-radius: 8px; background: transparent; color: var(--ink);
                font-size: 14px; font-weight: 500; cursor: pointer; transition: all .12s; }
  .seg button:hover { border-color: var(--ink); }
  .seg button.on { border-color: var(--red); background: var(--red-t); color: var(--red); font-weight: 600; }

  .two { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
  .field { border: 1px solid var(--line); border-radius: 12px; padding: 8px 12px 6px; background: #fff; transition: border-color .12s; }
  .field:focus-within { border-color: var(--ink); }
  .field span { display: block; font-size: 12px; color: var(--ink2); }
  .field input { width: 100%; border: 0; outline: 0; padding: 2px 0; font-size: 15px; font-weight: 600; color: var(--ink); background: transparent; }
  .field input::placeholder { color: rgba(29,29,29,.35); font-weight: 500; }
  .field .pre { font-weight: 600; font-size: 15px; margin-right: 2px; }
  .field .row { display: flex; align-items: center; }

  .pax { display: flex; align-items: center; justify-content: space-between; border: 1px solid var(--line); border-radius: 12px; padding: 6px 6px 6px 14px; background: #fff; }
  .pax .v { font-size: 15px; font-weight: 600; }
  .pax .v small { font-weight: 400; color: var(--ink2); font-size: 12px; margin-left: 4px; }
  .pax .ctl { display: flex; align-items: center; gap: 6px; }
  .pax button { width: 34px; height: 34px; border-radius: 50%; border: 1px solid var(--line); background: #fff; color: var(--ink); display: grid; place-items: center; cursor: pointer; }
  .pax button:hover { border-color: var(--red); color: var(--red); }
  .pax b { min-width: 20px; text-align: center; font-size: 15px; }

  .check { display: flex; align-items: center; gap: 10px; margin-top: 14px; padding: 12px 14px; border-radius: 12px; background: var(--bg); cursor: pointer; font-size: 14px; }
  .check input { width: 18px; height: 18px; accent-color: var(--red); margin: 0; }
  .check small { display: block; color: var(--ink2); font-size: 12px; margin-top: 1px; }

  .cta { width: 100%; height: 48px; margin-top: 20px; border: 0; border-radius: 999px; background: var(--red); color: #fdfdfd; font-size: 16px; font-weight: 700;
         letter-spacing: -.18px; cursor: pointer; transition: background .15s; }
  .cta:hover { background: var(--red-d); }

  .summary { display: flex; align-items: flex-start; gap: 10px; padding: 12px 14px; border-radius: 12px; background: var(--bg); font-size: 13px; line-height: 1.5; }
  .summary div { flex: 1; } .summary b { font-weight: 700; }
  .summary button { border: 0; background: none; color: var(--red); font-weight: 700; font-size: 14px; cursor: pointer; padding: 0; }

  .prog { margin-top: 14px; }
  .bar { height: 6px; background: var(--line2); border-radius: 99px; overflow: hidden; }
  .bar i { display: block; height: 100%; width: 0; background: var(--red); border-radius: 99px; transition: width .4s ease; }
  .bar.busy i { background-image: linear-gradient(90deg, var(--red) 0%, #EF7A80 50%, var(--red) 100%); background-size: 200% 100%; animation: shimmer 1.3s linear infinite; }
  @keyframes shimmer { from { background-position: 200% 0; } to { background-position: 0 0; } }
  .msg { margin-top: 10px; font-size: 14px; font-weight: 500; line-height: 1.45; }
  .hint { margin-top: 4px; font-size: 12px; color: var(--ink2); }
  .stop { margin-top: 10px; height: 32px; padding: 0 16px; border: 1px solid var(--line); border-radius: 999px; background: #fff; color: var(--ink); font-weight: 600; font-size: 13px; cursor: pointer; }
  .stop:hover { border-color: var(--red); color: var(--red); }

  .res { margin-top: 16px; display: flex; flex-direction: column; gap: 12px; }
  .card { background: var(--card); border-radius: 16px; box-shadow: var(--shadow); padding: 14px 16px; border: 1px solid transparent; }
  .card.top { border-color: var(--red); }
  .card .r1 { display: flex; align-items: flex-start; gap: 10px; }
  .card .who { flex: 1; min-width: 0; }
  .card .name { font-size: 14px; font-weight: 700; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .card .type { font-size: 12px; color: var(--ink2); margin-top: 2px; }
  .rate { display: flex; flex-direction: column; align-items: center; gap: 2px; }
  .rate b { display: inline-flex; align-items: center; gap: 3px; height: 20px; padding: 0 6px; border-radius: 6px; background: var(--green); color: #fdfdfd; font-size: 12px; font-weight: 700; }
  .rate small { font-size: 11px; color: var(--ink2); }
  .card .r2 { display: flex; align-items: flex-end; justify-content: space-between; margin-top: 12px; }
  .times { font-size: 16px; font-weight: 700; }
  .times em { font-style: normal; color: var(--line); font-weight: 400; margin: 0 6px; }
  .price { text-align: right; font-size: 16px; font-weight: 700; }
  .price small { display: block; font-size: 12px; font-weight: 400; color: var(--ink2); }
  .best { display: inline-block; font-size: 11px; font-weight: 700; color: var(--red); background: var(--red-t); border-radius: 6px; padding: 2px 6px; margin-bottom: 6px; }
  .card .r3 { display: flex; align-items: center; gap: 8px; margin-top: 12px; }
  .tag { font-size: 12px; font-weight: 500; background: var(--green-t); color: var(--ink); border-radius: 8px; padding: 4px 8px; }
  .sp { flex: 1; }
  .pill { white-space: nowrap; flex: 0 0 auto; height: 32px; padding: 0 14px; border-radius: 999px; font-size: 13px; font-weight: 700; cursor: pointer; border: 1px solid var(--line); background: #fff; color: var(--ink); }
  .pill:hover { border-color: var(--ink); }
  .pill.red { background: var(--red); border-color: var(--red); color: #fdfdfd; }
  .pill.red:hover { background: var(--red-d); }
  .ladder { margin-top: 12px; border-top: 1px dashed var(--line2); padding-top: 10px; display: flex; flex-direction: column; gap: 6px; }
  .tier { display: flex; align-items: center; gap: 8px; font-size: 13px; }
  .tier b { min-width: 62px; font-weight: 700; }
  .tier span { color: var(--ink2); font-size: 12px; }
  .tier em { font-style: normal; font-size: 11px; font-weight: 600; padding: 2px 6px; border-radius: 6px; background: var(--bg); color: var(--ink2); }
  .tier em.warn { background: #FFF4E5; color: #9A5B00; }
  .tier.first b { color: var(--ink); }
  .more { font-size: 12px; color: var(--ink2); }
  .seats { margin-top: 10px; display: flex; flex-wrap: wrap; gap: 6px; }
  .seat { font-size: 11.5px; padding: 4px 8px; border-radius: 8px; background: var(--green-t); }
  .seat b { margin-right: 4px; } .seat.last { background: #FFF4E5; }
  .link { border: 0; background: none; padding: 0; color: var(--red); font-weight: 700; font-size: 13px; cursor: pointer; white-space: nowrap; }
  .empty { text-align: center; color: var(--ink2); font-size: 13px; padding: 18px 8px; background: var(--bg); border-radius: 12px; }
  .foot { margin-top: 16px; color: var(--ink2); font-size: 11px; line-height: 1.4; }
</style>
<button class="fab" id="fab">${ICON.seat}<span>Find my seat</span></button>
<div class="panel" id="panel" role="dialog" aria-label="Find my seat">
  <header>
    <div class="t"><h1>Find my seat</h1><p id="ctx"></p></div>
    <button class="icon-btn" id="x" title="Close" aria-label="Close">${ICON.close}</button>
  </header>
  <div class="body" id="body">
    <div id="form">
      <div class="lbl">Seat type</div>
      <div class="seg" data-k="seatType"><button data-v="sleeper">Sleeper</button><button data-v="seater">Seater</button></div>
      <div id="deckRow">
        <div class="lbl">Berth</div>
        <div class="seg" data-k="deck"><button data-v="any">Any</button><button data-v="lower">Lower</button><button data-v="upper">Upper</button></div>
      </div>
      <div class="lbl">Side</div>
      <div class="seg" data-k="side"><button data-v="single">Single side</button><button data-v="double">Double side</button><button data-v="any">Any</button></div>
      <div class="lbl">Timing</div>
      <div class="two">
        <label class="field"><span>Departure from</span><input type="time" id="depFrom"></label>
        <label class="field"><span>Arrive before (optional)</span><input type="time" id="arrBy"></label>
      </div>
      <div class="lbl">Rating & budget</div>
      <div class="two">
        <label class="field"><span>Rating at least</span><div class="row"><span class="pre">★</span><input type="number" id="minRating" step="0.1" min="0" max="5"></div></label>
        <label class="field"><span>Max price per seat</span><div class="row"><span class="pre">₹</span><input type="number" id="maxPrice" step="50" min="0"></div></label>
      </div>
      <div class="lbl">Passengers</div>
      <div class="pax"><div class="v" id="paxLbl"></div><div class="ctl"><button id="paxMinus" aria-label="Fewer">${ICON.minus}</button><b id="pax">1</b><button id="paxPlus" aria-label="More">${ICON.plus}</button></div></div>
      <label class="check"><input type="checkbox" id="avoidLastRow"><div>Avoid last row<small>Skips the back-row berths, which are bumpier and usually cheapest</small></div></label>
      <label class="check"><input type="checkbox" id="lady"><div>Booking for a single lady<small>Includes seats reserved for ladies</small></div></label>
      <button class="cta" id="check">Check buses</button>
    </div>
    <div id="summaryWrap" style="display:none">
      <div class="summary"><div id="summary"></div><button id="edit">Edit</button></div>
    </div>
    <div class="prog" id="prog" style="display:none">
      <div class="bar busy" id="bar"><i id="barFill"></i></div>
      <div class="msg" id="msg"></div>
      <div class="hint" id="hint">Chrome will show a “started debugging this browser” bar while seats are checked. That's normal.</div>
      <button class="stop" id="stop">Stop</button>
    </div>
    <div class="res" id="res"></div>
    <div class="foot">Prices are for your chosen seat only, read from each bus's seat layout. BerthWise is an independent extension and is not affiliated with ${SITE.name}.</div>
  </div>
</div>`;
    document.documentElement.appendChild(host);

    $('fab').onclick = () => { $('panel').classList.toggle('open'); renderAll(); };
    $('x').onclick = () => $('panel').classList.remove('open');
    $('panel').addEventListener('wheel', (e) => {
      e.preventDefault(); e.stopPropagation();
      $('body').scrollTop += e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? $('body').clientHeight : 1);
    }, { passive: false });

    root.querySelectorAll('.seg').forEach((seg) => seg.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-v]');
      if (!b) return;
      setPref(seg.dataset.k, b.dataset.v);
    }));
    for (const k of ['depFrom', 'arrBy', 'minRating', 'maxPrice']) {
      $(k).addEventListener('change', () => setPref(k, $(k).type === 'number' ? Number($(k).value) : $(k).value));
    }
    $('paxMinus').onclick = () => setPref('pax', Math.max(1, state.pref.pax - 1));
    $('paxPlus').onclick = () => setPref('pax', Math.min(6, state.pref.pax + 1));
    $('lady').onchange = () => setPref('lady', $('lady').checked);
    $('avoidLastRow').onchange = () => setPref('avoidLastRow', $('avoidLastRow').checked);
    $('check').onclick = () => checkBuses();
    $('edit').onclick = () => view('form');
    $('stop').onclick = () => { state.stop = true; progress(null, 'Stopping after this bus…'); };
  }

  async function setPref(k, v) {
    state.pref[k] = v;
    await chrome.storage.local.set({ pref: state.pref });
    renderForm();
    decorate();
    renderResults();
  }

  let currentView = 'form';
  function view(v) {
    currentView = v;
    $('form').style.display = v === 'form' ? '' : 'none';
    $('summaryWrap').style.display = v === 'form' ? 'none' : '';
    $('prog').style.display = v === 'form' && !state.scanning ? 'none' : '';
    $('stop').style.display = state.scanning ? '' : 'none';
    $('hint').style.display = state.scanning ? '' : 'none';
    $('bar').classList.toggle('busy', state.scanning);
    $('summary').innerHTML = summaryText();
    renderResults();
  }
  function progress(frac, text) {
    if (frac != null) $('barFill').style.width = `${Math.round(Math.max(0.03, Math.min(1, frac)) * 100)}%`;
    if (text) $('msg').textContent = text;
    $('stop').style.display = state.scanning ? '' : 'none';
    $('hint').style.display = state.scanning ? '' : 'none';
    $('bar').classList.toggle('busy', state.scanning);
  }
  function summaryText(p = state.pref) {
    return `<b>${esc(prefLabel(p))}</b> · ${p.pax} passenger${p.pax > 1 ? 's' : ''}${p.avoidLastRow ? ' · no last row' : ''}${p.lady ? ' · single lady' : ''}<br>
      Departs after ${esc(p.depFrom)}${p.arrBy ? ` · arrives before ${esc(p.arrBy)}` : ''}<br>★${p.minRating}+ · up to ${rupee(p.maxPrice)} per seat`;
  }

  function renderForm() {
    if (!root) return;
    const p = state.pref;
    root.querySelectorAll('.seg').forEach((seg) => seg.querySelectorAll('button').forEach((b) => b.classList.toggle('on', p[seg.dataset.k] === b.dataset.v)));
    $('deckRow').style.display = p.seatType === 'sleeper' ? '' : 'none';
    for (const k of ['depFrom', 'arrBy', 'minRating', 'maxPrice']) $(k).value = p[k] ?? '';
    $('pax').textContent = p.pax;
    $('paxLbl').innerHTML = `${p.pax} ${p.pax > 1 ? 'Passengers' : 'Passenger'}<small>${p.pax > 1 ? 'needs ' + p.pax + ' matching seats' : ''}</small>`;
    $('lady').checked = !!p.lady;
    $('avoidLastRow').checked = !!p.avoidLastRow;
    $('summary').innerHTML = summaryText();
  }

  function renderResults() {
    if (!root) return;
    const box = $('res');
    if (currentView === 'form' && !state.lastRun) { box.innerHTML = ''; return; }
    const list = results().slice(0, 25);
    if (!list.length) { box.innerHTML = state.scanning ? '' : '<div class="empty">No buses with your seat yet.</div>'; return; }
    state.open = state.open || {};
    const ladder = (v) => {
      const tiers = v.r.tiers || [{ price: v.r.price, count: v.r.left, last: 0, front: 0, seats: [] }];
      const shown = tiers.slice(0, 3);
      const more = tiers.length - shown.length;
      return `<div class="ladder">${shown.map((t, k) => `
          <div class="tier${k === 0 ? ' first' : ''}"><b>${rupee(t.price)}</b><span>${t.count} left</span>${tierNote(t) ? `<em class="${t.last ? 'warn' : ''}">${tierNote(t)}</em>` : ''}</div>`).join('')}
        ${more > 0 ? `<div class="more">+${more} more price${more > 1 ? 's' : ''} up to ${rupee(tiers[tiers.length - 1].price)}</div>` : ''}
      </div>`;
    };
    const seatList = (v) => `<div class="seats">${(v.r.seats || []).map((x) =>
      `<span class="seat${x.lastRow ? ' last' : ''}"><b>${esc(x.no || '?')}</b>${x.deck === 'upper' ? 'Upper' : 'Lower'} · ${rupee(x.price)}${x.lastRow ? ' · last row' : ''}</span>`).join('')}</div>`;
    box.innerHTML = list.map((v, i) => `
      <div class="card${i === 0 ? ' top' : ''}">
        ${i === 0 ? '<span class="best">Cheapest match</span>' : ''}
        <div class="r1">
          <div class="who"><div class="name">${esc(v.name)}</div><div class="type">${esc(v.type)}</div></div>
          <div class="rate"><b>★ ${v.rating ?? '-'}</b><small>${v.reviews}</small></div>
        </div>
        <div class="r2">
          <div class="times">${esc(v.dep)}<em>—</em>${esc(v.arr)}</div>
          <div class="price">${rupee(v.r.price)}<small>${state.pref.pax > 1 ? `${rupee(v.r.total)} for ${state.pref.pax}` : 'per seat'}</small></div>
        </div>
        ${ladder(v)}
        ${state.open[v.key] ? seatList(v) : ''}
        <div class="r3">
          <button class="link" data-toggle="${i}">${state.open[v.key] ? 'Hide seats ▴' : `See all ${v.r.left} seats ▾`}</button>
          <span class="sp"></span>
          <button class="pill" data-share="${i}">Share</button>
          <button class="pill red" data-go="${i}">View bus</button>
        </div>
      </div>`).join('');
    box.onclick = (e) => {
      const g = e.target.dataset.go, s = e.target.dataset.share, tg = e.target.dataset.toggle;
      const v = list[g ?? s ?? tg];
      if (!v) return;
      if (tg != null) { state.open[v.key] = !state.open[v.key]; renderResults(); return; }
      if (g != null) viewBus(v, e.target);
      else copyShare(v, v.r);
    };
  }

  // Visible on search pages, and during a scan (on AbhiBus the scan visits seat-layout pages).
  function showHost() { if (host) host.style.display = isSearch() || state.scanning ? '' : 'none'; }

  function renderAll() {
    if (!root) return;
    showHost();
    const c = ctx();
    $('ctx').textContent = c.from ? `${c.from.split(',')[0]} → ${c.to.split(',')[0]} · ${c.date}` : '';
    renderForm();
    view(currentView);
  }

  // ---------- Toast ----------
  let toastEl, toastTimer;
  function toast(msg, ms = 4000) {
    if (!toastEl) { toastEl = document.createElement('div'); toastEl.className = 'bw-toast'; document.documentElement.appendChild(toastEl); }
    toastEl.textContent = msg;
    toastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('show'), ms);
  }

  // ---------- Boot ----------
  async function init() {
    const { pref, obs2 = {} } = await chrome.storage.local.get(['pref', 'obs2']);
    state.pref = { ...DEFAULT_PREF, ...(pref || {}) };
    if (pref && 'arrFrom' in pref) state.pref.arrBy = ''; // from older version
    delete state.pref.depTo; delete state.pref.arrFrom; delete state.pref.arrTo;
    state.obs = obs2;
    buildPanel();
    renderAll();

    let pending = false;
    new MutationObserver(() => {
      if (SITE.seatsOpen()) onSeatMap();
      if (pending) return;
      pending = true;
      requestAnimationFrame(() => { pending = false; showHost(); decorate(); });
    }).observe(document.body, { childList: true, subtree: true });

    let lastUrl = location.href;
    setInterval(() => { if (location.href !== lastUrl) { lastUrl = location.href; renderAll(); decorate(); } }, 800);

    let h = '';
    try { h = sessionStorage.getItem('bw_hash') || location.hash; sessionStorage.removeItem('bw_hash'); } catch (_) { h = location.hash; }
    const deep = /[#&]bw=([^&]+)/.exec(h);
    if (deep) { try { goTo(JSON.parse(decodeURIComponent(deep[1]))); } catch (_) { /* bad link */ } }
  }

  init();
})();
