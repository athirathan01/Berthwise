const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ago = (ts) => {
  if (!ts) return 'never';
  const m = Math.round((Date.now() - ts) / 60000);
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
};

async function render() {
  const { trips = [], alertHours = 3 } = await chrome.storage.local.get(['trips', 'alertHours']);
  $('hours').value = String(alertHours);
  if (!trips.length) {
    $('trips').innerHTML = '<div class="empty">No saved trips yet. Use “Save trip” in the BerthWise panel on a redBus search.</div>';
    return;
  }
  $('trips').innerHTML = trips.map((t, i) => `
    <div class="trip">
      <div class="t">${esc(t.from.split(',')[0])} → ${esc(t.to.split(',')[0])}${t.expired ? '<span class="tag">past</span>' : ''}</div>
      <div class="s">${esc(t.date)} · checked ${ago(t.lastChecked)}${t.lastError ? ` · ${esc(t.lastError)}` : ''}</div>
      <div class="s">${t.lastBest != null ? `Best single-side: <span class="best">₹${t.lastBest}</span> — ${esc(t.lastBus?.n)} ${esc(t.lastBus?.d)}` : 'No price recorded yet'}</div>
      <div class="row">
        <label>Alert at ₹ <input type="number" data-target="${i}" value="${t.target ?? ''}" placeholder="any drop"></label>
        <label><input type="checkbox" data-alerts="${i}" ${t.alerts ? 'checked' : ''} ${t.expired ? 'disabled' : ''}> Alerts</label>
      </div>
      <div class="row">
        <button class="primary" data-open="${i}">Open</button>
        <button data-check="${i}" ${t.expired ? 'disabled' : ''}>Check now</button>
        <button class="danger" data-del="${i}">Delete</button>
      </div>
    </div>`).join('');
}

async function update(i, patch) {
  const { trips = [] } = await chrome.storage.local.get('trips');
  if (!trips[i]) return;
  trips[i] = { ...trips[i], ...patch };
  await chrome.storage.local.set({ trips });
  chrome.runtime.sendMessage({ type: 'bw:tripsChanged' });
  render();
}

$('trips').addEventListener('click', async (e) => {
  const d = e.target.dataset;
  const { trips = [] } = await chrome.storage.local.get('trips');
  if (d.open != null) {
    const t = trips[d.open];
    const hash = t.lastBus ? `#bw=${encodeURIComponent(JSON.stringify({ n: t.lastBus.n, t: t.lastBus.t, d: t.lastBus.d }))}` : '';
    chrome.tabs.create({ url: t.url + hash });
  } else if (d.check != null) {
    e.target.textContent = 'Checking… (~1–3 min)';
    e.target.disabled = true;
    chrome.runtime.sendMessage({ type: 'bw:checkNow', tripId: trips[d.check].id });
  } else if (d.del != null) {
    trips.splice(Number(d.del), 1);
    await chrome.storage.local.set({ trips });
    chrome.runtime.sendMessage({ type: 'bw:tripsChanged' });
    render();
  }
});
$('trips').addEventListener('change', (e) => {
  const d = e.target.dataset;
  if (d.target != null) update(Number(d.target), { target: e.target.value ? Number(e.target.value) : null });
  if (d.alerts != null) update(Number(d.alerts), { alerts: e.target.checked });
});
$('hours').addEventListener('change', async (e) => {
  await chrome.storage.local.set({ alertHours: Number(e.target.value) });
  chrome.runtime.sendMessage({ type: 'bw:setAlarm' });
});
chrome.storage.onChanged.addListener((ch) => { if (ch.trips) render(); });
render();
