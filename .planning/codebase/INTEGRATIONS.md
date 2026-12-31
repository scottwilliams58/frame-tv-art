# Integrations

_Checked against the code on 2026-12-31 (`b73a59b`)._

The Samsung Frame TV is the only service the app integrates with. The page also loads two libraries from CDNs.

## Samsung Frame TV

| | |
|---|---|
| Library | `samsungtvws` 3.0.4, `SamsungTVArt` class |
| Protocol | Secure WebSocket on port 8002; plain HTTP only for `supported()` |
| Name shown on the TV | `FrameArtApp` |
| Address | IPv4 or IPv6, typed by the user. Hostnames, loopback, link-local, multicast and unspecified addresses are refused |
| Network | The TV and this computer must be on the same LAN |

The app uses `SamsungTVArt` directly, not `SamsungTVWS.art()`, so two connections never overwrite each other's token.

### Pairing and the token

Each TV has its own file, `~/.cache/frame-tv-art/samsung_tv_token_<address>.txt`, always an absolute path. A TV should ask to pair once, ever. If it asks again, treat that as a token bug and fix it first (see `CLAUDE.md`).

An address with no file yet starts with a copy of a saved token, in case it is a known TV whose address changed. The file older versions shared, `samsung_tv_token.txt` (`TOKEN_FILE`), is copied first if it exists, otherwise the one saved last. It is never changed.

When opening a connection:

| TV's answer | What `_connect()` does |
|---|---|
| Accepted | The library saves the token; the app sets it to mode 0600 |
| Unauthorized, with a token | Saves that token, so the next attempt can match the pairing the user accepts |
| Unauthorized, no token | Empties that TV's file, so the next attempt asks to pair again |

Neither unauthorized case is retried automatically. `/api/connect` returns 401 with `pairing: true` and the page asks the user to choose Allow and connect again.

### TV behaviour the code depends on

Seen on a real 2024 Frame (QN50LS03DAFXZA) unless noted. `BUG_BASH.md` has the history, by the item numbers below.

- `get_thumbnail()` never answers; `get_thumbnail_list()` does (29).
- The TV drops idle connections, and `is_alive()` doesn't notice (32).
- A display request about 2 s after another gets no answer (33). The 3 s gap is a guess that works.
- Changing settings with Art Mode off can turn it on. Which setting does it isn't known (31).
- Brightness runs from 0 to 10 (30).
- The TV lists an artwork once per category, with the same `content_id`.
- IDs starting `SAM-` are Samsung's art; user uploads start `MY_F`.
- From the library rather than a real TV: color temperature is a number from -5 to 5 (21).
- Also from the library: one slideshow command sets duration, order and category. Leaving out the duration stops the slideshow, so `_write_slideshow()` fills the gaps from the current status (22).
- Older TVs use `auto_rotation` commands. `_slideshow_call()` tries the newer command first. Tested only against the fake TV.

## The app's own API

All paths are relative, and all bodies are JSON. `ip` is required everywhere: in the query for GET, in the body for POST.

| Endpoint | Other fields | Returns, besides `success` |
|---|---|---|
| POST `/api/connect` | | `art_supported`, `artmode` |
| POST `/api/upload` | `image` (base64 or data URL), `matte` | `content_id` |
| GET `/api/artworks` | | `artworks` |
| GET `/api/now` | | `artmode`, `content_id` (may be null) |
| GET `/api/artworks/thumbnails` | `ids`, comma-separated, first 12 used | `thumbnails`: ID to data URL |
| POST `/api/select` | `content_id` | |
| POST `/api/artworks/delete` | `content_ids` (list) | `deleted`, `kept` |
| POST `/api/artmode` | `mode`: `on` or `off` | |
| GET `/api/artmode/settings` | | `settings` |
| POST `/api/artmode/settings` | `settings` (only the changes) | |
| GET `/api/mattes` | | `mattes`: `[{matte_type, color: [...]}]` |

### Settings values

| Setting | Allowed |
|---|---|
| `brightness` | 0 to 10 |
| `color_temperature` | -5 to 5 |
| `brightness_sensor`, `shuffle` | true or false |
| `display_timer` (minutes) | `off`, 1, 3, 5, 10, 15, 30, 60, 180, 720, 1440 |
| `motion_timer` (minutes) | `off`, 5, 15, 30, 60, 120, 240 |
| `motion_sensitivity` | 1, 2, 3 |

A matte is `none`, `<type>` or `<type>_<color>`. The TV supplies the real list; the colors in `app.js` are approximate and only for previews.

## CDNs

Cropper.js comes from cdnjs.cloudflare.com and Lucide from unpkg.com, both with integrity hashes. The security policy in `set_security_headers()` allows only these two hosts, so a new library needs a change there too. No pictures or TV data are sent to them.

## Figma

`scripts/figma-tokens.js` can push `design/tokens.json` to a Figma file, given a file key and access token on the command line. The mappings in `design/code-connect/` aren't usable yet: their node IDs are placeholders.

## Not used

No accounts, database, analytics, webhooks or cloud services. The only credential is the TV token.
