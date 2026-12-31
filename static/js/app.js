/* ── State ── */
let cropper = null;
let tvConnected = false;
let tvIp = '';
let flipX = 1, flipY = 1;
let _cropObjectUrl = null;   // Bug #7: track so we can revoke on image change
let bulkMode = false;
let bulkQueue = []; // [{file, thumbUrl, name, ratio, status}]

/* ── Boot ── */
document.addEventListener('DOMContentLoaded', () => lucide.createIcons());

/* ── DOM refs ── */
const uploadZone      = document.getElementById('uploadZone');
const uploadPlaceholder = document.getElementById('uploadPlaceholder');
const bulkHint        = document.getElementById('bulkHint');
const cropWrapper     = document.getElementById('cropWrapper');
const cropImage       = document.getElementById('cropImage');
const fileInput       = document.getElementById('fileInput');
const fileInputBulk   = document.getElementById('fileInputBulk');
const browseBtn       = document.getElementById('browseBtn');
const cropControls    = document.getElementById('cropControls');
const ratioGroup      = document.getElementById('ratioGroup');
const bulkModeSwitch  = document.getElementById('bulkModeSwitch');
const bulkQueueEl     = document.getElementById('bulkQueue');
const bulkItemsEl     = document.getElementById('bulkItems');
const bulkCountEl     = document.getElementById('bulkCount');

const tvIpInput    = document.getElementById('tvIp');
const connectBtn   = document.getElementById('connectBtn');
const statusChip   = document.getElementById('statusChip');
const statusDot    = document.getElementById('statusDot');
const statusText   = document.getElementById('statusText');
const pairingAlert = document.getElementById('pairingAlert');

const cardUpload      = document.getElementById('cardUpload');
const uploadBtn       = document.getElementById('uploadBtn');
const uploadBulkBtn   = document.getElementById('uploadBulkBtn');
const uploadBulkLabel = document.getElementById('uploadBulkLabel');
const matteSelect     = document.getElementById('matteSelect');
const resolutionSelect= document.getElementById('resolutionSelect');
const showAfter       = document.getElementById('showAfter');
const progressWrap    = document.getElementById('progressWrap');
const progressFill    = document.getElementById('progressFill');
const progressLabel   = document.getElementById('progressLabel');
const resultSuccess   = document.getElementById('resultSuccess');
const resultSuccessText= document.getElementById('resultSuccessText');
const resultError     = document.getElementById('resultError');
const resultErrorText = document.getElementById('resultErrorText');
const cardArtworks    = document.getElementById('cardArtworks');
const artworksGrid    = document.getElementById('artworksGrid');
const refreshArtworks = document.getElementById('refreshArtworks');
const selectArtworks  = document.getElementById('selectArtworks');
const artworksBar     = document.getElementById('artworksBar');
const artworksCount   = document.getElementById('artworksCount');
const cancelSelect    = document.getElementById('cancelSelect');
const removeArtworks  = document.getElementById('removeArtworks');
const artworksError   = document.getElementById('artworksError');
const removeDialog    = document.getElementById('removeDialog');
const removeTitle     = document.getElementById('removeTitle');
const removeThumbs    = document.getElementById('removeThumbs');
const removeCancel    = document.getElementById('removeCancel');
const removeConfirm   = document.getElementById('removeConfirm');

// Art Mode tab
const amNotConnected  = document.getElementById('amNotConnected');
const amDisplay       = document.getElementById('amDisplay');
const amAppearance    = document.getElementById('amAppearance');
const amMotion        = document.getElementById('amMotion');
const amActions       = document.getElementById('amActions');
const artModeBadge    = document.getElementById('artModeBadge');
const artModeOn2      = document.getElementById('artModeOn2');
const artModeOff2     = document.getElementById('artModeOff2');
const shuffleSwitch   = document.getElementById('shuffleSwitch');
const displayTimer    = document.getElementById('displayTimer');
const brightnessSlider= document.getElementById('brightnessSlider');
const brightnessVal   = document.getElementById('brightnessVal');
const brightnessSnsr  = document.getElementById('brightnessSensorSwitch');
const colorTempSlider = document.getElementById('colorTempSlider');
const colorTempVal    = document.getElementById('colorTempVal');
const motionTimer     = document.getElementById('motionTimer');
const motionSensGroup = document.getElementById('motionSensGroup');
const fetchSettingsBtn= document.getElementById('fetchSettings');
const saveSettingsBtn = document.getElementById('saveSettings');
const amSuccess       = document.getElementById('amSuccess');
const amSuccessText   = document.getElementById('amSuccessText');
const amError         = document.getElementById('amError');
const amErrorText     = document.getElementById('amErrorText');

/* ── Toast ── */
const toastEl = document.getElementById('toast');
let toastTimer;
function showToast(msg, type = 'info') {
  clearTimeout(toastTimer);
  toastEl.textContent = msg;
  toastEl.className = 'toast show ' + type;
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), 3500);
}

/* ── API helper ── */
// Bug #4 fix: previously always sent Content-Type on GET requests, and called
// res.json() unconditionally — which throws on Flask's HTML error pages (413,
// 500).  Now: Content-Type only when sending a body; throw a readable error
// when the response isn't JSON so callers show something meaningful.
// Bug #16 fix: don't send Content-Type header on GET requests (no body).
// Uploads pass UPLOAD_TIMEOUT_MS: the server allows up to 95 s for the D2D transfer.
const UPLOAD_TIMEOUT_MS = 100000;
// Connecting can wait on the TV's pairing prompt: the server allows 90 s for it,
// retries once, and adds up to 35 s of other calls.
const CONNECT_TIMEOUT_MS = 225000;
const PAIRING_HINT_MS = 5000;
// Removing allows 45 s on the server, and can wait for a call already running.
const DELETE_TIMEOUT_MS = 75000;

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
    const ct = res.headers.get('Content-Type') || '';
    if (!ct.includes('application/json')) {
      throw new Error(`Server error (HTTP ${res.status})`);
    }
    return res.json();
  } finally {
    clearTimeout(timer);
  }
}

/* ── Matte helpers (dynamic list from TV) ── */
function formatMatteName(id) {
  // e.g. "modern_white_01" → "Modern White"
  return id
    .replace(/_\d+$/, '')          // strip trailing _01, _02, …
    .replace(/_/g, ' ')
    .replace(/\b\w/g, c => c.toUpperCase());
}

async function loadMattes() {
  if (!tvIp) return;
  try {
    const data = await api(`/api/mattes?ip=${encodeURIComponent(tvIp)}`);
    if (!data.success || !Array.isArray(data.mattes) || !data.mattes.length) return;

    const prev = matteSelect.value;
    matteSelect.innerHTML = '';
    matteSelect.appendChild(new Option('None (full bleed)', 'none'));
    // A matte ID is "<type>_<color>"
    data.mattes.forEach(({ matte_type: type, color: colors }) => {
      if (!colors.length) {
        matteSelect.appendChild(new Option(formatMatteName(type), type));
        return;
      }
      const group = document.createElement('optgroup');
      group.label = formatMatteName(type);
      colors.forEach(c => {
        const label = `${formatMatteName(type)} — ${formatMatteName(c)}`;
        group.appendChild(new Option(label, `${type}_${c}`));
      });
      matteSelect.appendChild(group);
    });
    // Restore previous selection if still valid
    if ([...matteSelect.options].some(o => o.value === prev)) matteSelect.value = prev;
  } catch {
    // Non-fatal — keep existing options
  }
}

/* ── Ratio helper ── */
function getSelectedRatio() {
  const active = ratioGroup.querySelector('.btn-ratio.active');
  const r = parseFloat(active?.dataset?.ratio ?? '1.7778');
  return isNaN(r) ? 16 / 9 : r;
}

/* ════════════════════════════════════════
   BULK MODE
   ════════════════════════════════════════ */
bulkModeSwitch.addEventListener('click', () => {
  bulkMode = !bulkMode;
  bulkModeSwitch.setAttribute('aria-checked', bulkMode ? 'true' : 'false');
  applyBulkModeUI();
});

function applyBulkModeUI() {
  if (bulkMode) {
    if (cropper) { cropper.destroy(); cropper = null; }
    cropWrapper.style.display = 'none';
    cropControls.style.display = 'none';
    uploadPlaceholder.style.display = 'flex';
    uploadZone.style.cursor = 'pointer';
    bulkHint.style.display = 'block';
    bulkQueueEl.style.display = bulkQueue.length ? 'flex' : 'none';
    uploadBtn.style.display = 'none';
    if (tvConnected) uploadBulkBtn.style.display = 'flex';
  } else {
    bulkHint.style.display = 'none';
    bulkQueueEl.style.display = 'none';
    uploadBulkBtn.style.display = 'none';
    if (tvConnected) uploadBtn.style.display = 'flex';
  }
}

/* ── File input / drag-drop ── */
browseBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  bulkMode ? fileInputBulk.click() : fileInput.click();
});

uploadZone.addEventListener('click', () => {
  if (bulkMode && uploadPlaceholder.style.display !== 'none') fileInputBulk.click();
  else if (!bulkMode && (!cropWrapper.style.display || cropWrapper.style.display === 'none')) fileInput.click();
});

fileInput.addEventListener('change', (e) => {
  if (e.target.files[0]) loadFile(e.target.files[0]);
});

fileInputBulk.addEventListener('change', (e) => {
  if (e.target.files.length) addToBulkQueue([...e.target.files]);
  e.target.value = '';
});

document.getElementById('addMoreBtn').addEventListener('click', () => fileInputBulk.click());

document.getElementById('clearQueueBtn').addEventListener('click', () => {
  bulkQueue = [];
  renderBulkQueue();
});

uploadZone.addEventListener('dragover', (e) => {
  e.preventDefault();
  uploadZone.classList.add('drag-over');
});
uploadZone.addEventListener('dragleave', () => uploadZone.classList.remove('drag-over'));
uploadZone.addEventListener('drop', (e) => {
  e.preventDefault();
  uploadZone.classList.remove('drag-over');
  const files = [...e.dataTransfer.files].filter(f => f.type.startsWith('image/'));
  if (!files.length) { showToast('Please drop image files.', 'error'); return; }
  bulkMode ? addToBulkQueue(files) : loadFile(files[0]);
});

/* ── Single mode: load & crop ── */
function loadFile(file) {
  // Bug #7 fix: revoke the previous object URL before creating a new one to
  // avoid a URL leak on each image load.
  if (_cropObjectUrl) { URL.revokeObjectURL(_cropObjectUrl); }
  _cropObjectUrl = URL.createObjectURL(file);
  cropImage.src = _cropObjectUrl;
  uploadPlaceholder.style.display = 'none';
  cropWrapper.style.display = 'block';
  uploadZone.style.cursor = 'default';
  cropControls.style.display = 'flex';
  initCropper();
}

function initCropper() {
  if (cropper) { cropper.destroy(); cropper = null; }
  flipX = 1; flipY = 1;
  cropper = new Cropper(cropImage, {
    aspectRatio: getSelectedRatio(),
    viewMode: 1, dragMode: 'move', autoCropArea: 1,
    restore: false, guides: true, center: true,
    highlight: true, cropBoxMovable: true, cropBoxResizable: true,
    toggleDragModeOnDblclick: false, background: false,
    checkOrientation: false,   // browsers apply EXIF rotation; Cropper's own lookup is blocked by our CSP
  });
}

/* ── Ratio & tool buttons ── */
ratioGroup.addEventListener('click', (e) => {
  const btn = e.target.closest('.btn-ratio');
  if (!btn) return;
  ratioGroup.querySelectorAll('.btn-ratio').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  if (cropper) {
    const r = parseFloat(btn.dataset.ratio);
    cropper.setAspectRatio(isNaN(r) ? NaN : r);
  }
});

document.getElementById('rotateLeft').addEventListener('click',  () => cropper && cropper.rotate(-90));
document.getElementById('rotateRight').addEventListener('click', () => cropper && cropper.rotate(90));
document.getElementById('flipH').addEventListener('click', () => {
  if (!cropper) return;
  flipX *= -1;
  cropper.scaleX(flipX);
});
document.getElementById('flipV').addEventListener('click', () => {
  if (!cropper) return;
  flipY *= -1;
  cropper.scaleY(flipY);
});
document.getElementById('resetCrop').addEventListener('click', () => {
  if (!cropper) return;
  flipX = 1; flipY = 1;
  // replace() re-renders from the original src, resetting rotation, flip, and crop box.
  // reset() alone does not restore rotation applied via rotate().
  cropper.replace(cropImage.src);
});
document.getElementById('changeImage').addEventListener('click', () => {
  if (cropper) { cropper.destroy(); cropper = null; }
  // Bug #7 fix: revoke the object URL when the user navigates away from the image.
  if (_cropObjectUrl) { URL.revokeObjectURL(_cropObjectUrl); _cropObjectUrl = null; }
  cropWrapper.style.display = 'none';
  uploadPlaceholder.style.display = 'flex';
  cropControls.style.display = 'none';
  uploadZone.style.cursor = 'pointer';
  cropImage.src = '';
  fileInput.value = '';
});

/* ════════════════════════════════════════
   BULK QUEUE
   ════════════════════════════════════════ */
async function addToBulkQueue(files) {
  const ratio = getSelectedRatio();
  for (const file of files) {
    const thumbUrl = await generateThumb(file, ratio);
    bulkQueue.push({ file, thumbUrl, name: file.name, ratio, status: 'pending' });
  }
  renderBulkQueue();
  if (bulkQueue.length) bulkQueueEl.style.display = 'flex';
  updateBulkLabel();
}

function renderBulkQueue() {
  bulkItemsEl.innerHTML = '';
  if (!bulkQueue.length) {
    bulkQueueEl.style.display = 'none';
    updateBulkLabel();
    return;
  }
  // Bug #2 fix: was using el.innerHTML with item.name (a filesystem filename)
  // and item.thumbUrl unsanitised, enabling XSS via a crafted filename.
  // Now built entirely with DOM methods — textContent for all user-sourced strings.
  bulkQueue.forEach((item, i) => {
    const statusIcon = { pending: 'circle', uploading: 'loader', done: 'check-circle', error: 'alert-circle' }[item.status] || 'circle';

    const el = document.createElement('div');
    el.className = 'bulk-item';

    // Thumbnail (src is a data: URL we generated — safe to set via attribute)
    const img = document.createElement('img');
    img.className = 'bulk-thumb';
    img.src = item.thumbUrl;
    img.alt = '';

    // Name + status info
    const info = document.createElement('div');
    info.className = 'bulk-item-info';

    const nameSpan = document.createElement('span');
    nameSpan.className = 'bulk-item-name';
    nameSpan.textContent = item.name;   // textContent — safe for any filename

    const statusSpan = document.createElement('span');
    statusSpan.className = `bulk-item-status bulk-item-status--${item.status}`;
    const statusIconEl = document.createElement('i');
    statusIconEl.setAttribute('data-lucide', statusIcon);
    const statusLabel = document.createElement('span');
    statusLabel.textContent = item.status.charAt(0).toUpperCase() + item.status.slice(1);
    statusSpan.appendChild(statusIconEl);
    statusSpan.appendChild(statusLabel);

    info.appendChild(nameSpan);
    info.appendChild(statusSpan);

    // Remove button
    const removeBtn = document.createElement('button');
    removeBtn.className = 'btn-icon bulk-item-remove';
    removeBtn.title = 'Remove';
    removeBtn.setAttribute('aria-label', `Remove ${item.name}`);
    const removeIcon = document.createElement('i');
    removeIcon.setAttribute('data-lucide', 'x');
    removeBtn.appendChild(removeIcon);
    removeBtn.addEventListener('click', () => {
      bulkQueue.splice(i, 1);
      renderBulkQueue();
    });

    el.appendChild(img);
    el.appendChild(info);
    el.appendChild(removeBtn);
    bulkItemsEl.appendChild(el);
  });
  lucide.createIcons();
  updateBulkLabel();
}

function updateBulkLabel() {
  const n = bulkQueue.length;
  bulkCountEl.textContent = `${n} image${n !== 1 ? 's' : ''}`;
  uploadBulkLabel.textContent = `Upload ${n} Image${n !== 1 ? 's' : ''} to Frame TV`;
}

async function generateThumb(file, ratio) {
  return new Promise(resolve => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      const H = 50, W = Math.round(H * ratio);
      const c = document.createElement('canvas');
      c.width = W; c.height = H;
      const ctx = c.getContext('2d');
      const srcAR = img.width / img.height;
      let sx, sy, sw, sh;
      if (srcAR > ratio) { sh = img.height; sw = sh * ratio; sx = (img.width - sw) / 2; sy = 0; }
      else               { sw = img.width;  sh = sw / ratio; sx = 0; sy = (img.height - sh) / 2; }
      ctx.drawImage(img, sx, sy, sw, sh, 0, 0, W, H);
      URL.revokeObjectURL(url);
      resolve(c.toDataURL('image/jpeg', 0.7));
    };
    img.onerror = () => { URL.revokeObjectURL(url); resolve(''); };
    img.src = url;
  });
}

// Crops to `ratio` and scales to the largest size that fits maxW × maxH, the same
// output size Cropper.js gives a single upload.
async function autoCropToDataURL(file, ratio, maxW, maxH) {
  const w = Math.round(Math.min(maxW, maxH * ratio));
  const h = Math.round(Math.min(maxH, maxW / ratio));
  return new Promise(resolve => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      const ctx = c.getContext('2d');
      const srcAR = img.width / img.height;
      let sx, sy, sw, sh;
      if (srcAR > ratio) { sh = img.height; sw = sh * ratio; sx = (img.width - sw) / 2; sy = 0; }
      else               { sw = img.width;  sh = sw / ratio; sx = 0; sy = (img.height - sh) / 2; }
      ctx.drawImage(img, sx, sy, sw, sh, 0, 0, w, h);
      URL.revokeObjectURL(url);
      resolve(c.toDataURL('image/jpeg', 0.95));
    };
    img.onerror = () => { URL.revokeObjectURL(url); resolve(null); };
    img.src = url;
  });
}

/* ── Bulk upload ── */
uploadBulkBtn.addEventListener('click', uploadBulk);

async function uploadBulk() {
  if (!tvConnected) { showToast('Connect to the TV first.', 'error'); return; }
  if (!bulkQueue.length) { showToast('Add images to the queue first.', 'error'); return; }

  const matte = matteSelect.value;
  const show  = showAfter.checked;
  const [w, h] = resolutionSelect.value.split(',').map(Number);

  uploadBulkBtn.disabled = true;
  let successCount = 0;

  // Bug #9 fix: previously compared loop index to bulkQueue.length - 1, which
  // broke in two ways: (a) if the last item was already 'done' it was skipped
  // so show was never true for any upload; (b) if the last item failed, nothing
  // was displayed even though earlier items succeeded.
  // Fix: compute the index of the last *pending* item before the loop starts.
  const lastPendingIdx = bulkQueue.reduce(
    (last, item, i) => item.status !== 'done' ? i : last, -1);

  for (let i = 0; i < bulkQueue.length; i++) {
    const item = bulkQueue[i];
    if (item.status === 'done') continue;
    item.status = 'uploading';
    renderBulkQueue();

    const dataURL = await autoCropToDataURL(item.file, item.ratio, w, h);
    if (!dataURL) { item.status = 'error'; renderBulkQueue(); continue; }

    try {
      // Only display on TV for the last pending item (not the last index of the
      // full queue, which may have already-done items after it).
      const data = await api('/api/upload', 'POST', {
        ip: tvIp, image: dataURL, matte,
        show: show && i === lastPendingIdx,
      }, UPLOAD_TIMEOUT_MS);
      item.status = data.success ? 'done' : 'error';
      if (data.success) successCount++;
    } catch { item.status = 'error'; }
    renderBulkQueue();
  }

  uploadBulkBtn.disabled = false;
  const all = bulkQueue.length;
  showToast(`${successCount} of ${all} image${all !== 1 ? 's' : ''} uploaded.`,
    successCount === all ? 'success' : 'error');
  if (successCount) loadArtworks();
}

/* ════════════════════════════════════════
   TABS
   ════════════════════════════════════════ */
document.getElementById('mainTabs').addEventListener('click', (e) => {
  const btn = e.target.closest('.tab-trigger');
  if (!btn) return;
  // Bug #15 fix: sync aria-selected so screen readers announce which tab is active.
  document.querySelectorAll('.tab-trigger').forEach(b => {
    b.classList.remove('active');
    b.setAttribute('aria-selected', 'false');
  });
  document.querySelectorAll('.tab-content').forEach(p => p.style.display = 'none');
  btn.classList.add('active');
  btn.setAttribute('aria-selected', 'true');
  const panel = document.getElementById('panel-' + btn.dataset.tab);
  if (panel) panel.style.display = 'flex';
  if (btn.dataset.tab === 'artmode' && !tvConnected) {
    amNotConnected.style.display = 'block';
  }
});

/* ════════════════════════════════════════
   TV CONNECTION
   ════════════════════════════════════════ */
connectBtn.addEventListener('click', connectToTV);
tvIpInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') connectToTV(); });

// Restore the last address used. 'tvIpPrefix' was saved by older versions.
try {
  const saved = localStorage.getItem('tvIp') || localStorage.getItem('tvIpPrefix');
  if (saved) tvIpInput.value = saved;
} catch (_) {}

async function connectToTV() {
  const ip = tvIpInput.value.trim();
  if (!ip || ip.endsWith('.')) { showToast('Enter the full TV IP address first.', 'error'); return; }
  try { localStorage.setItem('tvIp', ip); } catch (_) {}
  // Bug #13 fix: don't update tvIp until the connection succeeds — a failed
  // reconnect attempt was leaving tvIp pointing at the new (unreachable) IP.
  setConnectingState();

  const hintTimer = setTimeout(() => {
    statusText.textContent = 'Waiting for the TV… If it shows a connection request, accept it.';
  }, PAIRING_HINT_MS);

  let data;
  try { data = await api('/api/connect', 'POST', { ip }, CONNECT_TIMEOUT_MS); }
  catch (err) {
    setErrorState(err.name === 'AbortError'
      ? 'The TV did not answer in time. Check it is on, then retry.'
      : 'Network error — is the app server running?');
    return;
  } finally { clearTimeout(hintTimer); }

  if (!data.success) {
    // Bug #8 fix: server now returns data.pairing = true for auth/pairing failures
    // instead of relying on client-side regex that matched "connect" in generic errors.
    pairingAlert.style.display = data.pairing ? 'block' : 'none';
    setErrorState(data.pairing
      ? 'Check your TV for a pairing dialog, then retry.'
      : (data.error || 'Connection failed'));
    return;
  }

  pairingAlert.style.display = 'none';
  setConnectedState(data, ip);
}

function setConnectingState() {
  connectBtn.disabled = true;
  connectBtn.textContent = 'Connecting…';
  statusChip.style.display = 'flex';
  statusDot.className = 'status-dot connecting';
  statusText.textContent = 'Connecting…';
}

function setConnectedState(data, ip) {
  tvIp = ip;   // Bug #13 fix: only set tvIp on confirmed success
  tvConnected = true;
  connectBtn.disabled = false;
  connectBtn.textContent = 'Reconnect';
  statusDot.className = 'status-dot connected';
  statusText.textContent = `Connected${data.art_supported ? ' — Art Mode supported' : ''}`;

  if (data.art_supported) {
    cardUpload.style.display = 'block';
    cardArtworks.style.display = 'block';
    // Art Mode tab
    amNotConnected.style.display = 'none';
    amDisplay.style.display = 'block';
    amAppearance.style.display = 'block';
    amMotion.style.display = 'block';
    amActions.style.display = 'block';
    if (data.artmode) {
      artModeBadge.textContent = data.artmode === 'on' ? 'On' : 'Off';
      artModeBadge.className = 'artmode-badge artmode-badge--' + data.artmode;
    }
    touchedSettings.clear();
    loadSettings();
    loadMattes();
    loadArtworks();
  }

  // Show correct send button based on current mode
  uploadBtn.style.display = bulkMode ? 'none' : 'flex';
  uploadBulkBtn.style.display = bulkMode ? 'flex' : 'none';

  showToast('Connected to Frame TV!', 'success');
}

function setErrorState(msg) {
  tvConnected = false;
  connectBtn.disabled = false;
  connectBtn.textContent = 'Connect';
  statusDot.className = 'status-dot disconnected';
  statusText.textContent = msg;
  showToast(msg, 'error');
  // Bug #14 fix: hide TV-dependent UI so the user knows they need to reconnect.
  // Previously these cards stayed visible after a failed reconnect attempt.
  cardUpload.style.display    = 'none';
  cardArtworks.style.display  = 'none';
  uploadBtn.style.display     = 'none';
  uploadBulkBtn.style.display = 'none';
  amNotConnected.style.display = 'block';
  amDisplay.style.display     = 'none';
  amAppearance.style.display  = 'none';
  amMotion.style.display      = 'none';
  amActions.style.display     = 'none';
}

/* ════════════════════════════════════════
   ART MODE TAB
   ════════════════════════════════════════ */

/* On / Off */
artModeOn2.addEventListener('click', () => setArtMode('on'));
artModeOff2.addEventListener('click', () => setArtMode('off'));

async function setArtMode(mode) {
  if (!tvConnected) { showToast('Connect to the TV first.', 'error'); return; }
  try {
    const data = await api('/api/artmode', 'POST', { ip: tvIp, mode });
    if (data.success) {
      artModeBadge.textContent = mode === 'on' ? 'On' : 'Off';
      artModeBadge.className = 'artmode-badge artmode-badge--' + mode;
      showToast(`Art Mode ${mode === 'on' ? 'enabled' : 'disabled'}.`, 'success');
    } else {
      showToast(data.error || 'Failed to change Art Mode.', 'error');
    }
  } catch { showToast('Request failed.', 'error'); }
}

/* Settings the user changed since the last load or save. Save sends only these,
   so it can never overwrite a TV setting with this page's defaults. */
const touchedSettings = new Set();

/* Shuffle switch */
shuffleSwitch.addEventListener('click', () => {
  const on = shuffleSwitch.getAttribute('aria-checked') !== 'true';
  shuffleSwitch.setAttribute('aria-checked', on ? 'true' : 'false');
  touchedSettings.add('shuffle');
});

displayTimer.addEventListener('change', () => touchedSettings.add('display_timer'));
motionTimer.addEventListener('change', () => touchedSettings.add('motion_timer'));

/* Brightness slider */
brightnessSlider.addEventListener('input', () => {
  brightnessVal.textContent = brightnessSlider.value;
  touchedSettings.add('brightness');
});

/* Color temperature */
colorTempSlider.addEventListener('input', () => {
  colorTempVal.textContent = colorTempSlider.value;
  touchedSettings.add('color_temperature');
});

/* Auto brightness sensor switch */
brightnessSnsr.addEventListener('click', () => {
  const on = brightnessSnsr.getAttribute('aria-checked') !== 'true';
  brightnessSnsr.setAttribute('aria-checked', on ? 'true' : 'false');
  touchedSettings.add('brightness_sensor');
});

/* Motion sensitivity */
motionSensGroup.addEventListener('click', (e) => {
  const btn = e.target.closest('.btn-ratio');
  if (!btn) return;
  selectMotionSensitivity(btn.dataset.sens);
  touchedSettings.add('motion_sensitivity');
});

function selectMotionSensitivity(value) {
  motionSensGroup.querySelectorAll('.btn-ratio').forEach(b =>
    b.classList.toggle('active', b.dataset.sens === String(value)));
}

const isOn = v => v === true || v === 'true' || v === 'on';

// How to show each TV setting on the page
const settingControls = {
  brightness:         v => { brightnessSlider.value = v; brightnessVal.textContent = v; },
  color_temperature:  v => { colorTempSlider.value = v; colorTempVal.textContent = v; },
  shuffle:            v => shuffleSwitch.setAttribute('aria-checked', String(isOn(v))),
  display_timer:      v => { displayTimer.value = v; },
  motion_timer:       v => { motionTimer.value = v; },
  motion_sensitivity: v => selectMotionSensitivity(v),
  brightness_sensor:  v => brightnessSnsr.setAttribute('aria-checked', String(isOn(v))),
};

/* Read the TV's settings into the page. Returns an error message, or null. */
async function loadSettings() {
  try {
    const data = await api(`/api/artmode/settings?ip=${encodeURIComponent(tvIp)}`);
    if (!data.success) return data.error || 'Could not fetch settings.';
    Object.entries(settingControls).forEach(([name, show]) => {
      const value = data.settings[name];
      // Leave anything the user changed while this was loading
      if (value !== undefined && value !== null && !touchedSettings.has(name)) show(value);
    });
    return null;
  } catch { return 'Request failed.'; }
}

/* Fetch settings from TV */
fetchSettingsBtn.addEventListener('click', async () => {
  if (!tvConnected) { showToast('Connect to the TV first.', 'error'); return; }
  amSuccess.style.display = 'none';
  amError.style.display = 'none';
  fetchSettingsBtn.disabled = true;
  fetchSettingsBtn.innerHTML = '<i data-lucide="loader-2"></i> Fetching…';
  lucide.createIcons();

  touchedSettings.clear();
  const error = await loadSettings();

  fetchSettingsBtn.disabled = false;
  fetchSettingsBtn.innerHTML = '<i data-lucide="download"></i> Fetch from TV';
  lucide.createIcons();
  if (error) {
    amErrorText.textContent = error;
    amError.style.display = 'flex';
    return;
  }
  amSuccessText.textContent = 'Settings loaded from TV.';
  amSuccess.style.display = 'flex';
  setTimeout(() => amSuccess.style.display = 'none', 3000);
});

/* Save settings to TV */
saveSettingsBtn.addEventListener('click', async () => {
  if (!tvConnected) { showToast('Connect to the TV first.', 'error'); return; }
  amSuccess.style.display = 'none';
  amError.style.display = 'none';
  if (!touchedSettings.size) { showToast('No changes to save.'); return; }
  saveSettingsBtn.disabled = true;

  const current = {
    brightness:         parseInt(brightnessSlider.value),
    shuffle:            shuffleSwitch.getAttribute('aria-checked') === 'true',
    display_timer:      displayTimer.value,
    color_temperature:  parseInt(colorTempSlider.value),
    motion_timer:       motionTimer.value,
    motion_sensitivity: motionSensGroup.querySelector('.btn-ratio.active')?.dataset?.sens ?? '2',
    brightness_sensor:  brightnessSnsr.getAttribute('aria-checked') === 'true',
  };
  const sent = [...touchedSettings];
  const settings = Object.fromEntries(sent.map(name => [name, current[name]]));
  touchedSettings.clear();   // edits made while saving count as new changes
  const markUnsaved = () => sent.forEach(name => touchedSettings.add(name));

  try {
    const data = await api('/api/artmode/settings', 'POST', { ip: tvIp, settings });
    saveSettingsBtn.disabled = false;
    if (data.success) {
      amSuccessText.textContent = 'Settings saved to TV.';
      amSuccess.style.display = 'flex';
      showToast('Art Mode settings saved!', 'success');
      setTimeout(() => amSuccess.style.display = 'none', 3000);
    } else {
      markUnsaved();
      amErrorText.textContent = data.error || 'Could not save settings.';
      amError.style.display = 'flex';
    }
  } catch {
    markUnsaved();
    saveSettingsBtn.disabled = false;
    amErrorText.textContent = 'Request failed.';
    amError.style.display = 'flex';
  }
});

/* ════════════════════════════════════════
   UPLOAD (single mode)
   ════════════════════════════════════════ */
uploadBtn.addEventListener('click', uploadToTV);

async function uploadToTV() {
  if (!tvConnected) { showToast('Connect to the TV first.', 'error'); return; }
  if (!cropper)     { showToast('Load and crop an image first.', 'error'); return; }

  resultSuccess.style.display = 'none';
  resultError.style.display   = 'none';

  const [w, h] = resolutionSelect.value.split(',').map(Number);
  const matte  = matteSelect.value;
  const show   = showAfter.checked;

  showProgress(true);
  setProgress(10, 'Rendering cropped image…');
  uploadBtn.disabled = true;

  let dataURL;
  try {
    const canvas = cropper.getCroppedCanvas({ width: w, height: h, imageSmoothingEnabled: true, imageSmoothingQuality: 'high' });
    setProgress(30, 'Encoding JPEG…');
    dataURL = canvas.toDataURL('image/jpeg', 0.95);
  } catch (e) {
    showProgress(false); uploadBtn.disabled = false;
    showResult('error', 'Failed to render image: ' + e.message); return;
  }

  setProgress(55, 'Uploading to Frame TV… (this may take 20–40 s)');
  let data;
  try {
    data = await api('/api/upload', 'POST', { ip: tvIp, image: dataURL, matte, show }, UPLOAD_TIMEOUT_MS);
  } catch (e) {
    showProgress(false); uploadBtn.disabled = false;
    showResult('error', 'Network error: ' + e.message); return;
  }

  setProgress(100, 'Done!');
  uploadBtn.disabled = false;

  if (data.success) {
    showResult('success', `Uploaded!${data.content_id ? ' ID: ' + data.content_id : ''}${show ? ' Displaying on TV.' : ''}`);
    showToast('Artwork sent to Frame TV!', 'success');
    setTimeout(() => showProgress(false), 1200);
    loadArtworks();
  } else {
    showResult('error', data.error || 'Upload failed.');
    showToast('Upload failed.', 'error');
    setTimeout(() => showProgress(false), 800);
  }
}

function showProgress(v) { progressWrap.style.display = v ? 'block' : 'none'; }
function setProgress(pct, label) { progressFill.style.width = pct + '%'; progressLabel.textContent = label; }
function showResult(type, msg) {
  resultSuccess.style.display = 'none';
  resultError.style.display   = 'none';
  if (type === 'success') { resultSuccessText.textContent = msg; resultSuccess.style.display = 'flex'; }
  else                    { resultErrorText.textContent   = msg; resultError.style.display   = 'flex'; }
}

/* ════════════════════════════════════════
   MY ARTWORKS
   ════════════════════════════════════════ */
refreshArtworks.addEventListener('click', () => {
  artworksError.hidden = true;
  loadArtworks();
});

/* Thumbnails load as artworks scroll into view. Batches are small because the
   TV handles one request at a time, so a long batch would block a tap. */
const THUMB_BATCH = 4;
let thumbObserver = null;

function watchThumbnails() {
  if (thumbObserver) thumbObserver.disconnect();
  const queue = [];
  let loading = false;
  const observer = new IntersectionObserver(entries => {
    entries.filter(e => e.isIntersecting).forEach(e => {
      observer.unobserve(e.target);
      queue.push(e.target);
    });
    loadNext();
  }, { rootMargin: '200px' });
  thumbObserver = observer;

  async function loadNext() {
    if (loading) return;
    loading = true;
    // Stop when the list was reloaded or the TV disconnected
    while (queue.length && observer === thumbObserver && tvConnected) {
      const batch = queue.splice(0, THUMB_BATCH).filter(el => el.isConnected);
      if (!batch.length) continue;   // removed from the TV while waiting
      const ids = batch.map(el => el.dataset.artId).join(',');
      try {
        const data = await api(
          `/api/artworks/thumbnails?ip=${encodeURIComponent(tvIp)}&ids=${encodeURIComponent(ids)}`
        );
        batch.forEach(el => showThumbnail(el, data.thumbnails?.[el.dataset.artId]));
      } catch { /* thumbnails are optional; keep the placeholder icon */ }
    }
    loading = false;
  }

  artworksGrid.querySelectorAll('.artwork-item').forEach(el => {
    if (el.dataset.artId) observer.observe(el);
  });
}

function showThumbnail(el, url) {
  if (!url) return;
  const img = document.createElement('img');
  img.src = url;
  img.alt = '';
  img.style.cssText = 'width:100%;height:100%;object-fit:cover;border-radius:3px;';
  el.querySelector('.artwork-thumb').replaceChildren(img);
}

async function loadArtworks() {
  if (!tvConnected) return;
  setSelectMode(false);
  artworksGrid.innerHTML = '<span class="muted">Loading…</span>';
  try {
    const data = await api(`/api/artworks?ip=${encodeURIComponent(tvIp)}`);
    if (!data.success) {
      // Bug #3 fix: was injecting data.error into innerHTML — use textContent.
      const errSpan = document.createElement('span');
      errSpan.className = 'muted';
      errSpan.textContent = data.error || 'Error loading artworks.';
      artworksGrid.innerHTML = '';
      artworksGrid.appendChild(errSpan);
      return;
    }
    // The TV lists an artwork once per category it is in; show each one once.
    const seen = new Set();
    const list = (data.artworks || []).filter(({ content_id: id }) =>
      !id || (!seen.has(id) && seen.add(id)));
    if (!list.length) { artworksGrid.innerHTML = '<span class="muted">No uploaded artworks found.</span>'; return; }
    artworksGrid.innerHTML = '';
    list.forEach(item => {
      const id = item.content_id || item.id || '';
      const div = document.createElement('div');
      div.className = 'artwork-item';
      div.dataset.artId = id;
      // Use textContent / setAttribute — never innerHTML — with TV-sourced data
      div.setAttribute('title', `ID: ${id}\nClick to display on TV`);

      const thumb = document.createElement('div');
      thumb.className = 'artwork-thumb';
      const icon = document.createElement('i');
      icon.setAttribute('data-lucide', 'image');
      thumb.appendChild(icon);

      const label = document.createElement('span');
      label.textContent = id.slice(-8) || 'art';

      div.appendChild(thumb);
      div.appendChild(label);
      div.addEventListener('click', () => selecting ? toggleSelected(id) : selectArtwork(id));
      div.addEventListener('keydown', e => {
        if (selecting && (e.key === ' ' || e.key === 'Enter')) {
          e.preventDefault();
          toggleSelected(id);
        }
      });
      artworksGrid.appendChild(div);
    });
    lucide.createIcons();

    watchThumbnails();
  } catch { artworksGrid.innerHTML = '<span class="muted">Failed to load.</span>'; }
}

// The TV can miss a display request that comes too soon after another, so send one
// at a time. If the user picks several, only the latest is sent next.
// The server may wait, time out and retry once: allow for both attempts.
const SELECT_TIMEOUT_MS = 40000;
let showingArtwork = false;
let nextArtwork = null;

async function selectArtwork(contentId) {
  if (!tvConnected) return;
  nextArtwork = contentId;
  showToast('Sending artwork to the TV…');
  if (showingArtwork) return;
  showingArtwork = true;
  while (nextArtwork && tvConnected) {
    const id = nextArtwork;
    nextArtwork = null;
    let message = 'Displaying artwork on TV.', type = 'success';
    try {
      const data = await api('/api/select', 'POST', { ip: tvIp, content_id: id }, SELECT_TIMEOUT_MS);
      if (!data.success) { message = data.error || 'Could not select artwork.'; type = 'error'; }
    } catch { message = 'Request failed.'; type = 'error'; }
    if (!nextArtwork) showToast(message, type);
  }
  nextArtwork = null;
  showingArtwork = false;
}

/* ── Removing artworks ── */
let selecting = false;
let removing = false;
const selectedIds = new Set();

const plural = n => `${n} artwork${n === 1 ? '' : 's'}`;
// Samsung's own art has "SAM-" IDs; only the user's uploads can be removed here.
const canRemove = el => !el.dataset.artId.startsWith('SAM-');
const artworkTiles = () => [...artworksGrid.querySelectorAll('.artwork-item')].filter(el => el.dataset.artId);

function setSelectMode(on) {
  selecting = on;
  selectedIds.clear();
  if (!on && removeDialog.open) removeDialog.close();
  artworksBar.hidden = !on;
  selectArtworks.hidden = on;
  artworkTiles().forEach(el => {
    el.classList.toggle('artwork-item--locked', on && !canRemove(el));
    if (on && canRemove(el)) {
      el.setAttribute('role', 'checkbox');
      el.setAttribute('aria-label', `Artwork ${el.dataset.artId}`);
      el.tabIndex = 0;
    } else {
      ['role', 'aria-label', 'aria-checked', 'tabindex'].forEach(a => el.removeAttribute(a));
    }
  });
  showSelection();
}

function showSelection() {
  const n = selectedIds.size;
  artworksCount.textContent = removing ? `Removing ${plural(n)}…`
    : n ? `${n} selected` : 'Click the artworks to remove';
  removeArtworks.disabled = removing || !n;
  cancelSelect.disabled = refreshArtworks.disabled = removing;
  if (selecting) artworkTiles().filter(canRemove).forEach(el =>
    el.setAttribute('aria-checked', String(selectedIds.has(el.dataset.artId))));
}

function toggleSelected(id) {
  if (removing || !id) return;
  if (id.startsWith('SAM-')) { showToast("This is Samsung's art, so it can't be removed here."); return; }
  if (!selectedIds.delete(id)) selectedIds.add(id);
  showSelection();
}

selectArtworks.addEventListener('click', () => {
  if (!artworkTiles().some(canRemove)) { showToast('There are no uploaded artworks to remove.'); return; }
  artworksError.hidden = true;
  setSelectMode(true);
});
cancelSelect.addEventListener('click', () => setSelectMode(false));

removeArtworks.addEventListener('click', () => {
  removeTitle.textContent = `Remove ${plural(selectedIds.size)} from your TV?`;
  removeThumbs.replaceChildren(...[...selectedIds].map(id =>
    artworkTiles().find(el => el.dataset.artId === id).querySelector('.artwork-thumb').cloneNode(true)));
  removeDialog.showModal();
});
removeCancel.addEventListener('click', () => removeDialog.close());
removeConfirm.addEventListener('click', () => {
  removeDialog.close();
  removeSelected();
});

async function removeSelected() {
  if (removing || !selectedIds.size) return;
  const ids = [...selectedIds];
  removing = true;
  showSelection();
  let data;
  try {
    data = await api('/api/artworks/delete', 'POST', { ip: tvIp, content_ids: ids }, DELETE_TIMEOUT_MS);
  } catch { data = { success: false, error: 'Could not confirm the removal with the TV' }; }
  removing = false;
  setSelectMode(false);

  if (!data.success) {
    showArtworksError(`${data.error}. Some artworks may already be gone, so the list was refreshed.`);
    loadArtworks();
    return;
  }
  artworkTiles().filter(el => data.deleted.includes(el.dataset.artId)).forEach(el => el.remove());
  if (!artworksGrid.children.length) {
    artworksGrid.innerHTML = '<span class="muted">No uploaded artworks found.</span>';
  }
  if (data.deleted.length) showToast(`Removed ${plural(data.deleted.length)} from the TV.`, 'success');
  if (data.kept.length) {
    showArtworksError(`The TV didn't remove ${plural(data.kept.length)}. Refresh the list and try again.`);
  }
}

function showArtworksError(msg) {
  artworksError.textContent = msg;
  artworksError.hidden = false;
}
