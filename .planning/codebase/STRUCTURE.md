# Structure

_Checked against the code on 2026-12-31 (`b73a59b`)._

## Layout

```
frame-tv-art/
├── app.py                        # Entire backend
├── requirements.txt
├── run.sh                        # cd here, then python3 app.py
├── Launch Frame TV Art.command   # Terminal launcher
├── Frame TV Art.app/             # Finder launcher; must stay in this folder
├── templates/index.html          # Every view and dialog
├── static/
│   ├── css/style.css
│   ├── js/app.js                 # Entire frontend
│   └── favicon.svg
├── tests/                        # pytest, plus fake_tv.py
├── design/
│   ├── tokens.json               # Design tokens
│   ├── styleguide.html           # Older component guide
│   ├── code-connect/             # Figma mappings; node IDs not filled in
│   └── figma-plugin/
├── scripts/figma-tokens.js       # Pushes tokens.json to Figma
├── figma.config.json, package.json
├── .claude/launch.json           # Preview config, runs run.sh
├── .planning/codebase/           # These docs
├── BUG_BASH.md                   # Bug and fix history; read before debugging
├── TEST_REPORT.md                # Manual report from 2026-03-02
├── CLAUDE.md                     # Rules for working in this repo
└── CREDITS.md
```

Not in git: `uploads/`, `samsung_tv_token*.txt`, `venv/`, `env/`, `.env`, `__pycache__/`. Tokens now live in `~/.cache/frame-tv-art/`; the ignore rule for it covers old copies in this folder.

## `app.py`, in order

| Section | Contents |
|---|---|
| Setup | Logging, Pillow pixel limit, Flask app, paths, `TOKEN_FILE` |
| Custom error handlers | JSON for 413 and 400; `set_security_headers()` |
| Input validation helpers | `validate_ip`, `validate_matte_id`, `validate_content_id`, `validate_artmode_settings` |
| Reading the TV's answers | `normalize_artmode_settings`, `normalize_slideshow`, `normalize_mattes`, `_slideshow_call`, `_read_slideshow`, `_write_slideshow`, `_show_artwork`, `_stay_out_of_art_mode`, `_err` |
| Library bug fix | `_FixedSamsungTVArt` |
| Pairing tokens | `_token_file`, `_find_token` |
| Persistent TV connection manager | Timeouts, `_connection_answers`, `TVConnection`, `get_tv_conn` |
| Routes | Below |
| `__main__` | Environment variables and `app.run()` |

## Routes

| Method | Path | Function | TV calls |
|---|---|---|---|
| GET | `/` | `index` | None |
| POST | `/api/connect` | `connect` | `supported`, `get_artmode` |
| POST | `/api/upload` | `upload` | `upload` |
| GET | `/api/artworks` | `artworks` | `available` |
| GET | `/api/now` | `now_showing` | `get_artmode`, `get_current` |
| GET | `/api/artworks/thumbnails` | `artwork_thumbnails` | `get_thumbnail_list` (first 12 IDs) |
| POST | `/api/select` | `select` | `select_image` |
| POST | `/api/artworks/delete` | `delete_artworks` | `delete_list`, `available` |
| POST | `/api/artmode` | `artmode` | `set_artmode` |
| GET | `/api/artmode/settings` | `get_artmode_settings` | `get_artmode_settings`, slideshow status |
| POST | `/api/artmode/settings` | `set_artmode_settings` | One setter per changed setting |
| GET | `/api/mattes` | `get_mattes` | `get_matte_list` |

Request and response fields are in `INTEGRATIONS.md`.

## `static/js/app.js`, in order

| Section | Main functions |
|---|---|
| State, Helpers | `make`, `showToast`, `api`, `tvGet`, `tvPost`, `store` |
| Pages | `go`, `route` |
| Connect | `connectToTV`, `connectStatus` |
| What the TV is showing | `refreshNow`, `setArtModeState`, `switchArtMode`, `showOnTV` |
| Gallery | `loadArtworks`, `renderGallery`, `loadThumbnails`, `setSelectMode`, `removeSelected` |
| Add art | `addFiles`, `renderAdd`, `uploadQueue`, `drawCropped` |
| Mattes | `loadMattes`, `renderMattePicker`, `paintMatte` |
| Adjust one picture | `openAdjust`, `startCropper`, `closeAdjust` |
| TV settings | `showSettings`, `savePending`, `loadSettings` |
| Start | Restores the last TV and connects |

## `static/css/style.css`

Tokens on `:root`, then sections for buttons, top bar, pages, gallery, add art, adjust, connect, TV settings, confirm removal, and messages over the page. Small-screen and reduced-motion rules are at the end.

## Where to add things

- **A route:** `app.py`, under Routes. Validate first, then use `get_tv_conn(ip).execute()`. Decide whether it is safe to retry.
- **A TV setting:** `validate_artmode_settings()`, the setter in `set_artmode_settings()`, the control in `index.html`, and `settingControls` in `app.js`.
- **A view:** a `.view` in `index.html`, an entry in `VIEWS`, and a rule in `route()`.
- **A TV command:** teach `FakeTVArt` in `tests/fake_tv.py` to answer it, then test the route.
