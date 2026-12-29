import './song-view.css';

const $ = (id) => document.getElementById(id);
const app = $('app');
const list = $('songHistoryList');

const toggle = document.createElement('button');
toggle.type = 'button';
toggle.className = 'debug-toggle song-toggle';
$('debugToggle').before(toggle);

const another = document.createElement('button');
another.type = 'button';
another.className = 'button button-primary';
another.textContent = 'Scan another song';
document.querySelector('.camera-controls').append(another);

function updateLabel() {
  const count = list.querySelectorAll('li:not(.muted)').length;
  toggle.textContent = app.dataset.view === 'songs' ? 'Back' : `Songs (${count})`;
}

function show(songs) {
  if (songs) {
    app.dataset.view = 'songs';
    if (!$('stopButton').disabled) $('stopButton').click();
  } else {
    delete app.dataset.view;
  }
  updateLabel();
}

toggle.addEventListener('click', () => show(app.dataset.view !== 'songs'));

list.addEventListener('click', (event) => {
  const button = event.target.closest('button');
  if (button && !button.classList.contains('song-history-remove')) show(false);
});

another.addEventListener('click', () => {
  const next = $('scanNextSongButton');
  if (!next.hidden) next.click();
  show(false);
  if (!$('startButton').disabled) $('startButton').click();
});

new MutationObserver(updateLabel).observe(list, { childList: true });
updateLabel();
