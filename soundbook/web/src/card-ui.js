export function initCardUi({ onRetry = () => {} } = {}) {
  const app = document.getElementById('app');
  const progressPanel = document.getElementById('dacProgressPanel');
  const retryButton = document.getElementById('bootRetryButton');
  const continueButton = document.getElementById('bootContinueButton');
  const debugToggle = document.getElementById('debugToggle');
  const debugDrawer = document.getElementById('debugDrawer');

  if (!app || !progressPanel || !retryButton || !continueButton || !debugToggle || !debugDrawer) {
    throw new Error('Soundbook card UI is missing a required element.');
  }

  function updateStage() {
    const complete = progressPanel.classList.contains('is-complete');
    const failed = progressPanel.classList.contains('is-error');
    retryButton.hidden = !failed;
    continueButton.hidden = !complete;
    if (failed) setDebugOpen(true);

    if (complete) {
      continueButton.hidden = false;
    } else if (app.dataset.stage !== 'main') {
      app.dataset.stage = 'boot';
    }
  }

  function setDebugOpen(open) {
    debugDrawer.hidden = !open;
    debugToggle.setAttribute('aria-expanded', String(open));
  }

  const observer = new MutationObserver(updateStage);
  observer.observe(progressPanel, { attributes: true, attributeFilter: ['class'] });
  updateStage();

  retryButton.addEventListener('click', onRetry);
  continueButton.addEventListener('click', () => {
    if (progressPanel.classList.contains('is-complete')) app.dataset.stage = 'main';
  });
  debugToggle.addEventListener('click', () => setDebugOpen(debugDrawer.hidden));
  window.addEventListener('soundbook-debug-error', () => setDebugOpen(true));

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      setDebugOpen(false);
      return;
    }

    if (event.key !== '?' || event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.target instanceof HTMLElement &&
        (event.target.isContentEditable || event.target.closest('input, select, textarea'))) {
      return;
    }
    event.preventDefault();
    setDebugOpen(debugDrawer.hidden);
  });

  if (new URLSearchParams(location.search).get('debug') === '1') {
    setDebugOpen(true);
  }

  return () => observer.disconnect();
}
