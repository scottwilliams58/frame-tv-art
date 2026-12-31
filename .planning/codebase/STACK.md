# Stack

_Checked against the code on 2026-12-31 (`b73a59b`)._

## Languages and runtime

| Part | Uses |
|---|---|
| Backend | Python 3, no version pinned |
| Frontend | HTML, CSS and plain JavaScript; no framework, bundler or transpiler |
| Launchers | Bash (`run.sh`, the `.app`), Zsh (`.command`) |
| Design script | Node 18 or later, only for `scripts/figma-tokens.js` |

The app runs on Flask's built-in server with `threaded=True`.

## Python packages (`requirements.txt`)

| Package | Constraint | Role |
|---|---|---|
| `flask` | `>=3.0.0,<4` | Web server and routing |
| `samsungtvws` | `==3.0.4` | TV client (`SamsungTVArt`) |
| `Pillow` | `>=10.0.0,<14` | Decode and re-encode images |
| `websocket-client` | `>=1.6.0,<2` | Transport for `samsungtvws`, and the ping in `_connection_answers()` |

`samsungtvws` is pinned exactly because the app overrides one of its internal methods (`_format_websocket_url`). Recheck that override before upgrading. `pytest` is needed for the tests but isn't listed.

## Browser libraries (CDN, with integrity hashes)

| Library | Version | Source |
|---|---|---|
| Cropper.js | 1.6.1 | cdnjs.cloudflare.com |
| Lucide icons | 0.575.0 | unpkg.com |

## Browser features used

`fetch` with `AbortController`, Canvas, `<dialog>`, `IntersectionObserver`, the History API, drag and drop, and `localStorage`.

`localStorage` keys:

| Key | Holds |
|---|---|
| `tvIp` | Last TV that connected |
| `pendingSettings:<address>` | Settings not yet sent to that TV |
| `tvIpPrefix` | Written by older versions; only read, to prefill the address |

## Images

- The browser decodes the picture, so HEIC works only where the browser can open it.
- The page sends JPEG at quality 0.95, up to 3840×2160.
- Pillow accepts up to 100 million pixels, converts to RGB and saves JPEG at quality 95.

## Configuration

| Variable | Default | Effect |
|---|---|---|
| `PORT` | `5001` | Port for `app.py`; the two launchers always assume 5001 |
| `FRAME_TV_HOST` | `127.0.0.1` | Listen address; `0.0.0.0` opens it to the network |
| `FLASK_DEBUG` | `0` | `1` turns on debug mode |

| Path | Purpose |
|---|---|
| `~/.cache/frame-tv-art/` | Flask instance folder, mode 0700 |
| `~/.cache/frame-tv-art/samsung_tv_token_<address>.txt` | Pairing token for one TV, mode 0600 |
| `~/.cache/frame-tv-art/samsung_tv_token.txt` | Token from older versions, read only |
| `uploads/` | Temporary JPEGs, deleted after each upload |

## Tooling

- Tests: `pytest`, see `TESTING.md`.
- No linter, formatter, type checker or CI is configured.
- `package.json` only holds the `figma-tokens` script and has no dependencies.
