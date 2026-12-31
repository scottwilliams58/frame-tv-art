# Architecture

_Checked against the code on 2026-12-31 (`b73a59b`). Code is referred to by name, not line number, so these docs age more slowly._

## Pattern

A single-page app with a thin Flask backend that sits between the browser and the TV. The browser never talks to the TV directly.

```
Browser page  <-->  Flask JSON API  <-->  samsungtvws (WebSocket, port 8002)  <-->  Frame TV
```

It is deliberately flat: no models, database, blueprints or service layer. The backend is `app.py`, the frontend is `static/js/app.js`, and there is no build step.

## Layers

| Layer | Where | Role |
|---|---|---|
| Page | `templates/index.html`, `static/css/style.css`, `static/js/app.js` | Every view is in one template; the script shows one at a time |
| API | Routes in `app.py` | Validate input, call `get_tv_conn(ip).execute(ip, fn)`, return JSON |
| TV answers | `normalize_*` and `_*_slideshow` helpers in `app.py` | Turn the TV's varied reply shapes into one shape for the page |
| TV connection | `TVConnection` in `app.py` | One long-lived WebSocket per TV, one call at a time |

## Views

`VIEWS` in `app.js` maps names to `<div class="view">` elements. `go(name)` changes the address bar's hash and `route()` decides what to show, so the browser's Back button works.

| View | Shown when | Purpose |
|---|---|---|
| `connect` | Not connected, or "Use a different TV" | Enter the TV address |
| `gallery` | Default once connected | Art on the TV: show, filter, select and remove |
| `add` | Pictures are queued | Review, choose mattes, send |
| `adjust` | A queued picture is open | Crop, shape, rotate, flip, per-picture matte |

TV settings (`#settingsDrawer`) and the removal confirmation (`#removeDialog`) are `<dialog>` elements over the gallery. While an upload runs, `route()` keeps the page on `add`, because the pictures exist only in the page.

There is no separate single/bulk mode: one picture and many pictures use the same queue.

## Data flow

### Connecting
1. The page posts the address to `/api/connect`. If an address is remembered in `localStorage`, this happens on load.
2. Flask calls `supported()`, a plain HTTP request that never triggers pairing.
3. If the TV supports Art Mode, `get_artmode()` opens the persistent WebSocket. The TV may show its pairing prompt here.
4. The page then loads what's showing, the artwork list, settings and mattes.

### Adding art
1. `addFiles()` loads each file, makes a 640×360 preview and notes what filling a 16:9 screen would trim.
2. Untouched pictures are cropped from the middle. The adjust view uses Cropper.js and stores the result on the queue item.
3. `uploadQueue()` sends one picture at a time to `/api/upload` as a base64 JPEG. Output is always 3840×2160, except that cropped shapes other than 16:9 keep their shape within that size.
4. Flask decodes it with Pillow, writes a uniquely named JPEG to `uploads/`, sends it to the TV and always deletes the file.
5. Once all are sent, the page shows the last one that arrived through `showOnTV()`, which reports a failure.
6. Uploads are never retried automatically, because a timed-out upload may already be on the TV. Failed pictures stay in the queue.

### Gallery
- `/api/artworks` lists the art. The TV lists an artwork once per category, so the page removes duplicates by `content_id`.
- Thumbnails load as tiles scroll into view, four per request (`THUMB_BATCH`).
- `/api/now` reports Art Mode and the current artwork. The page asks on connect, on refresh, when settings open, and when the tab becomes visible again. It stops asking after two failures in a row.
- Clicks to show art go through `showOnTV()`, which sends one at a time and keeps only the latest pick.

### Removing art
1. Only the user's own uploads can be selected. `SAM-` IDs are Samsung's and are disabled in the page.
2. After confirmation, `/api/artworks/delete` sends one `delete_list()`, never retried.
3. Flask re-reads the TV's list and returns `deleted` and `kept` from what is really there.

### Settings
- Each change goes into `pending`, which is saved in `localStorage` per TV.
- With Art Mode on, `savePending()` posts the changes 0.5 s after the last one.
- With Art Mode off, they wait, because on some TVs any change turns Art Mode on. "Turn on Art Mode with these settings" sends them.
- Only changed settings are sent. Each has its own TV command; shuffle and display time share the slideshow command.

## Key backend pieces

### `TVConnection`
- `execute(ip, fn, timeout, retry, retry_deadline)` holds the lock, makes sure the connection works, and runs `fn(art)` in a worker thread with a deadline. It retries once, after 1.5 s, for errors that look like a lost connection. `UnauthorizedError` is never retried.
- `retry=False` is for calls that must not be repeated: uploads and removals. Thumbnails and `/api/now` use it to avoid holding up other calls.
- `retry_deadline=True` also retries when time runs out. Only `/api/select` uses it.
- `_connect(ip)` opens the socket with a 90 s limit for pairing, then lowers it to 20 s. It handles the token cases described in `INTEGRATIONS.md`.
- `_connection_answers(art)` pings a connection that sat unused for 5 s, since `is_alive()` stays true after the TV hangs up.

`get_tv_conn(ip)` returns the one `TVConnection` for that address.

### `_FixedSamsungTVArt`
Leaves `token` out of the WebSocket address when there is none. The library otherwise sends the text `None`, which makes some TVs time out instead of asking to pair.

### `_show_artwork` and `_stay_out_of_art_mode`
- `_show_artwork()` leaves 3 s between display requests, because a real TV ignored one sent about 2 s after another.
- `_stay_out_of_art_mode()` turns Art Mode back off if saving settings turned it on. It is skipped for 10 s after the user asks for Art Mode or shows art.

### Timeouts

| Name | Seconds | Covers |
|---|---|---|
| `_CONNECT_TIMEOUT` | 90 | Pairing wait and image transfer |
| `_OP_TIMEOUT` | 20 (25 deadline) | Normal calls |
| `_NOW_TIMEOUT` | 6 | `/api/now` |
| `_SHOW_GAP` + `_SHOW_TIMEOUT` | 3 + 8 | `/api/select`, per attempt |
| Upload deadline | 95 | `/api/upload` |
| Delete deadline | 45 | `/api/artworks/delete` |

The page's own limits (`UPLOAD_TIMEOUT_MS` and similar in `app.js`) are set longer than the server's. Change them together.

## Errors

Routes return `{"success": false, "error": "..."}`: 400 for bad input, 401 with `pairing: true` when the TV needs pairing, 502 when the TV call fails. `_err()` logs the real exception and sends only the readable message.

## Entry points

| Entry point | Behaviour |
|---|---|
| `python3 app.py` or `run.sh` | Starts the server on port 5001 |
| `Frame TV Art.app` | Opens the browser if something is already on port 5001; otherwise finds a Python with the libraries, starts the server and logs to `~/Library/Logs/frametv-art.log` |
| `Launch Frame TV Art.command` | Force-quits whatever is using port 5001, starts the server in a Terminal window and opens the browser |
