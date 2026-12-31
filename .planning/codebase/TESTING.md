# Testing

_Checked against the code on 2026-12-31 : 48 tests pass._

## Running

```
python3 -m pip install -r requirements.txt pytest
python3 -m pytest tests/ -v
```

No TV is needed. The suite takes a few seconds. There is no CI, so run it before merging.

Six of the seven test files need `samsungtvws` and skip themselves without it, so check that nothing was skipped.

## What is covered

| File | Covers |
|---|---|
| `test_retry_logic.py` | `TVConnection.execute()`: what is retried, pairing errors never are, and the deadline frees the lock |
| `test_idle_connection.py` | Replacing a connection the TV closed or stopped answering, using a real socket pair |
| `test_artmode_settings.py` | Reading and saving settings, slideshow gaps and the older command, validation, mattes, thumbnails, `/api/now`, and leaving Art Mode as it was |
| `test_delete_artworks.py` | One unrepeated request, reporting artworks the TV kept, bad input, no answer |
| `test_show_artwork.py` | Spacing between display requests, and repeating a lost one |
| `test_tokens.py` | One pairing prompt per TV when switching, upgrading, or changing address |
| `test_upload.py` | An upload only sends the picture and removes its temporary file |

## The fake TV

`tests/fake_tv.py` has `FakeTVArt`: the real `SamsungTVArt` class with its network calls replaced. The library's own request building and parsing still run.

Useful switches:

| Option | Imitates |
|---|---|
| `legacy_slideshow=True` | A TV that rejects the newer slideshow command |
| `artworks=[...]` | Art on the TV; repeats allowed |
| `locked=[...]` | Art the TV won't delete |
| `switches_itself_on` | A TV that turns Art Mode on when settings change |
| `sent` | Every change or removal request, in order |

Its answers follow what the library parses, not recordings from a real TV. A passing test shows the app's logic is right, not that the TV agrees.

## Patterns

- Route tests use `app.test_client()` with `get_tv_conn` patched.
- Shorten waits by patching constants such as `_IDLE_CHECK_AFTER`, so tests stay fast.
- Test the failure that caused a bug, and check what was sent to the TV as well as the reply.

## Not covered

- The page: `app.js` has no automated tests.
- The upload route: bad images and the size limits.
- `/api/connect`, including the pairing answer.
- `validate_ip()`.
- The launchers.

Bad uploads and `validate_ip()` would be the easiest gaps to close, since neither needs new fake TV behaviour.

## Checking on a real TV

Connection, pairing and timing can only be proven on the TV.

- **Pairing or token changes:** follow the six steps in `CLAUDE.md`. The TV must ask exactly once.
- **Everything else:** connect, show two artworks in quick succession, upload with a matte, change a setting with Art Mode off and then on, and leave the app idle before clicking again.
- **Removal:** never remove someone's art as a test unless they chose the artwork.

`BUG_BASH.md` marks which fixes were checked on a real TV. `TEST_REPORT.md` is a manual report from 2026-03-02 and describes an older version of the app.
