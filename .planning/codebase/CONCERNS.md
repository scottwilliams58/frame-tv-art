# Concerns

_Checked against the code on 2026-12-31 (`b73a59b`). For bugs already fixed, see `BUG_BASH.md`._

## Open

### Medium

**1. Nothing protects the server if it is opened to the network.**
There is no sign-in or rate limit, and removal is permanent. This is fine on the default `127.0.0.1`. With `FRAME_TV_HOST=0.0.0.0`, anyone on the network can control the TV and delete art.

**2. Main page logic and pairing have no automated tests.**
See "Not covered" in `TESTING.md`.

### Low

**3. Requests from other websites are blocked only indirectly.**
There are no CSRF tokens. POST routes accept only JSON, which browsers won't send across sites without permission the app never gives. The `Host` header isn't checked, so DNS rebinding remains possible in theory.

**4. Some bad requests get an HTML error page.**
A JSON body that isn't an object, or an `ip` that isn't text, causes a 500. A non-JSON POST gets 415. The app's own page never sends these.

**5. The TV lock is held during waits.**
Pairing (up to 90 s), the 1.5 s retry pause, the 3 s display gap and the Art Mode watch all hold up other calls to that TV. This is acceptable for one user, and partly intended, since the TV handles one request at a time.

**6. A timed-out call keeps running.**
`execute()` stops waiting and closes the socket, but the worker thread can't be cancelled.

**7. `Launch Frame TV Art.command` force-quits whatever is on port 5001.**
It uses `kill -9` without checking what the program is, and it can cut off an upload. `Frame TV Art.app` opens the running copy instead.

**8. "Could not connect to TV" covers two problems.**
`/api/connect` gives the same message when the TV is unreachable and when it answers but `get_artmode()` fails.

**9. The app needs the internet for its page libraries.**
Without the CDNs, icons are missing and the adjust view can't crop. Hosting both files locally would fix this and simplify the security policy.

**10. Failed mattes and thumbnails are silent.**
If the matte list doesn't load, only "None" is offered. A failed thumbnail keeps its placeholder until the gallery is refreshed.

**11. Installs aren't fully repeatable.**
Only `samsungtvws` is pinned exactly. There is no lock file, and `pytest` isn't listed.

**12. `uploads/` uses default folder permissions.**
Other accounts on the computer may be able to list it. `mkstemp` keeps the files themselves private, and they are deleted after each upload.

## Unknowns about the TV

- Which setting turns Art Mode on by itself. The app undoes it and logs what was saved.
- The shortest safe gap between display requests. 3 s is a guess that works.
- How long the TV reports "off" after Art Mode is turned on. The app allows 10 s.
- Whether the older slideshow commands work on a real pre-2022 TV.

## Other files that are out of date

- `CLAUDE.md` lists `design/spec.md`, which doesn't exist.
- `design/styleguide.html` and `design/code-connect/` describe parts of the old layout, such as tabs.
- `TEST_REPORT.md` describes the app as of 2026-03-02.
- `CREDITS.md` mentions cards and tabs that the Gallery layout replaced.

## Closed since the March version

| Concern | How |
|---|---|
| Shared temporary file | Unique names from `mkstemp` |
| `display_timer` not checked | Fixed list of values |
| Loose `samsungtvws` version | Pinned to 3.0.4 |
| Token next to the source code | Moved to `~/.cache/frame-tv-art/` |
| Error text placed in `innerHTML` | `innerHTML` is no longer used |
| Bulk upload miscounted | Replaced by the single queue |
| Pairing message on every failure | Server sends `pairing: true` |
| Header said "Samsung Frame 2024" | Removed |
| No automated tests | 48 tests |
| Picture addresses never released | Released when a picture leaves the queue |
| Page could claim an upload was showing | Showing it is a separate, checked request (`BUG_BASH.md` 35) |
| One token file shared by every TV | One file per TV address (`BUG_BASH.md` 36) |
