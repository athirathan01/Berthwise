// BerthWise dev tool: capture a rendered AbhiBus page so its DOM can be studied offline.
// Paste into Chrome DevTools Console on www.abhibus.com and press Enter.
// Downloads abhibus-<step>-<time>.html with every visible element tagged with
// data-bw-rect="left,top,width,height" (viewport px). Scripts, styles and SVG paths are stripped.
(() => {
  const step = document.querySelector('td.v1-seat-cell[data-seat]') ? 'seatmap' : /\/bus_search\//.test(location.pathname) ? 'list' : 'page';
  const tagged = [];
  for (const el of document.body.querySelectorAll('*')) {
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) {
      el.setAttribute('data-bw-rect', [r.left, r.top, r.width, r.height].map(Math.round).join(','));
      tagged.push(el);
    }
  }
  const clone = document.documentElement.cloneNode(true);
  tagged.forEach((el) => el.removeAttribute('data-bw-rect'));
  clone.querySelectorAll('script, style, link, noscript, iframe, path, image').forEach((n) => n.remove());
  const meta = `<!-- url: ${location.href}\n viewport: ${innerWidth}x${innerHeight} scrollY: ${scrollY}\n captured: ${new Date().toISOString()} -->\n`;
  const blob = new Blob([meta + clone.outerHTML], { type: 'text/html' });
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: `abhibus-${step}-${Date.now()}.html` });
  a.click();
  console.log(`BerthWise: saved ${step} capture (${(blob.size / 1024).toFixed(0)} KB, ${tagged.length} elements).`);
})();
