// Runs at document_start: redBus rewrites the URL on load, so capture the
// BerthWise hash (#bw=... share link, #bw-auto=... alert scan) before it is lost.
(() => {
  try {
    const h = location.hash || '';
    if (h.includes('bw=') || h.includes('bw-auto=')) {
      sessionStorage.setItem('bw_hash', h);
    }
  } catch (_) { /* storage blocked — ignore */ }
})();
