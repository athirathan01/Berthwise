# BerthWise – Single Sleeper Finder

Chrome extension (Manifest V3, plain JS, no build step) that adds what redBus's and AbhiBus's own filters can't do.

Click the **Find my seat** button on a redBus or AbhiBus search, choose:

- **Seat type** – Sleeper (berth: any / lower / upper) or Seater
- **Side** – single side / double side / any
- **Departure and arrival window**, **minimum rating** (default 4.3), **max price per seat** (default ₹1,500)
- **Passengers** (default 1) and **booking for a single lady** (includes ladies-only seats)

…then **Check buses**. BerthWise opens each matching bus's seat map on the same page, shows progress in plain words, and ranks buses by the price of *your* seat (never the card's default "Onwards" price). Each result has **Go** (jump to the bus) and **Share** (copy an exact-bus link).

## Install (developer mode)
1. Open `chrome://extensions`, turn on **Developer mode**.
2. **Load unpacked** → select the `berthwise` folder inside this repo (the one with `manifest.json`).
3. Pin BerthWise. Open a redBus search — the **BerthWise** button appears bottom-left.

## How it works
- **Reads the page, not hidden APIs.** Bus cards and seats expose accessibility labels (operator, type, times, price, rating, reviews; seat number, deck, type, price, availability). BerthWise parses those — no redBus endpoints are called.
- **Single-side detection.** In a 2+1 layout, the single column on each deck is the one with no close neighbour. Only available sleeper berths in that column count.
- **Real clicks for scanning.** redBus ignores script clicks on "View seats", so scans use `chrome.debugger` to send trusted mouse clicks. Chrome shows a "BerthWise started debugging this browser" bar during a scan — expected.
- **Share links** add `#bw={operator,type,departure}` to the normal search URL. `early.js` captures it at `document_start` before redBus rewrites the URL.
- **Alerts** open the saved search in an unfocused window with `#bw-auto=<trip>`, scan it, report results to the service worker, then close it.

## Tips & limits
- Set **From** to your boarding point (e.g. *No 1 Toll Gate*) — redBus keeps that in the URL, so saved trips and share links keep it. Filters set in redBus's sidebar are not in the URL.
- Times are each bus's first departure; your boarding point is usually 10–20 minutes later.
- If redBus changes its accessibility labels, update the regexes in `parseLabel()` / `computeSingle()` in `content.js`.
- Not affiliated with redBus. Payment always stays with you.

## Sites
Each site has an adapter in `sites/` that turns its page into plain data (search context, bus cards, seats). `content.js` only uses the adapter, so a new site needs one new file and a `content_scripts` entry in `manifest.json`.

| | redBus (`berthwise/sites/redbus.js`) | AbhiBus (`berthwise/sites/abhibus.js`) |
|---|---|---|
| Search URL | `?fromCityName=…&toCityName=…&onward=…` | `/bus_search/<From>/<id>/<To>/<id>/<DD-MM-YYYY>/O` |
| Bus cards | `li[aria-label*=" Departs "]` (aria label) | `.card.service[id^="service-"]` (`.start-time`, `.end-time`, `.offer-price`, `.service-rating`) |
| Bus list | grows as you scroll (window) | virtualised, scrolls inside `.bus-search-page` |
| Seat map | overlay; `[aria-label^="Seat number"]` | separate page `/seat-layout-web/`; `td.v1-seat-cell[data-seat]` |
| Ladies / gents seats | from the seat's label | from the seat colour (`#F06292` ladies, `#499AF5` gents) |

If a site changes its markup, fix that site's adapter. `tools/abhibus-capture.js` (paste into DevTools on AbhiBus) saves a rendered page with element positions for studying offline.

## Files
All under `berthwise/`: `manifest.json` · `early.js` (hash capture) · `sites/redbus.js`, `sites/abhibus.js` (site adapters) · `content.js` (filters, single-side detection, badges, scan, share, panel) · `content.css` · `background.js` (debugger clicks, alarms, notifications) · `popup.html/js` · `icons/`. Dev tool: `tools/abhibus-capture.js`.
