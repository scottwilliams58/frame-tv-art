# Bug Bash Report — Frame TV Art Uploader

**Date:** 2026-03-02 · **Updated:** 2026-12-31 (bugs 20–28)
**Files reviewed:** `app.py`, `static/js/app.js`, `templates/index.html`, `static/css/style.css`

---

## Severity Legend

| Level | Meaning |
|-------|---------|
| 🔴 High | Will silently misbehave or cause a real failure path |
| 🟡 Medium | Bad practice, potential future breakage, or confusing UX |
| 🟢 Low | Minor, edge-case, or cosmetic |

---

## 🔴 High

### 1. `_connect()` failure is not retried — `app.py:141`

```python
for attempt in range(2):
    if self._art is None or not self._art.is_alive():
        self._connect(ip)   # ← OUTSIDE the try block
    try:
        return fn(self._art)
    except Exception as e:
        ...
        if attempt == 0 and retriable:
            continue
        raise
```

`_connect()` is called **before** the `try/except`. If the TV refuses the WebSocket during the first connection attempt (e.g. busy, wrong port, first-time pairing timeout), the exception propagates straight out of `execute()` — the retry loop never fires. Only failures **inside `fn()`** get retried.

**Fix:** Wrap `_connect()` in its own try/except, or restructure the loop so connection errors also benefit from the retry.

---

### 2. XSS via filename in bulk queue — `app.js:308`

```javascript
el.innerHTML = `
  <img class="bulk-thumb" src="${item.thumbUrl}" alt="" />
  <div class="bulk-item-info">
    <span class="bulk-item-name">${item.name}</span>   ← unescaped
    ...`;
```

`item.name` is `file.name` from the OS file picker. A file named `<img src=x onerror=alert(1)>.jpg` would execute arbitrary JS. For a localhost-only tool the attacker is the user themselves, but it's still a real code path that breaks if you ever drag in a file from an untrusted source (shared folder, download, etc.).

**Fix:** Build the element with `createElement` / `textContent` the same way `loadArtworks()` already does.

---

## 🟡 Medium

### 3. `artworksGrid.innerHTML` with server-sourced string — `app.js:739`

```javascript
if (!data.success) {
    artworksGrid.innerHTML = `<span class="muted">${data.error}</span>`;
    return;
}
```

`data.error` is injected into `innerHTML`. The server's `_err()` returns hardcoded strings, so the risk is low today, but any future change that echoes TV-sourced data through an error message would immediately become XSS.

**Fix:** `artworksGrid.textContent = ''` then append a `<span>` with `textContent`.

---

### 4. `api()` doesn't handle non-JSON error responses — `app.js:89`

```javascript
const res = await fetch(endpoint, opts);
return res.json();   // throws if body isn't JSON
```

Flask returns HTML for unhandled errors and for `413 Request Entity Too Large` (when `MAX_CONTENT_LENGTH` is exceeded). `res.json()` will throw, callers catch it, but the error message shown to the user is a cryptic JS parse error rather than "image too large".

**Fix:** Check `res.ok` / `res.status` and `Content-Type` before calling `res.json()`.

---

### 5. 90-second timeout applied to ALL TV operations — `app.py:168–174`

```python
art = SamsungTVArt(..., timeout=_CONNECT_TIMEOUT)   # 90 s
```

`timeout` is the socket recv timeout. Once the connection is established, every subsequent command — `set_artmode()`, `select_image()`, `get_artmode_settings()` — also waits up to 90 seconds for a response. A hung TV would block the Flask thread for 90 s and leave the UI frozen.

**Fix:** Use a shorter operational timeout (e.g. 15 s) for post-connect calls. The 90 s is only needed during `open()` to cover the pairing dialog. Consider creating the `SamsungTVArt` instance with the long timeout for `open()`, then updating `self._art.timeout` to a shorter value afterwards.

---

### 6. All error responses return HTTP 200 — `app.py` (all routes)

```python
return jsonify(_err('Invalid IP address'))   # HTTP 200 ← should be 400
return jsonify(_err('Upload to TV failed', e))  # HTTP 200 ← should be 500
```

Every error response — including validation failures that should be 400, and server-side failures that should be 500 — returns HTTP 200. This makes it impossible to distinguish failures from successes in browser dev tools, logging, or future callers.

**Fix:** Add status codes: `jsonify(_err(...)), 400` for validation and `jsonify(_err(...)), 502` for TV communication failures.

---

### 7. Object URL leak in single-image mode — `app.js:222`

```javascript
function loadFile(file) {
    cropImage.src = URL.createObjectURL(file);   // never revoked
    ...
}
```

Every time the user loads an image, a new `blob:` URL is created and never freed. When "Change Image" is clicked, the old URL is simply overwritten, not revoked. On long sessions with many image loads, memory accumulates.

**Fix:** Store the previous URL and call `URL.revokeObjectURL(prev)` before assigning a new one.

---

### 8. Pairing alert shown for all connection errors — `app.js:457`

```javascript
const isFirst = /token|pair|connect|refused/i.test(data.error || '');
```

The word `"connect"` appears in the generic server error `"Could not connect to TV"`, which means the pairing alert pops up for any connection failure (TV off, wrong IP, network issue) — not just actual first-time pairing situations. Users see "Check your TV for a pairing dialog" when the TV is simply unreachable.

**Fix:** Use a more specific regex (`/token|pair|unauthorized|denied/i`) and have the server return a typed error code for pairing vs. general connection failure.

---

## 🟢 Low

### 9. Bulk upload "show after" logic broken when last item is already done — `app.js:396–410`

```javascript
for (let i = 0; i < bulkQueue.length; i++) {
    const item = bulkQueue[i];
    if (item.status === 'done') continue;   // ← skips item
    ...
    show: show && i === bulkQueue.length - 1,   // ← index still compared to full length
}
```

If the last item in the queue is already `'done'` from a previous run, it's skipped — so the `show` flag is never true for any upload. Additionally, if the last item fails, no artwork is displayed on the TV even though previous items succeeded.

**Fix:** Track the last *pending* item's index before the loop starts, use that for the `show` comparison, and only pass `show: true` if that last item actually succeeded.

---

### 10. Token file stored next to `app.py`, not in `instance_path` — `app.py:42`

```python
TOKEN_FILE = os.path.join(BASE_DIR, 'samsung_tv_token.txt')
```

The secure `instance_path` (`~/.cache/frame-tv-art`, mode 0700) was set up for exactly this purpose but isn't used for the token. The token ends up in the project directory, which may be in a git repo or a shared/world-readable location.

**Fix:** `TOKEN_FILE = os.path.join(_instance_path, 'samsung_tv_token.txt')`.

---

### 11. `validate_ip()` accepts IPv6 loopback — `app.py:50`

```python
ipaddress.ip_address('::1')   # valid — passes validation
```

`::1` (IPv6 localhost) and `::ffff:127.0.0.1` (IPv4-mapped) pass `ip_address()` validation. A request with `ip=::1` would have the server try to connect to itself, hitting whatever is on port 8002 locally.

**Fix:** After parsing, check `addr.is_loopback or addr.is_link_local or addr.is_multicast` and reject those.

---

### 12. `display_timer` has no range or allowlist check — `app.py:83`

```python
if 'display_timer' in s:
    try:
        int(s['display_timer'])   # accepts 0, -1, 99999
    except (TypeError, ValueError):
        errors.append('display_timer must be an integer')
```

Any integer is accepted. The HTML select only offers valid values, but the API endpoint accepts any int. The TV presumably rejects invalid values gracefully, but the validation is inconsistent with the stricter treatment of `motion_timer`.

**Fix:** Add an allowlist matching the HTML options: `{1, 3, 5, 10, 15, 30, 60, 180, 720, 1440}`.

---

### 13. `tvIp` set before connection succeeds — `app.js:449`

```javascript
tvIp = ip;             // set immediately
setConnectingState();
...
if (!data.success) {
    setErrorState(...);   // tvConnected = false, but tvIp = new IP
    return;
}
```

If connection fails, `tvIp` holds the new (unreachable) IP while `tvConnected` is false. All guarded code paths check `tvConnected`, so no actual API calls fire. But if the user was previously connected to IP A and retries with IP B (which fails), `tvIp` is now B. If `tvConnected` check is ever missed in a new code path, it would silently call the wrong IP.

**Fix:** Only update `tvIp` on success: move `tvIp = ip` inside `setConnectedState()`.

---

### 14. Reconnect failure doesn't hide upload UI — `app.js:506`

If you were connected, then click "Reconnect" and it fails, `tvConnected` becomes false but the upload card, artworks grid, and Art Mode cards remain visible. Clicking Upload shows a toast error, so it's not broken — just visually misleading. Users may be confused why the UI shows artwork but can't interact with the TV.

**Fix:** In `setErrorState()`, hide `cardUpload`, `cardArtworks`, and the Art Mode cards, mirroring `setConnectedState()`.

---

### 15. Missing ARIA attributes on tab and switch components — `index.html`

- `role="tab"` buttons don't set `aria-selected` when activated (only a CSS class changes).
- `role="switch"` buttons (bulkModeSwitch, shuffleSwitch, brightnessSensorSwitch) have no `aria-label`. Screen readers announce "switch" with no context.
- The `role="tablist"` container has no `aria-label`.

**Fix:** Add `aria-selected="true/false"` in the tab click handler; add `aria-label` to each switch.

---

### 16. `api()` sends `Content-Type: application/json` on GET requests — `app.js:90`

```javascript
const opts = { method, headers: { 'Content-Type': 'application/json' } };
```

`Content-Type` describes the *request body*. GET requests have no body, so this header is technically incorrect (though harmless for Flask).

**Fix:** Only add `Content-Type` when `body` is non-null.

---

## 2026-09-24 audit — timeouts introduced by `a4eef73` / `f28c89e`

### 17. Upload capped at 25 s — `app.py` `execute()`, `app.js` `api()`

`a4eef73` put a 25 s deadline on every TV call and a 25 s client abort. Uploads use a 90 s D2D socket, so large images failed at 25 s. A retriable mid-transfer error (`broken pipe`, `connection`) would also have re-sent the upload.

**Fix:** `execute(..., timeout=, retry=)`. Upload uses `timeout=_CONNECT_TIMEOUT + 5, retry=False`; the client passes `UPLOAD_TIMEOUT_MS` (100 s).

### 18. Deadline didn't release the lock — `app.py` `execute()`

The `with ThreadPoolExecutor` exit calls `shutdown(wait=True)`, so after the deadline `execute()` still waited for the stuck worker while holding the lock.

**Fix:** explicit executor with `shutdown(wait=False)`. Covered by `test_timeout_releases_before_worker_finishes`.

### 19. Thumbnail batch all-or-nothing — `app.py` `/api/artworks/thumbnails`

Up to 12 sequential D2D fetches shared one 25 s deadline; one slow thumbnail discarded the whole batch and per-item errors were silently dropped.

**Fix:** time budget between items, partial results returned on timeout, per-item failures logged, `retry=False`.

---

## 2026-12-31 — settings, mattes, connection, bulk upload

Checked against a simulated TV (`tests/fake_tv.py`), not a real one.

- **20. Save overwrote the TV's settings.** The page read `color` but the TV reports `color_temperature`; shuffle and display time come from the separate slideshow status, which was never read; `brightness_sensor_setting` was read as `brightness_sensor`. Save then sent every control, defaults included. **Fix:** read all of them on connect, and send only the settings the user changed.
- **21. Color temperature used preset names.** The TV takes a number from -5 to 5, not `cool` / `warm1`. **Fix:** slider and matching validation.
- **22. Changing shuffle could stop the slideshow.** One command sets duration, order and category, and the library defaults a missing duration to 0. **Fix:** `_write_slideshow()` fills gaps from the current status, and uses the pre-2022 command if the TV rejects the new one. Display time gained "Don't rotate".
- **23. Matte picker only offered None.** samsungtvws 3.x returns `{matte_types, matte_colors}`, not a list. **Fix:** `normalize_mattes()`.
- **24. TV address fixed to 192.168.1.x, last number forgotten.** **Fix:** one full address field, remembered.
- **25. Page gave up on pairing at 25 s; the server allows 90 s.** **Fix:** `CONNECT_TIMEOUT_MS`.
- **26. Bulk upload stretched non-16:9 crops.** **Fix:** output keeps the crop's shape, as single upload does.
- **27. Only the first 12 artworks got thumbnails.** **Fix:** load as they scroll into view, 4 per request.
- **28. `Frame TV Art.app` and `.claude/launch.json` pointed at old folders.** **Fix:** both find the project relative to themselves.

- **29. Thumbnails never loaded on the real TV.** `get_thumbnail()` gets no answer from a QN50LS03DAFXZA (art API 5.0.1.0), so each request held the connection for 25 s. **Fix:** use `get_thumbnail_list()`, which returns four in about 1 s.
- **30. Brightness could not be 0.** The TV reports a range of 0 to 10; the slider and validation started at 1. **Fix:** allow 0.
- **31. Saving settings turned Art Mode on.** The app sends no Art Mode command on save, so the TV switches itself; which setting causes it is not yet known. **Fix:** `_stay_out_of_art_mode()` turns it back off if it was off before the save, and logs what was saved. Art Mode may still flash up briefly.
- **32. First click after a pause failed.** When the TV closes an idle connection, `is_alive()` stays True and the next command fails with "Failed to parse response from TV", which wasn't retried. **Fix:** ping a connection that sat unused for 5 s and replace it if there's no answer. Nothing has been sent at that point, so this is safe for uploads and removals too, and they are still never re-sent.
- **33. Picking a second artwork quickly failed.** On the real TV, a pick about 2 s after another got no reply within 25 s. **Fix:** leave 3 s between display requests (including the one after an upload), send only the latest pick, and repeat a request once if it gets no reply in 8 s.
- **34. A setting saved just after turning Art Mode on could turn it off again.** Found while building the Gallery layout, which saves as you change things: the TV may still report "off" for a moment, so `_stay_out_of_art_mode()` would undo the user's own choice. **Fix:** skip that check for 10 s after the user asks for Art Mode or shows an artwork. The TV's real delay is not measured.
- **35. The page said an upload was on the TV when showing it had failed.** `/api/upload` ignored a failed display request and still reported success. Found by reading the code, reproduced in the page with a fake TV. **Fix:** the route only uploads; the page then shows the picture through `showOnTV()`, which repeats a lost request and reports a failure.
- **36. Switching between two TVs asked for permission every time.** All TVs shared one token file, so each TV's token replaced or deleted the other's. Reproduced with fake TVs; not seen on real ones. **Fix:** one token file per address. A new address starts from a saved token, so an existing pairing survives the upgrade and a change of address.
- **37. Some slideshow times could not be saved.** Seen in the Mac app on the real TV with "3 hrs": no answer for 25 s, then "Could not save settings". Frames from 2022 on accept only off, 15, 60, 720 and 1440 minutes (3 on some models) and refuse the rest with error -7; the category `MY-C0008` is refused too. The code then tried the older `auto_rotation` name, which these TVs never answer, so the refusal looked like a timeout. The accepted times come from other projects' notes on the TV software, not from this TV. **Fix in `mac/` only:** offer those times, don't retry a refused change under the older name, and show the reason. `app.py` still has this bug.
- **38. Shuffle was lost if it was turned on before a display time was picked.** On the real TV, shuffle was turned on, then 12 hrs was picked, and the TV announced "every 12h in order". The likely cause, inferred from the app's log: the TV drops shuffle while rotation is off, and picking a time then sent back the TV's own "in order". **Fix in `mac/` only:** remember shuffle in the app while rotation is off, and send it with the time. `app.py` also fills shuffle from the TV's status, so it probably has the same bug.
- **39. Nothing said whether a setting was saved.** **Fix in `mac/` only:** read the settings back after each change, and show "Saved on your TV" or name what the TV didn't keep.

**Still open:** The Figma Code Connect files need node IDs, but the file named in `figma.config.json` is empty.

---

## Summary Table

| # | File | Severity | Summary | Status |
|---|------|----------|---------|--------|
| 1 | app.py:141 | 🔴 | `_connect()` failure skips retry loop | Fixed (in code) |
| 2 | app.js:308 | 🔴 | XSS via filename in bulk queue innerHTML | Fixed (in code) |
| 3 | app.js:739 | 🟡 | `artworksGrid.innerHTML` with server string | Fixed (in code) |
| 4 | app.js:89 | 🟡 | `api()` throws on non-JSON (413, 500) responses | Fixed (in code) |
| 5 | app.py:168 | 🟡 | 90 s timeout applies to all TV ops, not just connect | Fixed (in code) |
| 6 | app.py (all routes) | 🟡 | All errors return HTTP 200 | Fixed (in code) |
| 7 | app.js:222 | 🟡 | Object URL leaked on each image load | Fixed (in code) |
| 8 | app.js:457 | 🟡 | Pairing alert shown for all connection errors | Fixed (in code) |
| 9 | app.js:396 | 🟢 | Bulk "show after" logic broken for skipped/failed last item | Fixed (in code) |
| 10 | app.py:42 | 🟢 | Token file in project dir, not secure instance_path | Fixed (in code) |
| 11 | app.py:50 | 🟢 | IPv6 loopback accepted as TV IP | Fixed (in code) |
| 12 | app.py:83 | 🟢 | `display_timer` has no range/allowlist check | Fixed (in code) |
| 13 | app.js:449 | 🟢 | `tvIp` set before connection success | Fixed (in code) |
| 14 | app.js:506 | 🟢 | Upload UI stays visible after reconnect failure | Fixed (in code) |
| 15 | index.html | 🟢 | Missing ARIA attributes on tab/switch components | Fixed (in code) |
| 16 | app.js:90 | 🟢 | `Content-Type` sent on GET requests | Fixed (in code) |
| 17 | app.py, app.js | 🔴 | Upload capped at 25 s; retriable errors re-sent upload | Fixed — needs TV check |
| 18 | app.py | 🟡 | Deadline didn't release lock until worker finished | Fixed |
| 19 | app.py | 🟡 | Thumbnail batch all-or-nothing; errors swallowed | Fixed — needs TV check |
| 20 | app.py, app.js | 🔴 | Save overwrote TV settings with page defaults | Fixed — needs TV check |
| 21 | app.py, app.js | 🔴 | Color temperature sent as preset names | Fixed — needs TV check |
| 22 | app.py | 🟡 | Changing shuffle could stop the slideshow | Fixed — needs TV check |
| 23 | app.py, app.js | 🟡 | Matte picker only offered None | Fixed — needs TV check |
| 24 | index.html, app.js | 🟡 | TV address fixed to 192.168.1.x | Fixed |
| 25 | app.js | 🟡 | Page gave up on pairing at 25 s | Fixed — needs TV check |
| 26 | app.js | 🟡 | Bulk upload stretched non-16:9 crops | Fixed |
| 27 | app.js | 🟢 | Only 12 artworks got thumbnails | Fixed — needs TV check |
| 28 | Frame TV Art.app | 🟢 | Launcher pointed at an old folder | Fixed — needs Mac check |
| 29 | app.py | 🟡 | Thumbnails never loaded on the real TV | Fixed (checked on TV) |
| 30 | app.py, index.html | 🟢 | Brightness could not be set to 0 | Fixed — saving 0 needs TV check |
| 31 | app.py | 🟡 | Saving settings turned Art Mode on | Fixed — needs TV check |
| 32 | app.py | 🟡 | First click after a pause failed | Fixed (checked on TV) |
| 33 | app.py, app.js | 🟡 | Picking a second artwork quickly failed | Fixed — needs TV check |
| 34 | app.py | 🟡 | Saving just after turning Art Mode on could turn it off | Fixed — needs TV check |
| 35 | app.py, app.js | 🟡 | Page claimed an upload was showing when it wasn't | Fixed — needs TV check |
| 36 | app.py | 🟡 | Switching between two TVs asked for permission again | Fixed — needs TV check |
| 37 | mac/ (and app.py) | 🟡 | Some slideshow times could not be saved | Fixed in `mac/` — needs TV check |
| 38 | mac/ (and probably app.py) | 🟡 | Shuffle was lost if turned on before a display time | Fixed in `mac/` — needs TV check |
| 39 | mac/ (and app.py) | 🟢 | Nothing said whether a setting was saved | Fixed in `mac/` — needs TV check |
