// Warns when browser DevTools appear to be open.
// Open DevTools (especially docked ones) slow down WASM decoding and are a common
// reason for sub-real-time playback. This is a heuristic based on the window size:
// docked DevTools shrink the viewport, undocked DevTools windows are NOT detected.
const WIDTH_THRESHOLD = 160;
const HEIGHT_THRESHOLD = 260;
const CHECK_INTERVAL_MS = 1000;

function devtoolsLikelyOpen() {
  return (
    window.outerWidth - window.innerWidth > WIDTH_THRESHOLD ||
    window.outerHeight - window.innerHeight > HEIGHT_THRESHOLD
  );
}

function installDevtoolsWarning() {
  const style = document.createElement('style');
  style.textContent =
    '#devtools-warning{position:sticky;top:0;z-index:99999;padding:1rem 1.25rem;' +
    'background:#b00020;color:#fff;font-size:1.25rem;line-height:1.4;text-align:center;' +
    'font-weight:600;border-bottom:4px solid #ffcdd2}' +
    '#devtools-warning[hidden]{display:none}';
  document.head.appendChild(style);

  const bar = document.createElement('div');
  bar.id = 'devtools-warning';
  bar.setAttribute('role', 'alert');
  bar.hidden = true;
  bar.textContent =
    '\u26A0 Developer tools are open. Real-time playback is not possible while DevTools are open. ' +
    'Close DevTools (F12) and reload before judging decoding speed.';
  document.body.prepend(bar);

  const update = () => {
    bar.hidden = !devtoolsLikelyOpen();
  };
  window.addEventListener('resize', update);
  setInterval(update, CHECK_INTERVAL_MS);
  update();
}

if (document.body) {
  installDevtoolsWarning();
} else {
  document.addEventListener('DOMContentLoaded', installDevtoolsWarning, { once: true });
}
