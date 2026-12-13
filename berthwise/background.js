// BerthWise service worker: real clicks (chrome.debugger), saved-trip alerts, notifications.

const attached = new Set();
const autoWaiters = new Map(); // tripId -> resolve

// ---------- Real clicks ----------
// redBus ignores script clicks on "View seats", so we send a trusted mouse click via the DevTools protocol.
async function ensureAttached(tabId) {
  if (attached.has(tabId)) return;
  await chrome.debugger.attach({ tabId }, '1.3');
  attached.add(tabId);
}
async function click(tabId, x, y) {
  await ensureAttached(tabId);
  const base = { x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1 };
  await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: base.x, y: base.y });
  await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', { ...base, type: 'mousePressed' });
  await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', { ...base, type: 'mouseReleased' });
}
async function detach(tabId) {
  if (!attached.has(tabId)) return;
  attached.delete(tabId);
  try { await chrome.debugger.detach({ tabId }); } catch (_) { /* already gone */ }
}
chrome.debugger.onDetach.addListener((src) => attached.delete(src.tabId));
chrome.tabs.onRemoved.addListener((tabId) => attached.delete(tabId));

// ---------- Messages ----------
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    const tabId = sender.tab && sender.tab.id;
    switch (msg.type) {
      case 'bw:click':
        await click(tabId, msg.x, msg.y);
        return { ok: true };
      case 'bw:detach':
        await detach(tabId);
        return { ok: true };
      case 'bw:autoDone': {
        const done = autoWaiters.get(msg.tripId);
        if (done) done(msg.results || []);
        return { ok: true };
      }
      case 'bw:tripsChanged':
      case 'bw:setAlarm':
        await setupAlarm();
        return { ok: true };
      case 'bw:checkNow': {
        const { trips = [] } = await chrome.storage.local.get('trips');
        const trip = trips.find((t) => t.id === msg.tripId);
        if (trip) await checkTrip(trip, true);
        return { ok: true };
      }
      default:
        return { ok: false, error: 'unknown message' };
    }
  })().then(sendResponse, (err) => sendResponse({ ok: false, error: String(err && err.message || err) }));
  return true;
});

// ---------- Alerts ----------
async function setupAlarm() {
  const { alertHours = 3 } = await chrome.storage.local.get('alertHours');
  await chrome.alarms.clear('bw-alerts');
  const { trips = [] } = await chrome.storage.local.get('trips');
  if (trips.some((t) => t.alerts)) {
    chrome.alarms.create('bw-alerts', { delayInMinutes: 5, periodInMinutes: Math.max(30, alertHours * 60) });
  }
}
chrome.runtime.onInstalled.addListener(setupAlarm);
chrome.runtime.onStartup.addListener(setupAlarm);
chrome.alarms.onAlarm.addListener((a) => { if (a.name === 'bw-alerts') checkAll(); });

const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
function tripDate(s) { // "20-Nov-2026"
  const m = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/.exec(s || '');
  return m ? new Date(+m[3], MONTHS[m[2].toLowerCase()], +m[1]) : null;
}

let checking = false;
async function checkAll() {
  if (checking) return;
  checking = true;
  try {
    const { trips = [] } = await chrome.storage.local.get('trips');
    const today = new Date(); today.setHours(0, 0, 0, 0);
    for (const t of trips) {
      const d = tripDate(t.date);
      if (d && d < today && t.alerts) { await updateTrip(t.id, { alerts: false, expired: true }); continue; }
      if (t.alerts) await checkTrip(t);
    }
  } finally {
    checking = false;
    await setupAlarm();
  }
}

async function updateTrip(id, patch) {
  const { trips = [] } = await chrome.storage.local.get('trips');
  const i = trips.findIndex((t) => t.id === id);
  if (i < 0) return null;
  trips[i] = { ...trips[i], ...patch };
  await chrome.storage.local.set({ trips });
  return trips[i];
}

async function checkTrip(trip, manual = false) {
  // Open the saved search in an unfocused window; content.js scans it and reports back.
  const url = `${trip.url}#bw-auto=${encodeURIComponent(trip.id)}`;
  const win = await chrome.windows.create({ url, focused: false, width: 1280, height: 900, type: 'normal' });
  const results = await new Promise((resolve) => {
    const timer = setTimeout(() => { autoWaiters.delete(trip.id); resolve(null); }, 8 * 60 * 1000);
    autoWaiters.set(trip.id, (r) => { clearTimeout(timer); autoWaiters.delete(trip.id); resolve(r); });
  });
  try { await chrome.windows.remove(win.id); } catch (_) { /* closed by user */ }

  if (!results) { await updateTrip(trip.id, { lastChecked: Date.now(), lastError: 'Timed out' }); return; }
  const best = results[0];
  const prev = trip.lastBest;
  const history = [...(trip.history || []), { ts: Date.now(), best: best ? best.single : null }].slice(-30);
  const patch = { lastChecked: Date.now(), lastError: null, history, lastResults: results.slice(0, 5) };
  if (best) {
    patch.lastBest = best.single;
    patch.lastBus = { n: best.name, t: best.type, d: best.dep, arr: best.arr, rating: best.rating };
  }
  const updated = await updateTrip(trip.id, patch);

  if (!best) {
    if (manual) notify(trip.id, 'No single-side sleepers right now', `${short(trip)} — nothing matches your filters.`);
    return;
  }
  const hitTarget = trip.target && best.single <= trip.target;
  const dropped = prev != null && best.single < prev;
  if (hitTarget || dropped || manual) {
    const title = hitTarget ? `₹${best.single} — at or below your ₹${trip.target} target`
      : dropped ? `Price drop: ₹${prev} → ₹${best.single}` : `Cheapest single-side sleeper: ₹${best.single}`;
    notify(trip.id, title, `${best.name} · ${best.dep}→${best.arr} · ★${best.rating ?? '-'} · ${best.count} single left\n${short(updated || trip)}`);
  }
}
function short(t) { return `${t.from.split(',')[0]} → ${t.to.split(',')[0]}, ${t.date}`; }

function notify(tripId, title, message) {
  chrome.notifications.create(`bw|${tripId}|${Date.now()}`, {
    type: 'basic', iconUrl: 'icons/icon128.png', title, message, priority: 2
  });
}
chrome.notifications.onClicked.addListener(async (id) => {
  const tripId = id.split('|')[1];
  const { trips = [] } = await chrome.storage.local.get('trips');
  const t = trips.find((x) => x.id === tripId);
  if (!t) return;
  const hash = t.lastBus ? `#bw=${encodeURIComponent(JSON.stringify({ n: t.lastBus.n, t: t.lastBus.t, d: t.lastBus.d }))}` : '';
  chrome.tabs.create({ url: t.url + hash });
  chrome.notifications.clear(id);
});
