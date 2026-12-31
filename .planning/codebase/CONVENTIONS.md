# Conventions

_Checked against the code on 2026-12-31 (`b73a59b`)._

## General

- One file per side: `app.py` and `static/js/app.js`. No packages, blueprints or modules.
- Banner comments (`# ── Section ──`, `/* ════ */`) divide long files.
- Comments explain why, especially for TV quirks. State what was measured and what is a guess.
- Record each bug and its fix in `BUG_BASH.md`.

## Python

### Naming

| Kind | Style | Example |
|---|---|---|
| Functions | `snake_case` | `normalize_mattes` |
| Classes | `PascalCase` | `TVConnection` |
| Constants | `UPPER_SNAKE_CASE` | `TOKEN_FILE` |
| Private | Leading underscore | `_OP_TIMEOUT`, `_show_artwork` |
| Work sent to the TV | `do_<verb>` closures | `do_upload`, `do_delete` |

### Routes

Every route has the same shape: read, validate, call the TV, answer.

```python
if not ip:
    return jsonify(_err('IP address is required')), 400
if not validate_ip(ip):
    return jsonify(_err('Invalid IP address')), 400
try:
    items = get_tv_conn(ip).execute(ip, lambda a: a.available() or [])
    return jsonify({'success': True, 'artworks': items})
except Exception as e:
    return jsonify(_err('Could not fetch artwork list', e)), 502
```

- Use 400 for bad input, 401 for pairing and 502 for TV failures.
- Pass the exception to `_err()`, never to the page.
- Import `samsungtvws` inside functions, so the app starts and can explain if it's missing.

### Talking to the TV

- Always go through `get_tv_conn(ip).execute()`. Never open a second art connection: it can bring back the pairing prompt.
- Always pass `port=8002` and the TV's own token file, from `_find_token(ip)`.
- Pass `retry=False` for anything that must not happen twice, such as uploads and removals.
- Check what the TV did rather than trusting its reply, as `delete_artworks()` does.
- Send only what the user changed. Sending every setting once overwrote the TV's own values.

### Files

Request handlers use `tempfile.mkstemp(dir=UPLOAD_FOLDER)` and delete in `finally`. Never use a fixed name, because requests run in parallel.

## JavaScript

- Plain script with top-level state (`let`) and no framework.
- `$` is `getElementById`. `make(tag, props, ...children)` builds elements and always sets text with `textContent`.
- Never put file names or TV data into `innerHTML`. The file doesn't use `innerHTML` at all.
- `render*` functions redraw from state. Change the state, then render.
- Requests go through `tvGet` and `tvPost`, which add the address. Give slow calls a longer limit than the server's.
- After an `await`, check that the TV hasn't changed (`ip !== tvIp`) before using the answer.
- Use `store` for `localStorage`, since it can be unavailable.
- An empty `catch` needs a comment saying why it's safe.

### Messages

Say what happened and what to do next, in plain words: "The TV didn't confirm this one", not an error code. Use a toast for short results and an inline notice for problems that stay.

## CSS

- Colors come from custom properties on `:root`, such as `--accent` and `--danger`. Dark theme only.
- Class names are kebab-case with `--` for variants: `notice--error`, `tv-frame--small`.
- State comes from attributes where there is one: `aria-pressed`, `aria-checked`, `data-tone`, `data-state`.
- No inline `style` attributes in HTML: the security policy blocks them. Scripts may set `element.style`.

## HTML

- IDs are camelCase and match their use in `app.js`.
- Hide things with the `hidden` attribute.
- Toggles are `<button role="switch" aria-checked>`. Icon-only buttons need an `aria-label`.
- Use `<dialog>` with `showModal()` for overlays.
- CDN files need `integrity` and `crossorigin`.

## Security

- Validate every value from a request before it reaches the TV or the disk.
- IDs match `^[A-Za-z0-9_\-]+$`; addresses must be IP addresses.
- Keep tokens in the 0700 instance folder at mode 0600.
- Keep the server on `127.0.0.1` by default, with debug off.
