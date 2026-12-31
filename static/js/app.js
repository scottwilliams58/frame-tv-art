const $ = id => document.getElementById(id);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/* ── State ── */
let tvIp = '';              // set only once a connection succeeds
let tvConnected = false;
let artModeOn = false;

let artworks = null;        // content IDs on the TV; null until the first list arrives
let nowId = null;           // artwork the TV is set to, if known
let sendingId = null;       // artwork being sent to the screen
let filter = 'all';
let selecting = false;
let removing = false;
const selectedIds = new Set();
const thumbs = new Map();   // content ID -> data URL

let queue = [];             // pictures to add, see addFiles()
let uploading = false;
let stopRequested = false;
let mattes = [];            // [{matte_type, color: [...]}] from the TV
let matteForAll = 'none';

/* ════════════════════════════════════════
   HELPERS
   ════════════════════════════════════════ */

/* Build an element. Text always goes through textContent: file names and TV
   data must never be parsed as HTML. */
function make(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'text') el.textContent = value;
    else if (key === 'on') Object.entries(value).forEach(([type, fn]) => el.addEventListener(type, fn));
    else if (value !== undefined && value !== null && value !== false) el.setAttribute(key, value === true ? '' : value);
  }
  if (tag === 'button') el.type = 'button';
  el.append(...children.filter(Boolean));
  return el;
}
const icon = name => make('i', { 'data-lucide': name });
const drawIcons = () => window.lucide?.createIcons();
const isChecked = el => el.getAttribute('aria-checked') === 'true';
const setChecked = (el, on) => el.setAttribute('aria-checked', String(on));

let toastTimer;
function showToast(msg, type = 'info') {
  clearTimeout(toastTimer);
  $('toast').textContent = msg;
  $('toast').className = 'toast show ' + type;
  toastTimer = setTimeout(() => $('toast').classList.remove('show'), 4000);
}

// Uploads: the server allows up to 95 s for the image transfer.
const UPLOAD_TIMEOUT_MS = 100000;
// Connecting can wait on the TV's pairing prompt: the server allows 90 s for it,
// retries once, and adds up to 35 s of other calls.
const CONNECT_TIMEOUT_MS = 225000;
const PAIRING_HINT_MS = 5000;
// Removing allows 45 s on the server, and can wait for a call already running.
const DELETE_TIMEOUT_MS = 75000;
// Saving settings allows 25 s on the server and may retry once.
const SETTINGS_TIMEOUT_MS = 60000;
// Showing an artwork: the server may wait, time out and retry once.
const SELECT_TIMEOUT_MS = 40000;

async function api(endpoint, method = 'GET', body = null, timeoutMs = 25000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const opts = { method, signal: ctrl.signal };
  if (body !== null) {
    opts.headers = { 'Content-Type': 'application/json' };
    opts.body = JSON.stringify(body);
  }
  try {
    const res = await fetch(endpoint, opts);
    // Flask's own error pages are HTML
    if (!(res.headers.get('Content-Type') || '').includes('application/json')) {
      throw new Error(`Server error (HTTP ${res.status})`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}
const tvGet = (path, params = {}) => api(`${path}?${new URLSearchParams({ ip: tvIp, ...params })}`);
const tvPost = (path, body, timeoutMs) => api(path, 'POST', { ip: tvIp, ...body }, timeoutMs);

/* localStorage can be unavailable, e.g. in private windows */
const store = {
  get(key) { try { return localStorage.getItem(key); } catch { return null; } },
  set(key, value) { try { value === null ? localStorage.removeItem(key) : localStorage.setItem(key, value); } catch { /* keep going */ } },
};

/* ════════════════════════════════════════
   PAGES
   The address bar's #add and #adjust make the browser's Back button work.
   ════════════════════════════════════════ */
const VIEWS = { connect: 'viewConnect', gallery: 'viewGallery', add: 'viewAdd', adjust: 'viewAdjust' };
let view = 'connect';

function go(name) {
  const hash = name === 'gallery' ? '' : '#' + name;
  if (location.hash !== hash) history.pushState(null, '', hash || location.pathname);
  route();
}

function route() {
  let next = location.hash.slice(1) || 'gallery';
  if (!(next in VIEWS)) next = 'gallery';
  if (!tvConnected) next = 'connect';
  else if (uploading) next = 'add';   // the pictures are only held in this page
  else if (next === 'add' && !queue.length) next = 'gallery';
  else if (next === 'adjust' && !adjusting) next = queue.length ? 'add' : 'gallery';   // forward button

  if (view === 'adjust' && next !== 'adjust') closeAdjust(cropChanged);
  view = next;
  Object.entries(VIEWS).forEach(([name, id]) => { $(id).hidden = name !== next; });
  if (next !== 'gallery') setSelectMode(false);
  if (next !== 'gallery' && $('settingsDrawer').open) $('settingsDrawer').close();
  $('cancelConnect').hidden = !tvConnected;
  if (next === 'gallery') renderGallery();
  if (next === 'add') renderAdd();
  window.scrollTo(0, 0);
}
window.addEventListener('popstate', route);

/* ════════════════════════════════════════
   CONNECT
   ════════════════════════════════════════ */
$('connectForm').addEventListener('submit', e => { e.preventDefault(); connectToTV(); });
$('cancelConnect').addEventListener('click', () => go('gallery'));

function connectStatus(msg, tone = '') {
  $('connectStatus').hidden = !msg;
  $('connectStatus').textContent = msg;
  $('connectStatus').dataset.tone = tone;
}

async function connectToTV() {
  const ip = $('tvIp').value.trim();
  if (!ip || ip.endsWith('.')) { connectStatus('Enter the full address, such as 192.168.1.100.', 'error'); return; }
  $('connectBtn').disabled = true;
  connectStatus('Connecting…');
  const hintTimer = setTimeout(() =>
    connectStatus('Waiting for the TV… If it asks to allow this device, choose Allow.'), PAIRING_HINT_MS);

  let data, problem;
  try {
    data = await api('/api/connect', 'POST', { ip }, CONNECT_TIMEOUT_MS);
    if (!data.success) {
      problem = data.pairing ? 'Your TV is asking to allow this device. Choose Allow, then connect again.'
        : `${data.error || 'Could not connect'}. Check that the TV is on and the address is right.`;
    } else if (!data.art_supported) {
      problem = 'This TV answered, but it does not support Art Mode.';
    }
  } catch (err) {
    problem = err.name === 'AbortError' ? 'The TV did not answer in time. Check that it is on, then try again.'
      : 'The app is not responding. Check that it is still running.';
  }
  clearTimeout(hintTimer);
  $('connectBtn').disabled = false;
  if (problem) { connectStatus(problem, 'error'); return; }

  connectStatus('');
  store.set('tvIp', ip);
  tvIp = ip;
  tvConnected = true;
  nowFailures = 0;
  artworks = null;
  nowId = null;
  thumbs.clear();
  mattes = [];
  $('drawerTv').textContent = `TV connected at ${ip}`;
  pending = JSON.parse(store.get(pendingKey()) || '{}');
  setArtModeState(data.artmode === 'on');
  go('gallery');
  refreshNow();
  loadArtworks();
  loadSettings();
  loadMattes();
}

/* ════════════════════════════════════════
   WHAT THE TV IS SHOWING
   ════════════════════════════════════════ */
let nowFailures = 0;
let nowCheckedAt = 0;

async function refreshNow() {
  // Some TVs may never answer this; don't keep them busy with it.
  if (!tvConnected || nowFailures >= 2 || sendingId || uploading) return;
  nowCheckedAt = Date.now();
  const ip = tvIp;
  try {
    const data = await tvGet('/api/now');
    if (!data.success) { nowFailures++; return; }
    nowFailures = 0;
    if (ip !== tvIp || sendingId || switchingArtMode) return;   // out of date already
    if (data.content_id) nowId = data.content_id;
    setArtModeState(data.artmode === 'on');
  } catch { nowFailures++; }
}
// The TV remote and the slideshow change things while this page is in the background.
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && Date.now() - nowCheckedAt > 15000) refreshNow();
});

let switchingArtMode = false;
const artSwitches = document.querySelectorAll('.art-switch');
artSwitches.forEach(el => el.addEventListener('click', () => switchArtMode(!artModeOn)));

function setArtModeState(on) {
  artModeOn = on;
  artSwitches.forEach(el => setChecked(el, on));
  renderGallery();
  renderSettingsState();
  if (on) savePending();
}

async function switchArtMode(on) {
  if (switchingArtMode) return;
  switchingArtMode = true;
  settingsError('');
  [...artSwitches, $('applySettings')].forEach(el => { el.disabled = true; });
  let problem;
  try {
    const data = await tvPost('/api/artmode', { mode: on ? 'on' : 'off' });
    if (!data.success) problem = data.error;
  } catch { problem = 'Could not change Art Mode'; }
  switchingArtMode = false;
  [...artSwitches, $('applySettings')].forEach(el => { el.disabled = false; });
  if (problem) {
    if ($('settingsDrawer').open) settingsError(`${problem}. Try again.`);
    else showToast(`${problem}. Try again.`, 'error');
    return;
  }
  setArtModeState(on);
}

// The TV can miss a display request that comes too soon after another, so send one
// at a time. If the user picks several, only the latest is sent next.
let showLoopRunning = false;
let nextArtwork = null;

async function showOnTV(contentId) {
  if (!tvConnected) return;
  nextArtwork = sendingId = contentId;
  renderGallery();
  if (showLoopRunning) return;
  showLoopRunning = true;
  while (nextArtwork && tvConnected) {
    const id = nextArtwork;
    nextArtwork = null;
    let problem;
    try {
      const data = await tvPost('/api/select', { content_id: id }, SELECT_TIMEOUT_MS);
      if (!data.success) problem = data.error;
    } catch { problem = 'Could not show the artwork'; }
    if (!problem) nowId = id;
    if (nextArtwork) continue;
    sendingId = null;
    if (problem) { showToast(`${problem}. Try again.`, 'error'); renderGallery(); }
    else setArtModeState(true);   // showing an artwork turns Art Mode on
  }
  nextArtwork = sendingId = null;
  showLoopRunning = false;
}

/* ════════════════════════════════════════
   GALLERY
   ════════════════════════════════════════ */
// Samsung's own art has "SAM-" IDs; only the user's uploads can be removed here.
const isSamsung = id => id.startsWith('SAM-');
const FILTERS = [
  ['all', 'All', () => true],
  ['mine', 'My uploads', id => !isSamsung(id)],
  ['samsung', 'From Samsung', isSamsung],
];

let listRequest = 0;
async function loadArtworks() {
  const request = ++listRequest;
  setSelectMode(false);
  artworks = null;
  renderGallery();
  let problem;
  let list = [];
  try {
    const data = await tvGet('/api/artworks');
    if (data.success) list = data.artworks || []; else problem = data.error;
  } catch { problem = 'Could not load your art'; }
  if (request !== listRequest) return;
  // The TV lists an artwork once per category it is in; show each one once.
  artworks = [...new Set(list.map(a => a.content_id).filter(Boolean))];
  if (problem) galleryError(`${problem}. Try the refresh button.`);
  renderGallery();
}

function galleryError(msg) {
  $('artworksError').hidden = !msg;
  $('artworksError').textContent = msg;
}

function artTile(id, { tag = 'button', ...props } = {}) {
  const url = thumbs.get(id);
  return make(tag, { class: 'art', 'data-art-id': id, ...props },
    url ? make('img', { src: url, alt: '' }) : icon('image'));
}

function renderGallery() {
  if (view !== 'gallery') return;
  const grid = $('artworksGrid');
  const focusedId = grid.contains(document.activeElement) ? document.activeElement.dataset.artId : null;
  const list = artworks || [];
  $('galleryTools').hidden = selecting;
  $('galleryHint').hidden = selecting || !list.length;
  $('galleryTitle').hidden = selecting;
  $('resumeAdd').hidden = !queue.length;
  $('resumeAdd').textContent = `Finish adding ${plural(queue.length, 'picture')}`;
  $('selectArtworks').disabled = !list.some(id => !isSamsung(id));

  const samsung = list.filter(isSamsung).length;
  $('filters').hidden = !samsung || samsung === list.length;
  if ($('filters').hidden) filter = 'all';
  $('filters').replaceChildren(...FILTERS.map(([key, label, test]) => make('button', {
    class: 'pill', text: `${label} ${list.filter(test).length}`, 'aria-pressed': String(filter === key),
    on: { click: () => { filter = key; renderGallery(); } },
  })));

  if (!list.length) {
    grid.replaceChildren(artworks === null
      ? make('div', { class: 'empty', text: 'Loading your art…' })
      : make('div', { class: 'empty' },
        make('h2', { text: 'No art here yet' }),
        make('p', { text: 'Drop pictures anywhere on this page, or choose them from your computer.' }),
        make('button', { class: 'btn btn-primary', text: 'Add art', on: { click: chooseFiles } })));
    return;
  }

  const shown = list.filter(FILTERS.find(f => f[0] === filter)[2]);
  const number = id => list.indexOf(id) + 1;
  const bigId = [sendingId, nowId].find(id => list.includes(id));
  const tiles = [];
  if (selecting) {
    list.forEach(id => {
      const tile = artTile(id, {
        role: 'checkbox', 'aria-label': `Artwork ${number(id)}`, 'aria-checked': String(selectedIds.has(id)),
        disabled: isSamsung(id) || removing, on: { click: () => toggleSelected(id) },
      });
      if (!isSamsung(id)) tile.append(make('span', { class: 'art-check' }, icon('check')));
      tiles.push(tile);
    });
  } else {
    if (bigId) {
      const status = sendingId ? 'Sending to the TV…' : artModeOn ? 'On the TV now' : 'Shows when Art Mode is on';
      const big = artTile(bigId, { tag: 'div' });
      big.classList.add('art--now');
      big.classList.toggle('art--off', !artModeOn || !!sendingId);
      big.append(make('span', { class: 'art-tag', role: 'status' }, icon('tv'), make('span', { text: status })));
      tiles.push(big);
    }
    shown.filter(id => id !== bigId).forEach(id => tiles.push(artTile(id, {
      'aria-label': `Show artwork ${number(id)} on the TV`, title: 'Show on TV', on: { click: () => showOnTV(id) },
    })));
  }
  grid.replaceChildren(...tiles);
  drawIcons();
  if (focusedId) tiles.find(el => el.dataset.artId === focusedId)?.focus({ preventScroll: true });
  watchThumbnails();
}

/* Thumbnails load as artworks scroll into view. Batches are small because the
   TV handles one request at a time, so a long batch would block a tap. */
const THUMB_BATCH = 4;
const thumbQueue = new Set();
const thumbTried = new Set();   // asked for once already in this list
let thumbLoading = false;
const thumbObserver = new IntersectionObserver(entries => {
  entries.forEach(({ target, isIntersecting }) => {
    if (!isIntersecting) return;
    thumbObserver.unobserve(target);
    thumbQueue.add(target.dataset.artId);
  });
  loadThumbnails();
}, { rootMargin: '200px' });

function watchThumbnails() {
  thumbObserver.disconnect();
  $('artworksGrid').querySelectorAll('.art').forEach(el => {
    const id = el.dataset.artId;
    if (!thumbs.has(id) && !thumbTried.has(id)) thumbObserver.observe(el);
  });
}

async function loadThumbnails() {
  if (thumbLoading) return;
  thumbLoading = true;
  while (thumbQueue.size && tvConnected) {
    const batch = [...thumbQueue].filter(id => artworks?.includes(id) && !thumbs.has(id)).slice(0, THUMB_BATCH);
    if (!batch.length) { thumbQueue.clear(); break; }
    batch.forEach(id => { thumbQueue.delete(id); thumbTried.add(id); });
    const ip = tvIp;
    try {
      const data = await tvGet('/api/artworks/thumbnails', { ids: batch.join(',') });
      if (ip !== tvIp) continue;
      Object.entries(data.thumbnails || {}).forEach(([id, url]) => {
        thumbs.set(id, url);
        document.querySelectorAll('#artworksGrid .art').forEach(el => {
          if (el.dataset.artId !== id || el.querySelector('img')) return;
          el.querySelector(':scope > svg, :scope > i')?.remove();
          el.prepend(make('img', { src: url, alt: '' }));
        });
      });
    } catch { /* thumbnails are optional; the placeholder icon stays */ }
  }
  thumbLoading = false;
}

$('refreshArtworks').addEventListener('click', () => {
  galleryError('');
  thumbTried.clear();
  refreshNow();
  loadArtworks();
});

/* ── Selecting and removing ── */
function setSelectMode(on) {
  if (removing || selecting === on) return;
  selecting = on;
  selectedIds.clear();
  if (!on && $('removeDialog').open) $('removeDialog').close();
  $('galleryBar').hidden = on;
  $('selectBar').hidden = !on;
  $('selectHelp').hidden = !on;
  $('selectHelp').textContent = 'Click artworks to select them.' +
    (artworks?.some(isSamsung) ? " Samsung's own art can't be removed here, so it is dimmed." : '');
  showSelection();
  renderGallery();
}

function showSelection() {
  const n = selectedIds.size;
  $('selectCount').textContent = removing ? `Removing ${plural(n, 'artwork')}…` : n ? `${n} selected` : 'Select artworks';
  $('removeArtworks').disabled = removing || !n;
  $('cancelSelect').disabled = removing;
}

function toggleSelected(id) {
  if (!selectedIds.delete(id)) selectedIds.add(id);
  document.querySelectorAll('#artworksGrid .art').forEach(el => {
    if (el.dataset.artId === id) setChecked(el, selectedIds.has(id));
  });
  showSelection();
}

$('selectArtworks').addEventListener('click', () => { galleryError(''); setSelectMode(true); });
$('cancelSelect').addEventListener('click', () => setSelectMode(false));
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && selecting && !document.querySelector('dialog[open]')) setSelectMode(false);
});

$('removeArtworks').addEventListener('click', () => {
  const n = selectedIds.size;
  $('removeTitle').textContent = `Remove ${plural(n, 'artwork')} from your TV?`;
  $('removeCancel').textContent = n === 1 ? 'Keep it' : 'Keep them';
  $('removeConfirm').textContent = `Remove ${plural(n, 'artwork')}`;
  $('removeThumbs').replaceChildren(...[...selectedIds].map(id => artTile(id, { tag: 'div' })));
  drawIcons();
  $('removeDialog').showModal();
});
$('removeCancel').addEventListener('click', () => $('removeDialog').close());
$('removeConfirm').addEventListener('click', () => { $('removeDialog').close(); removeSelected(); });

async function removeSelected() {
  if (removing || !selectedIds.size) return;
  const ids = [...selectedIds];
  removing = true;
  showSelection();
  renderGallery();
  let data;
  try {
    data = await tvPost('/api/artworks/delete', { content_ids: ids }, DELETE_TIMEOUT_MS);
  } catch { data = { success: false, error: 'Could not confirm the removal with the TV' }; }
  removing = false;
  setSelectMode(false);
  if (!data.success) {
    galleryError(`${data.error}. Some artworks may already be gone, so the list was refreshed.`);
    loadArtworks();
    return;
  }
  artworks = (artworks || []).filter(id => !data.deleted.includes(id));
  const nowRemoved = data.deleted.includes(nowId);
  if (nowRemoved) nowId = null;
  renderGallery();
  if (nowRemoved) refreshNow();   // the TV picks something else to show
  if (data.deleted.length) showToast(`Removed ${plural(data.deleted.length, 'artwork')} from the TV.`);
  if (data.kept.length) {
    galleryError(`The TV didn't remove ${plural(data.kept.length, 'artwork')}. Refresh the list and try again.`);
  }
}

/* ════════════════════════════════════════
   ADD ART
   ════════════════════════════════════════ */
const TV_RATIO = 16 / 9;
const TV_W = 3840, TV_H = 2160;

const chooseFiles = () => $('fileInput').click();
$('addArt').addEventListener('click', chooseFiles);
$('addMore').addEventListener('click', chooseFiles);
$('fileInput').addEventListener('change', e => {
  const files = [...e.target.files];
  e.target.value = '';
  addFiles(files);
});

/* Drop anywhere */
const canDrop = e => tvConnected && !uploading && !removing && view !== 'connect' && view !== 'adjust' &&
  !document.querySelector('dialog[open]') && [...(e.dataTransfer?.types || [])].includes('Files');
window.addEventListener('dragover', e => {
  if (![...(e.dataTransfer?.types || [])].includes('Files')) return;
  e.preventDefault();   // otherwise a missed drop opens the picture in place of the app
  $('dropHint').hidden = !canDrop(e);
});
window.addEventListener('dragleave', e => { if (!e.relatedTarget) $('dropHint').hidden = true; });
window.addEventListener('drop', e => {
  if (![...(e.dataTransfer?.types || [])].includes('Files')) return;
  e.preventDefault();
  $('dropHint').hidden = true;
  if (canDrop(e)) addFiles([...e.dataTransfer.files]);
});

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = url;
  });
}

function drawCropped(img, w, h) {
  const canvas = make('canvas');
  canvas.width = w; canvas.height = h;
  const ratio = w / h;
  const wide = img.naturalWidth / img.naturalHeight > ratio;
  const sw = wide ? img.naturalHeight * ratio : img.naturalWidth;
  const sh = wide ? img.naturalHeight : img.naturalWidth / ratio;
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, (img.naturalWidth - sw) / 2, (img.naturalHeight - sh) / 2, sw, sh, 0, 0, w, h);
  return canvas;
}

/* What filling the TV cuts off, or null if almost nothing is lost */
function trimNote(ratio) {
  const kept = Math.min(ratio / TV_RATIO, TV_RATIO / ratio);
  if (kept > 0.95) return null;
  if (ratio > TV_RATIO) return 'Trims the sides';
  if (ratio < 0.95) return 'Tall: only the middle fits';
  if (ratio < 1.05) return 'Square: trims top and bottom';
  return 'Trims top and bottom';
}

async function addFiles(files) {
  const failed = [];
  for (const file of files) {
    const url = URL.createObjectURL(file);
    try {
      const img = await loadImage(url);
      queue.push({
        file, url, name: file.name,
        thumb: drawCropped(img, 640, 360).toDataURL('image/jpeg', 0.8),
        note: trimNote(img.naturalWidth / img.naturalHeight),
        checked: false,   // the user has looked at the crop
        crop: null,       // Cropper data, to reopen the crop where it was
        shape: '16/9',
        output: null,     // promise of the cropped JPEG; null means crop from the middle
        matte: null,      // null follows matteForAll
        status: 'waiting', error: '',
      });
    } catch {
      URL.revokeObjectURL(url);
      failed.push(file.name);
    }
  }
  if (failed.length) {
    showToast(`This browser can't open ${failed.length === 1 ? failed[0] : failed.length + ' of those files'}. Try JPEG or PNG.`, 'error');
  }
  if (queue.length) go('add');
}

function dropFromQueue(item) {
  URL.revokeObjectURL(item.url);
  queue = queue.filter(i => i !== item);
}

// The pictures stay in the queue; the gallery offers to carry on.
$('leaveAdd').addEventListener('click', () => go('gallery'));
$('resumeAdd').addEventListener('click', () => go('add'));

const needsCheck = item => item.note && !item.checked;

function queueText(item) {
  if (item.status === 'uploading') return ['Sending…', ''];
  if (item.status === 'failed') return [item.error, 'warn'];
  if (!uploading && needsCheck(item)) return [item.note, 'warn'];
  return [item.name, ''];
}

function renderAdd() {
  if (view !== 'add') return;
  const n = queue.length;
  const check = queue.filter(needsCheck).length;
  const failed = queue.filter(i => i.status === 'failed').length;
  $('addTitle').textContent = uploading ? 'Adding to your TV' : `${plural(n, 'picture')} ready to add`;
  $('addNote').textContent = uploading ? 'Keep this page open until it finishes.'
    : failed ? `${plural(failed, 'picture')} may not have reached the TV. Look at your art before you send again.`
    : check ? `This is how ${n === 1 ? 'it' : 'each one'} will look on the TV. ${check === n ? (n === 1 ? 'It loses' : 'All lose') : `${check} ${check === 1 ? 'loses' : 'lose'}`} part of the picture, so check ${check === 1 ? 'that one' : 'those'}.`
    : `This is how ${n === 1 ? 'it' : 'each one'} will look on the TV.`;

  $('queueGrid').replaceChildren(...queue.map(item => {
    const [text, tone] = queueText(item);
    const open = () => openAdjust(item);
    return make('div', { class: 'queue-item' },
      make('button', {
        class: 'art', 'aria-label': `Adjust ${item.name}`, 'data-check': String(!uploading && !!needsCheck(item)),
        'data-state': item.status, disabled: uploading && item.status !== 'uploading', on: { click: open },
      }, make('img', { src: item.thumb, alt: '' })),
      make('div', { class: 'queue-row' },
        make('span', { class: 'queue-text', 'data-tone': tone, text, title: item.name }),
        !uploading && make('span', { class: 'queue-actions' },
          make('button', { class: 'btn btn-icon btn-quiet', 'aria-label': `Adjust ${item.name}`, title: 'Adjust', on: { click: open } }, icon('crop')),
          make('button', {
            class: 'btn btn-icon btn-quiet', 'aria-label': `Leave out ${item.name}`, title: 'Leave out',
            on: { click: () => { dropFromQueue(item); queue.length ? renderAdd() : go('gallery'); } },
          }, icon('x')))));
  }));

  $('matteAllTitle').textContent = n === 1 ? 'Matte' : `Matte for all ${n}`;
  if (n) $('mattePreviewImg').src = queue[0].thumb;
  paintMatte($('mattePreview'), matteForAll);
  renderMattePicker($('matteAll'), matteForAll, id => {
    matteForAll = id;
    queue.forEach(i => { i.matte = null; });
    renderAdd();
  }, uploading);

  $('showAfterLabel').textContent = n === 1 ? 'Show it when done' : 'Show the last one when done';
  $('showAfter').disabled = $('addMore').disabled = $('leaveAdd').disabled = uploading;
  $('sendBtn').hidden = uploading;
  $('sendBtn').textContent = `Add ${n === 1 ? 'it' : n} to TV`;
  $('progress').hidden = !uploading;
  drawIcons();
}

$('showAfter').addEventListener('click', () => setChecked($('showAfter'), !isChecked($('showAfter'))));
$('sendBtn').addEventListener('click', uploadQueue);
$('stopUpload').addEventListener('click', () => {
  stopRequested = true;
  $('stopUpload').disabled = true;
  $('stopUpload').textContent = 'Stopping…';
});
window.addEventListener('beforeunload', e => { if (uploading) e.preventDefault(); });

const toJpeg = canvas => new Promise((resolve, reject) =>
  canvas.toBlob(blob => (blob ? resolve(blob) : reject(new Error('Could not encode'))), 'image/jpeg', 0.95));

const toDataURL = blob => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result);
  reader.onerror = reject;
  reader.readAsDataURL(blob);
});

async function uploadQueue() {
  if (uploading || !queue.length) return;
  uploading = true;
  stopRequested = false;
  $('stopUpload').disabled = false;
  $('stopUpload').textContent = 'Stop after this one';
  const items = [...queue];
  items.forEach(i => { i.status = 'waiting'; i.error = ''; });
  const show = isChecked($('showAfter'));
  let sent = 0, lastId = null, shown = false;

  for (const [i, item] of items.entries()) {
    if (stopRequested) break;
    item.status = 'uploading';
    $('progressLabel').textContent = `Adding ${i + 1} of ${items.length}`;
    $('progressFill').style.width = `${(i + 0.4) / items.length * 100}%`;
    renderAdd();
    let image;
    try {
      const blob = await (item.output || loadImage(item.url).then(img => toJpeg(drawCropped(img, TV_W, TV_H))));
      image = await toDataURL(blob);
    } catch {
      Object.assign(item, { status: 'failed', error: "This picture couldn't be prepared" });
      continue;
    }
    const isLast = i === items.length - 1;
    try {
      const data = await tvPost('/api/upload', {
        image, matte: item.matte ?? matteForAll, show: show && isLast,
      }, UPLOAD_TIMEOUT_MS);
      if (!data.success) throw new Error();
      sent++;
      lastId = data.content_id || lastId;
      shown = show && isLast && !!data.content_id;
      dropFromQueue(item);
    } catch {
      // A transfer that ran out of time may still have arrived.
      Object.assign(item, { status: 'failed', error: "The TV didn't confirm this one" });
    }
  }

  uploading = false;
  if (shown) nowId = lastId;
  if (sent) {
    showToast(`Added ${plural(sent, 'artwork')} to your TV.`);
    loadArtworks();
  }
  if (queue.length) renderAdd(); else go('gallery');
  if (shown) setArtModeState(true);
  // The last picture failed or was skipped, so show the last one that arrived.
  else if (show && lastId) showOnTV(lastId);
}

/* ════════════════════════════════════════
   MATTES
   ════════════════════════════════════════ */
// Approximate, for the preview only: the TV draws the real matte.
const MATTE_COLORS = {
  black: '#1b1b1d', neutral: '#d9d6cf', antique: '#e2d6bf', warm: '#ece3d0', polar: '#eef0ec',
  sand: '#c9b48f', seafoam: '#a9c9bd', sage: '#8f9f86', burgandy: '#5e2430', navy: '#22324c',
  apricot: '#e8b98d', byzantine: '#6d3a6b', lavender: '#b9aed0', redorange: '#c9502f',
  skyblue: '#a5c6dc', turquoise: '#3f9aa0', white: '#f6f6f4',
};
const MATTE_WIDTHS = { modernthin: '2.6%', modernwide: '6.5%', shadowbox: '6%', panoramic: '9% 3%', triptych: '6% 3%' };
const MATTE_NAMES = { modernthin: 'Modern thin', modernwide: 'Modern wide', burgandy: 'Burgundy', redorange: 'Red orange', skyblue: 'Sky blue' };

const matteName = id => MATTE_NAMES[id] || (id.charAt(0).toUpperCase() + id.slice(1)).replace(/_/g, ' ');

/* A matte ID is "<type>_<color>", "<type>" or "none" */
function splitMatte(id) {
  const type = mattes.find(m => id === m.matte_type || id.startsWith(m.matte_type + '_'))?.matte_type;
  return type ? { type, color: id.slice(type.length + 1) } : { type: 'none', color: '' };
}

function paintMatte(el, id) {
  const { type, color } = splitMatte(id);
  el.style.padding = type === 'none' ? '0' : MATTE_WIDTHS[type] || '4.2%';
  el.style.background = type === 'none' ? '' : MATTE_COLORS[color] || MATTE_COLORS.neutral;
}

async function loadMattes() {
  try {
    const data = await tvGet('/api/mattes');
    if (data.success && Array.isArray(data.mattes)) mattes = data.mattes;
  } catch { /* "None" still works */ }
  if (splitMatte(matteForAll).type === 'none') matteForAll = 'none';
  renderAdd();
}

function renderMattePicker(el, selected, pick, disabled = false) {
  const { type, color } = splitMatte(selected);
  const focused = el.contains(document.activeElement) ? document.activeElement.getAttribute('aria-label') : null;
  const types = [{ matte_type: 'none', color: [] }, ...mattes];
  const current = types.find(t => t.matte_type === type);
  const preferred = t => (t.color.includes(color) ? color : t.color.includes('polar') ? 'polar' : t.color[0]);
  el.replaceChildren(
    make('div', { class: 'chips' }, ...types.map(t => make('button', {
      class: 'chip', text: matteName(t.matte_type), 'aria-label': `${matteName(t.matte_type)} matte`,
      'aria-pressed': String(t === current), disabled,
      on: { click: () => pick(t.color.length ? `${t.matte_type}_${preferred(t)}` : t.matte_type) },
    }))),
    current?.color.length ? make('div', { class: 'swatches' }, ...current.color.map(c => {
      const dot = make('span');
      dot.style.background = MATTE_COLORS[c] || '#888';
      return make('button', {
        class: 'swatch', 'aria-label': matteName(c), title: matteName(c),
        'aria-pressed': String(c === color), disabled, on: { click: () => pick(`${type}_${c}`) },
      }, dot);
    })) : null || '');
  if (focused) [...el.querySelectorAll('button')].find(b => b.getAttribute('aria-label') === focused)?.focus();
}

/* ════════════════════════════════════════
   ADJUST ONE PICTURE
   ════════════════════════════════════════ */
let adjusting = null;       // the queue item being cropped
let cropper = null;
let cropChanged = false;
let previewFrame = 0;

const nextToCheck = () => queue.find(i => i !== adjusting && needsCheck(i));

function openAdjust(item) {
  adjusting = item;
  $('adjustName').textContent = item.name;
  $('adjustNext').textContent = nextToCheck() ? 'Next picture' : 'Done';
  go('adjust');
  startCropper(item.crop);
  renderAdjustMatte();
}

function startCropper(data = null) {
  cropper?.destroy();
  cropChanged = false;
  showShape();
  $('cropImage').src = adjusting.url;
  cropper = new Cropper($('cropImage'), {
    aspectRatio: shapeRatio(), data,
    viewMode: 1, dragMode: 'move', autoCropArea: 1, background: false, toggleDragModeOnDblclick: false,
    checkOrientation: false,   // browsers apply EXIF rotation; Cropper's own lookup is blocked by our CSP
    cropend() { cropChanged = true; },
    zoom(e) { if (e.detail.originalEvent) cropChanged = true; },
    crop() {
      cancelAnimationFrame(previewFrame);
      previewFrame = requestAnimationFrame(() => {
        const canvas = cropper?.getCroppedCanvas({ width: 480, height: 270 });
        if (canvas) $('adjustPreview').replaceChildren(canvas);
      });
    },
  });
}

const shapeRatio = () => {
  const [w, h] = adjusting.shape.split('/');
  return w / h;   // NaN for 'free', which is what Cropper wants
};
const showShape = () => $('ratioGroup').querySelectorAll('.chip').forEach(b =>
  b.setAttribute('aria-pressed', String(b.dataset.ratio === adjusting.shape)));

$('ratioGroup').addEventListener('click', e => {
  const btn = e.target.closest('.chip');
  if (!btn || !cropper) return;
  adjusting.shape = btn.dataset.ratio;
  cropChanged = true;
  showShape();
  cropper.setAspectRatio(shapeRatio());
});

function turn(action) {
  if (!cropper) return;
  action(cropper.getData());
  cropChanged = true;
}
$('rotateLeft').addEventListener('click', () => turn(() => cropper.rotate(-90)));
$('rotateRight').addEventListener('click', () => turn(() => cropper.rotate(90)));
$('flipH').addEventListener('click', () => turn(d => cropper.scaleX(-d.scaleX)));
$('flipV').addEventListener('click', () => turn(d => cropper.scaleY(-d.scaleY)));
$('resetCrop').addEventListener('click', () => {
  if (!cropper) return;
  adjusting.shape = '16/9';
  // reset() alone does not undo rotation, so start again
  startCropper();
  cropChanged = true;
});

function renderAdjustMatte() {
  const matte = adjusting.matte ?? matteForAll;
  paintMatte($('adjustPreview'), matte);
  renderMattePicker($('matteOne'), matte, id => { adjusting.matte = id; renderAdjustMatte(); });
}

/* Leave the cropper, keeping the crop if `keep`. */
function closeAdjust(keep) {
  const item = adjusting;
  if (keep && item && cropper) {
    item.crop = cropper.getData();
    item.checked = true;
    item.thumb = cropper.getCroppedCanvas({ width: 640, height: 360 }).toDataURL('image/jpeg', 0.8);
    const full = cropper.getCroppedCanvas({ width: TV_W, height: TV_H, imageSmoothingQuality: 'high' });
    item.output = toJpeg(full);
    item.output.catch(() => {});   // reported when it is sent
  }
  cancelAnimationFrame(previewFrame);
  cropper?.destroy();
  cropper = null;
  adjusting = null;
  cropChanged = false;
}

$('leaveAdjust').addEventListener('click', () => go('add'));
$('adjustNext').addEventListener('click', () => {
  const next = nextToCheck();
  closeAdjust(true);
  if (next) openAdjust(next); else go('add');
});

/* ════════════════════════════════════════
   TV SETTINGS
   Changes go to the TV as they are made. While Art Mode is off they wait here
   instead, because on some TVs any change makes Art Mode turn itself on.
   ════════════════════════════════════════ */
const SAVE_DELAY_MS = 500;
let pending = {};           // setting name -> value not yet on the TV
let tvSettings = {};        // last values read from or saved to the TV
let saving = false;
let saveTimer;
const pendingKey = () => `pendingSettings:${tvIp}`;

const isOn = v => v === true || v === 'true' || v === 'on';
const settingControls = {
  brightness:         { el: $('brightness'), out: $('brightnessVal'), number: true },
  color_temperature:  { el: $('colorTemp'), out: $('colorTempVal'), number: true },
  brightness_sensor:  { el: $('brightnessSensor'), toggle: true },
  display_timer:      { el: $('displayTimer') },
  shuffle:            { el: $('shuffle'), toggle: true },
  motion_timer:       { el: $('motionTimer') },
  motion_sensitivity: { el: $('motionSens') },
};

function showSettings() {
  Object.entries({ ...tvSettings, ...pending }).forEach(([name, value]) => {
    const c = settingControls[name];
    if (!c || value === null || value === undefined) return;
    if (c.toggle) setChecked(c.el, isOn(value)); else c.el.value = value;
    if (c.out) c.out.textContent = name === 'color_temperature' && value > 0 ? `+${value}` : value;
  });
}

Object.entries(settingControls).forEach(([name, c]) => {
  const changed = value => {
    pending[name] = value;
    store.set(pendingKey(), JSON.stringify(pending));
    settingsError('');
    showSettings();
    renderSettingsState();
    clearTimeout(saveTimer);
    saveTimer = setTimeout(savePending, SAVE_DELAY_MS);
  };
  if (c.toggle) c.el.addEventListener('click', () => changed(!isChecked(c.el)));
  else c.el.addEventListener(c.number ? 'input' : 'change', () => changed(c.number ? Number(c.el.value) : c.el.value));
});

function settingsError(msg) {
  $('settingsError').hidden = !msg;
  $('settingsError').textContent = msg;
}

function renderSettingsState() {
  const waiting = Object.keys(pending).length;
  const failed = !$('settingsError').hidden;
  $('artBox').dataset.on = String(artModeOn);
  $('artHead').textContent = artModeOn ? 'Art Mode is on' : 'Art Mode is off';
  $('artNote').textContent = !artModeOn ? 'Changes wait here. Nothing appears on the TV until you turn Art Mode on.'
    : saving ? 'Sending your changes to the TV…'
    : waiting && failed ? 'Some changes have not reached the TV.'
    : 'Changes appear on the TV as you make them.';
  $('applySettings').hidden = !waiting || (artModeOn && !failed);
  $('applySettings').textContent = artModeOn ? 'Try again' : 'Turn on Art Mode with these settings';
  $('discardSettings').hidden = $('applySettings').hidden;
}

$('applySettings').addEventListener('click', () => {
  settingsError('');
  if (artModeOn) savePending(); else switchArtMode(true);
});
$('discardSettings').addEventListener('click', () => {
  pending = {};
  store.set(pendingKey(), null);
  settingsError('');
  showSettings();
  renderSettingsState();
});

async function savePending() {
  clearTimeout(saveTimer);
  if (saving || !tvConnected || !artModeOn || !Object.keys(pending).length) return;
  saving = true;
  renderSettingsState();
  const key = pendingKey();
  const mine = pending;           // replaced when another TV is connected
  const sent = { ...pending };
  let problem;
  try {
    const data = await tvPost('/api/artmode/settings', { settings: sent }, SETTINGS_TIMEOUT_MS);
    if (!data.success) problem = data.error;
  } catch { problem = 'Could not save settings'; }
  saving = false;
  if (!problem) {
    // Keep anything changed again while this was on its way
    Object.keys(sent).forEach(name => { if (mine[name] === sent[name]) delete mine[name]; });
    store.set(key, Object.keys(mine).length ? JSON.stringify(mine) : null);
  }
  if (mine !== pending) return;
  if (problem) settingsError(`${problem}.`);
  else Object.assign(tvSettings, sent);
  renderSettingsState();
  if (!problem) savePending();
}

async function loadSettings() {
  const ip = tvIp;
  let problem;
  try {
    const data = await tvGet('/api/artmode/settings');
    if (ip !== tvIp) return;
    if (data.success) tvSettings = data.settings; else problem = data.error;
  } catch { problem = 'Could not read the settings from your TV'; }
  if (problem) settingsError(`${problem}. Close this and open it again to retry.`);
  showSettings();
  renderSettingsState();
}

$('openSettings').addEventListener('click', () => {
  settingsError('');
  showSettings();
  renderSettingsState();
  $('settingsDrawer').showModal();
  // The TV remote may have changed things since
  refreshNow();
  if (!saving && !(artModeOn && Object.keys(pending).length)) loadSettings();
});
$('closeSettings').addEventListener('click', () => $('settingsDrawer').close());
$('settingsDrawer').addEventListener('click', e => {
  // A click left of the drawer lands on its backdrop
  if (e.target === $('settingsDrawer') && e.clientX < $('settingsDrawer').getBoundingClientRect().left) $('settingsDrawer').close();
});
$('changeTv').addEventListener('click', () => {
  connectStatus('');
  go('connect');
  $('tvIp').select();
});

/* ── Start ── */
drawIcons();
history.replaceState(null, '', location.pathname);   // pictures don't survive a reload
renderSettingsState();
// 'tvIpPrefix' was saved by older versions
$('tvIp').value = store.get('tvIp') || store.get('tvIpPrefix') || '';
if (store.get('tvIp')) connectToTV();
