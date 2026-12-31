import os
import re
import base64
import json
import time
import ipaddress
import logging
import threading
import concurrent.futures
import contextlib
import glob
import shutil
import tempfile
from io import BytesIO
from flask import Flask, render_template, request, jsonify
from PIL import Image

# ── Logging ──────────────────────────────────────────────────────────────────
logging.basicConfig(
    level=logging.INFO,
    format='%(asctime)s  %(levelname)-8s  %(message)s',
    datefmt='%H:%M:%S',
)
logger = logging.getLogger(__name__)

# ── PIL decompression-bomb protection ────────────────────────────────────────
Image.MAX_IMAGE_PIXELS = 100_000_000

BASE_DIR = os.path.dirname(os.path.abspath(__file__))

# Keep Flask's instance folder (and the TV token) out of world-readable /tmp
_instance_path = os.path.expanduser('~/.cache/frame-tv-art')
os.makedirs(_instance_path, mode=0o700, exist_ok=True)

app = Flask(
    __name__,
    template_folder=os.path.join(BASE_DIR, 'templates'),
    static_folder=os.path.join(BASE_DIR, 'static'),
    instance_path=_instance_path,
)
app.config['MAX_CONTENT_LENGTH'] = 100 * 1024 * 1024  # 100 MB

UPLOAD_FOLDER = os.path.join(BASE_DIR, 'uploads')

# Bug #10 fix: store the token in the secure instance directory, not next to
# app.py where it could end up in a world-readable location or a git repo.
# Each TV has its own file next to this one, see _token_file(). This one is from
# older versions, which shared it between all TVs; it is still read, never written.
TOKEN_FILE = os.path.join(_instance_path, 'samsung_tv_token.txt')

os.makedirs(UPLOAD_FOLDER, exist_ok=True)


# ── Custom error handlers (return JSON, not HTML) ─────────────────────────────

@app.errorhandler(413)
def too_large(e):
    return jsonify({'success': False, 'error': 'Image file too large (max 100 MB)'}), 413


@app.errorhandler(400)
def bad_request(e):
    return jsonify({'success': False, 'error': 'Malformed request'}), 400


@app.after_request
def set_security_headers(resp):
    resp.headers['X-Frame-Options'] = 'DENY'
    resp.headers['X-Content-Type-Options'] = 'nosniff'
    resp.headers['Content-Security-Policy'] = (
        "default-src 'self'; "
        "script-src 'self' https://cdnjs.cloudflare.com https://unpkg.com; "
        "style-src 'self' https://cdnjs.cloudflare.com; "
        "img-src 'self' blob: data:; "
        "font-src 'self'"
    )
    resp.headers['Server'] = 'FrameArtApp'
    return resp


# ── Input validation helpers ──────────────────────────────────────────────────

def validate_ip(ip_str: str) -> bool:
    """Accept only routable IPv4/IPv6 addresses — no hostnames, loopback, or SSRF.

    Bug #11 fix: ipaddress.ip_address() previously accepted ::1 (IPv6 loopback)
    and link-local addresses.  We now explicitly reject those.
    """
    try:
        addr = ipaddress.ip_address(ip_str)
        if addr.is_loopback or addr.is_link_local or addr.is_multicast or addr.is_unspecified:
            return False
        return True
    except ValueError:
        return False


# Matte IDs and content IDs: alphanumeric, underscore, hyphen only.
_SAFE_ID_RE = re.compile(r'^[A-Za-z0-9_\-]+$')

def validate_matte_id(matte: str) -> bool:
    return matte == 'none' or bool(_SAFE_ID_RE.match(matte))


def validate_content_id(cid: str) -> bool:
    return bool(cid) and bool(_SAFE_ID_RE.match(cid))


_VALID_MOTION_TIMERS  = {'off', '5', '15', '30', '60', '120', '240'}
_VALID_MOTION_SENS    = {'1', '2', '3'}
_VALID_ARTMODE_MODES  = {'on', 'off'}
# Bug #12 fix: allowlist matching the HTML <select> options.
# 'off' stops the slideshow so the current artwork stays up.
_VALID_DISPLAY_TIMERS = {'off', '1', '3', '5', '10', '15', '30', '60', '180', '720', '1440'}

def validate_artmode_settings(s: dict) -> list:
    """Return a list of validation error strings (empty = all good)."""
    errors = []
    if 'brightness' in s:
        try:
            val = int(s['brightness'])
            if not (0 <= val <= 10):
                errors.append('brightness must be 0–10')
        except (TypeError, ValueError):
            errors.append('brightness must be an integer')
    # Bug #12 fix: was int()-only check with no range/allowlist.
    if 'display_timer' in s and str(s['display_timer']) not in _VALID_DISPLAY_TIMERS:
        valid = 'off, ' + ', '.join(sorted(_VALID_DISPLAY_TIMERS - {'off'}, key=int))
        errors.append(f'display_timer must be one of: {valid}')
    # The TV takes color temperature as a number, not a preset name.
    if 'color_temperature' in s:
        try:
            val = int(s['color_temperature'])
            if not (-5 <= val <= 5):
                errors.append('color_temperature must be -5 to 5')
        except (TypeError, ValueError):
            errors.append('color_temperature must be an integer')
    if 'shuffle' in s and not isinstance(s['shuffle'], bool):
        errors.append('shuffle must be a boolean')
    if 'motion_timer' in s and str(s['motion_timer']) not in _VALID_MOTION_TIMERS:
        errors.append(f"motion_timer must be one of {sorted(_VALID_MOTION_TIMERS)}")
    if 'motion_sensitivity' in s and str(s['motion_sensitivity']) not in _VALID_MOTION_SENS:
        errors.append('motion_sensitivity must be 1, 2, or 3')
    if 'brightness_sensor' in s and not isinstance(s['brightness_sensor'], bool):
        errors.append('brightness_sensor must be a boolean')
    return errors


# ── Reading the TV's answers ─────────────────────────────────────────────────

# TV item name -> the name the page and our POST endpoint use.
_SETTING_ALIASES = {'brightness_sensor_setting': 'brightness_sensor'}


def normalize_artmode_settings(raw) -> dict:
    """Flatten get_artmode_settings() into {name: value}.

    The TV may return a dict with a JSON-encoded 'data' list, a plain list, or
    a flat dict.
    """
    items = raw
    if isinstance(raw, dict):
        items = raw.get('data')
        if isinstance(items, str):
            try:
                items = json.loads(items)
            except json.JSONDecodeError:
                items = None
    if isinstance(items, list):
        settings = {i['item']: i.get('value')
                    for i in items if isinstance(i, dict) and 'item' in i}
    elif isinstance(raw, dict):
        settings = {k: v for k, v in raw.items()
                    if k not in ('event', 'request_id', 'id', 'data')}
    else:
        settings = {}
    return {_SETTING_ALIASES.get(k, k): v for k, v in settings.items()}


def normalize_slideshow(status) -> dict:
    """Turn the TV's slideshow status into our display_timer / shuffle values."""
    result = {}
    if isinstance(status, dict):
        if status.get('value') is not None:
            value = str(status['value'])
            result['display_timer'] = 'off' if value == '0' else value
        if status.get('type'):
            result['shuffle'] = status['type'] == 'shuffleslideshow'
    return result


def normalize_mattes(raw) -> list:
    """Turn get_matte_list() into [{'matte_type': str, 'color': [str, ...]}].

    samsungtvws 3.x returns {'matte_types': [...], 'matte_colors': [...]};
    a matte ID is '<type>_<color>'. Older versions returned a list.
    """
    def names(items, *keys):
        found = []
        for item in items or []:
            if isinstance(item, dict):
                item = next((item[k] for k in keys if item.get(k)), None)
            if isinstance(item, str) and item != 'none' and item not in found:
                found.append(item)
        return found

    if isinstance(raw, dict):
        colors = names(raw.get('matte_colors'), 'color', 'matte_color')
        return [{'matte_type': t, 'color': colors}
                for t in names(raw.get('matte_types'), 'matte_type', 'type', 'matte_id')]
    if isinstance(raw, list):
        result = []
        for item in raw:
            for t in names([item], 'matte_type', 'type', 'id'):
                own = item.get('color') if isinstance(item, dict) else None
                result.append({'matte_type': t,
                               'color': names(own) if isinstance(own, list) else []})
        return result
    return []


def _slideshow_call(art, new_api: str, legacy_api: str, **kwargs):
    """Call the 2022+ slideshow command, or the older one if the TV rejects it."""
    from samsungtvws.exceptions import ResponseError
    try:
        return getattr(art, new_api)(**kwargs)
    except ResponseError:
        return getattr(art, legacy_api)(**kwargs)


def _read_slideshow(art):
    """Return the slideshow status, or None if this TV doesn't report one."""
    from samsungtvws.exceptions import ResponseError
    try:
        return _slideshow_call(art, 'get_slideshow_status', 'get_auto_rotation_status')
    except ResponseError as e:
        logger.warning('TV did not report slideshow status: %s', e)
        return None


def _write_slideshow(art, shuffle, display_timer):
    """Change shuffle and/or display_timer, keeping whichever one is None.

    One TV command sets duration, order and category together, and the library
    defaults an omitted duration to 0 (slideshow off), so fill the gaps from the
    TV's current status.
    """
    status = _read_slideshow(art)
    current = normalize_slideshow(status)
    if display_timer is None:
        if 'display_timer' not in current:
            raise RuntimeError('TV did not report its current display time')
        display_timer = current['display_timer']
    if shuffle is None:
        shuffle = current.get('shuffle', False)
    kwargs = {
        'duration': 0 if str(display_timer) == 'off' else int(display_timer),
        'type': bool(shuffle),
    }
    category_id = (status or {}).get('category_id')
    if category_id:
        kwargs['category_id'] = category_id
    _slideshow_call(art, 'set_slideshow_status', 'set_auto_rotation_status', **kwargs)


# A real 2024 Frame never answered a display request sent about 2 s after another
# one, so leave this gap between them. The exact time it needs is a guess.
_SHOW_GAP = 3
# A display request normally answers in about a second; give up on a lost one early
# enough to repeat it within the page's time limit.
_SHOW_TIMEOUT = 8
_last_shown: dict = {}   # TV address -> time.monotonic() of its last display request
# TV address -> time.monotonic() when the user last asked for Art Mode
_asked_for_art: dict = {}


def _show_artwork(art, content_id):
    """Display an artwork, first letting the TV settle after the previous one."""
    wait = _last_shown.get(art.host, float('-inf')) + _SHOW_GAP - time.monotonic()
    if wait > 0:
        time.sleep(wait)
    _asked_for_art[art.host] = time.monotonic()
    try:
        art.select_image(content_id, show=True)
    finally:
        _last_shown[art.host] = time.monotonic()


# How long to watch for the TV switching itself into Art Mode after a save.
_ARTMODE_WATCH = 2
# The TV may still report "off" for a moment after being asked to turn Art Mode on.
_ARTMODE_SETTLE = 10


@contextlib.contextmanager
def _stay_out_of_art_mode(art, changes):
    """Undo it if changing settings makes the TV turn Art Mode on by itself.

    We never send an Art Mode command when saving, so a switch from off to on
    during a save is the TV's own doing, unless the user asked for it just before.
    """
    just_asked = (time.monotonic() - _asked_for_art.get(art.host, float('-inf'))
                  < _ARTMODE_SETTLE)
    was_off = not just_asked and art.get_artmode() == 'off'
    try:
        yield
    finally:
        if was_off:
            try:
                deadline = time.monotonic() + _ARTMODE_WATCH
                while art.get_artmode() != 'on':
                    if time.monotonic() >= deadline:
                        break
                    time.sleep(0.25)
                else:
                    logger.warning('TV turned Art Mode on after saving %s; turning it off',
                                   ', '.join(changes))
                    art.set_artmode('off')
            except Exception as e:
                # The settings themselves were handled; don't report them as failed.
                logger.warning('Could not restore Art Mode off: %s', e)


def _err(msg: str, exc=None) -> dict:
    """Log exc internally; return a sanitised JSON-safe error dict."""
    if exc is not None:
        logger.error('%s: %s', msg, exc)
    return {'success': False, 'error': msg}


# ── Library bug fix: token=None in WebSocket URL ──────────────────────────────
#
# samsungtvws 3.0.4 always appends &token=None to the wss:// URL when no token
# file exists.  Some Frame TV firmwares (including QN50LS03DAFXZA) respond with
# ms.channel.timeOut when they see the literal string "None" as the token value,
# but respond correctly (ms.channel.ready or ms.channel.unauthorized) when the
# token param is simply absent.
#
# Fix: subclass SamsungTVArt and override _format_websocket_url to omit the
# token query param entirely when no token is available.

class _FixedSamsungTVArt:
    """Mixin: omit &token= from WebSocket URL when _get_token() returns falsy."""

    _SSL_URL_NO_TOKEN = "wss://{host}:{port}/api/v2/channels/{app}?name={name}"

    def _format_websocket_url(self, app: str) -> str:
        from samsungtvws import helper as _tvws_helper
        token = self._get_token()
        if token:
            return super()._format_websocket_url(app)
        # No token — omit the param entirely so the TV shows a pairing dialog
        # instead of responding with ms.channel.timeOut.
        params = {
            "host": self.host,
            "port": self.port,
            "app": app,
            "name": _tvws_helper.serialize_string(self.name),
        }
        return self._SSL_URL_NO_TOKEN.format(**params)


# ── Pairing tokens ───────────────────────────────────────────────────────────

def _token_file(ip: str) -> str:
    """Where the token for the TV at this address is kept."""
    base, ext = os.path.splitext(TOKEN_FILE)
    return f"{base}_{re.sub(r'[^0-9A-Za-z.]', '_', ip)}{ext}"


def _find_token(ip: str) -> str:
    """Return the TV's token file, first filling it if this address is new.

    A new address may be a known TV that the router moved, so try a saved
    token rather than make that TV ask to pair again. If it is another TV, its
    refusal empties only its own file, and an empty file is not filled again.
    """
    path = _token_file(ip)
    if not os.path.exists(path):
        base, ext = os.path.splitext(TOKEN_FILE)
        known = [f for f in glob.glob(f'{glob.escape(base)}*{ext}') if os.path.getsize(f)]
        if known:
            # The older versions' file first: its TV may not have its own copy yet.
            source = TOKEN_FILE if TOKEN_FILE in known else max(known, key=os.path.getmtime)
            shutil.copyfile(source, path)
            os.chmod(path, 0o600)
    return path


# ── Persistent TV connection manager ─────────────────────────────────────────
#
# Samsung Frame TVs show a pairing dialog every time a NEW WebSocket connection
# is opened to the art-app channel.  We keep one persistent SamsungTVArt per
# IP, opened once and reused across all routes.

# 90 s covers both the pairing-dialog wait and the D2D image-transfer socket.
_CONNECT_TIMEOUT = 90
# Reduced socket timeout for normal API commands after the connection is
# established.  Bug #5 fix: previously all ops used the full 90 s timeout.
_OP_TIMEOUT = 20
_NOW_TIMEOUT = 6
# The TV drops idle connections. Before reusing one that sat unused this long,
# ping it and replace it unless the TV answers in time.
_IDLE_CHECK_AFTER = 5
_PING_TIMEOUT = 2


def _connection_answers(art) -> bool:
    """Ping the TV over art's WebSocket; False means the connection is unusable.

    art.is_alive() can't tell: it stays True after the TV closes its end, and the
    next command then fails with a parse error that doesn't look like a lost
    connection.
    """
    from websocket import ABNF
    ws = art.connection
    timeout = ws.gettimeout()
    try:
        ws.settimeout(_PING_TIMEOUT)
        ws.ping()
        deadline = time.monotonic() + _PING_TIMEOUT
        while time.monotonic() < deadline:
            # Events the TV sent while we were idle are skipped: replies are
            # matched by request ID, so nothing is waiting for them.
            opcode, _ = ws.recv_data_frame(control_frame=True)
            if opcode == ABNF.OPCODE_PONG:
                ws.settimeout(timeout)
                return True
            if opcode == ABNF.OPCODE_CLOSE:
                logger.info('TV closed the idle connection')
                return False
        logger.info('TV did not answer a ping')
    except Exception as e:
        logger.info('Idle connection is dead: %s', e or type(e).__name__)
    return False


class TVConnection:
    """Manages a single persistent WebSocket connection to a Samsung Frame TV."""

    def __init__(self):
        self._art = None
        self._lock = threading.Lock()
        self._last_used = 0.0

    # ------------------------------------------------------------------
    def execute(self, ip: str, fn, timeout: float = _OP_TIMEOUT + 5, retry: bool = True,
                retry_deadline: bool = False):
        """Run fn(art) using the live connection, reconnecting once on failure.

        Pass retry=False for non-idempotent calls (e.g. upload), where a
        timed-out first attempt may still have reached the TV.
        Pass retry_deadline=True to also retry when fn() ran out of time; use it
        only with a short timeout, because it can hold the lock for twice as long.

        Bug #1 fix: _connect() was previously called OUTSIDE the try/except,
        so connection-phase failures (TV refuses handshake, pairing timeout)
        bypassed the retry loop entirely.  Moving it inside the try block means
        both connection failures and fn() failures are handled uniformly.
        """
        with self._lock:
            for attempt in range(2):
                out_of_time = False
                try:
                    if self._art is None or not self._art.is_alive() or (
                            time.monotonic() - self._last_used >= _IDLE_CHECK_AFTER
                            and not _connection_answers(self._art)):
                        self._connect(ip)
                    # Not a `with` block: its exit waits for the worker, which
                    # would hold the lock past the deadline.
                    _ex = concurrent.futures.ThreadPoolExecutor(max_workers=1)
                    _fut = _ex.submit(fn, self._art)
                    try:
                        result = _fut.result(timeout=timeout)
                        self._last_used = time.monotonic()
                        return result
                    except concurrent.futures.TimeoutError:
                        out_of_time = True
                        self._close_art()
                        raise TimeoutError(f'TV did not respond within {timeout}s')
                    finally:
                        _ex.shutdown(wait=False)
                except Exception as e:
                    logger.warning('TV call failed (attempt %d): %s', attempt + 1, e)
                    self._close_art()
                    err_str = str(e).lower()
                    retriable = (
                        'unauthorized' not in type(e).__name__.lower()
                        and any(kw in err_str for kw in ('timeout', 'connection', 'channel', 'broken', 'pipe'))
                    )
                    if attempt == 0 and retry and (
                            retriable or (out_of_time and retry_deadline)):
                        time.sleep(1.5)
                        continue
                    raise

    # ------------------------------------------------------------------
    def _connect(self, ip: str):
        """Open a new WebSocket to the TV (caller must hold self._lock)."""
        try:
            from samsungtvws import SamsungTVArt
        except ImportError:
            raise RuntimeError(
                "samsungtvws is not installed. Run: pip install -r requirements.txt"
            )
        # Use _FixedSamsungTVArt which omits &token=None from the WebSocket URL.
        class _ArtTV(_FixedSamsungTVArt, SamsungTVArt):
            pass
        self._close_art()
        token_file = _find_token(ip)
        logger.info('Opening TV connection to %s (timeout=%ds)', ip, _CONNECT_TIMEOUT)
        art = _ArtTV(
            host=ip,
            port=8002,
            token_file=token_file,
            name='FrameArtApp',
            timeout=_CONNECT_TIMEOUT,
        )
        try:
            art.open()
        except Exception as _open_exc:
            # When the TV sends MS_CHANNEL_UNAUTHORIZED the library raises
            # UnauthorizedError without saving any token it may have included.
            # Two sub-cases:
            #  A) TV included a pending token in the UNAUTHORIZED response
            #     (some firmware versions do this before the user taps Allow).
            #     Save it so the next connect attempt carries it and the TV
            #     can match it to the accepted pairing.
            #  B) TV sent UNAUTHORIZED with no token — our stored token is
            #     stale/invalid.  Empty the file so the next connect starts fresh
            #     and triggers a proper pairing dialog instead of looping
            #     forever on the stale token.
            try:
                from samsungtvws.exceptions import UnauthorizedError as _UnauthErr
                if isinstance(_open_exc, _UnauthErr):
                    _resp = _open_exc.args[0] if _open_exc.args else {}
                    _new_token = (
                        _resp.get("data", {}).get("token")
                        if isinstance(_resp, dict) else None
                    )
                    if _new_token:
                        with open(token_file, "w") as _tf:
                            _tf.write(_new_token)
                        os.chmod(token_file, 0o600)
                        logger.info(
                            "Pairing token saved — accept the TV dialog then click Connect again"
                        )
                    else:
                        # Stale / rejected token — clear it so the next attempt
                        # presents a fresh pairing dialog.
                        open(token_file, "w").close()
                        logger.info("Stale token cleared — pairing dialog will appear on TV")
            except Exception:
                pass  # non-critical; user can still retry
            raise

        # Bug #5 fix: reduce the WebSocket socket timeout now that the connection
        # is established.  _CONNECT_TIMEOUT (90 s) was needed during open() for the
        # pairing dialog; normal commands need far less.  Note: art.timeout (still
        # 90 s) is separately used by the D2D upload socket, which we deliberately
        # leave long for large image transfers.
        try:
            art.connection.settimeout(_OP_TIMEOUT)
        except Exception:
            pass  # non-critical; 90 s is still safe if this fails

        if os.path.exists(token_file):
            os.chmod(token_file, 0o600)
        self._art = art
        logger.info('TV connection established to %s', ip)

    def _close_art(self):
        """Close the WebSocket. Caller must hold self._lock."""
        if self._art is not None:
            try:
                self._art.close()
            except Exception:
                pass
            self._art = None


# One TVConnection per IP — created on first use, reused thereafter.
_tv_conns: dict = {}
_tv_conns_lock = threading.Lock()


def get_tv_conn(ip: str) -> TVConnection:
    with _tv_conns_lock:
        if ip not in _tv_conns:
            _tv_conns[ip] = TVConnection()
        return _tv_conns[ip]


# ── Routes ────────────────────────────────────────────────────────────────────
# Bug #6 fix: all error responses previously returned HTTP 200.
# Validation errors now return 400, TV communication failures return 502.

@app.route('/')
def index():
    return render_template('index.html')


@app.route('/api/connect', methods=['POST'])
def connect():
    data = request.get_json()
    ip = (data or {}).get('ip', '').strip()
    if not ip:
        return jsonify(_err('IP address is required')), 400
    if not validate_ip(ip):
        return jsonify(_err('Invalid IP address')), 400

    try:
        from samsungtvws import SamsungTVArt
    except ImportError:
        return jsonify(_err('samsungtvws is not installed')), 500

    try:
        # supported() uses REST (HTTP) — no WebSocket, no pairing prompt.
        class _ArtTV(_FixedSamsungTVArt, SamsungTVArt):
            pass
        art_check = _ArtTV(host=ip, port=8002, token_file=_token_file(ip),
                           name='FrameArtApp', timeout=10)
        supported = art_check.supported()

        artmode = None
        if supported:
            artmode = get_tv_conn(ip).execute(ip, lambda a: a.get_artmode())

        return jsonify({'success': True, 'art_supported': supported, 'artmode': artmode})

    except Exception as e:
        # Bug #8 fix: distinguish pairing/auth failures so the client can show
        # the right hint without relying on fragile regex matching of error text.
        err_type = type(e).__name__.lower()
        err_str  = str(e).lower()
        is_pairing = (
            'unauthorized' in err_type
            or any(kw in err_str for kw in ('unauthorized', 'token', 'pair', 'denied'))
        )
        if is_pairing:
            return jsonify({
                'success': False,
                'error':   'TV pairing required — check your TV screen.',
                'pairing': True,
            }), 401
        logger.error('connect: %s', e)
        return jsonify(_err('Could not connect to TV', e)), 502


@app.route('/api/upload', methods=['POST'])
def upload():
    data = request.get_json()
    ip        = (data or {}).get('ip', '').strip()
    image_b64 = (data or {}).get('image', '')
    matte     = (data or {}).get('matte', 'none')

    if not ip:
        return jsonify(_err('TV IP address is required')), 400
    if not validate_ip(ip):
        return jsonify(_err('Invalid IP address')), 400
    if not image_b64:
        return jsonify(_err('No image data provided')), 400
    if not validate_matte_id(str(matte)):
        return jsonify(_err('Invalid matte identifier')), 400

    # Strip data URL prefix
    if ',' in image_b64:
        image_b64 = image_b64.split(',', 1)[1]

    try:
        raw = base64.b64decode(image_b64)
        img = Image.open(BytesIO(raw))
        img = img.convert('RGB')
    except Image.DecompressionBombError as e:
        return jsonify(_err('Image is too large to process safely', e)), 400
    except Exception as e:
        return jsonify(_err('Invalid image data', e)), 400

    fd, temp_path = tempfile.mkstemp(suffix='.jpg', dir=UPLOAD_FOLDER)
    os.close(fd)
    try:
        img.save(temp_path, 'JPEG', quality=95, optimize=True)

        def do_upload(a):
            # upload() transfers the full JPEG over a D2D socket whose timeout is
            # _CONNECT_TIMEOUT (90 s); the execute() deadline below matches it.
            return a.upload(temp_path, matte=matte)

        # retry=False: a timed-out upload may already be on the TV.
        content_id = get_tv_conn(ip).execute(
            ip, do_upload, timeout=_CONNECT_TIMEOUT + 5, retry=False)
        return jsonify({'success': True, 'content_id': content_id})
    except Exception as e:
        return jsonify(_err('Upload to TV failed', e)), 502
    finally:
        if os.path.exists(temp_path):
            os.remove(temp_path)


@app.route('/api/artworks', methods=['GET'])
def artworks():
    ip = request.args.get('ip', '').strip()
    if not ip:
        return jsonify(_err('IP address is required')), 400
    if not validate_ip(ip):
        return jsonify(_err('Invalid IP address')), 400
    try:
        items = get_tv_conn(ip).execute(ip, lambda a: a.available() or [])
        return jsonify({'success': True, 'artworks': items})
    except Exception as e:
        return jsonify(_err('Could not fetch artwork list', e)), 502


@app.route('/api/now', methods=['GET'])
def now_showing():
    """Whether Art Mode is on, and which artwork the TV is set to."""
    ip = request.args.get('ip', '').strip()
    if not ip:
        return jsonify(_err('IP address is required')), 400
    if not validate_ip(ip):
        return jsonify(_err('Invalid IP address')), 400

    from samsungtvws.exceptions import ResponseError

    def read(a):
        mode = a.get_artmode()
        try:
            current = a.get_current() or {}
        except ResponseError as e:
            logger.warning('TV did not report its current artwork: %s', e)
            current = {}
        return mode, current.get('content_id')

    try:
        # The page works without this, so don't hold up other calls for long.
        mode, content_id = get_tv_conn(ip).execute(
            ip, read, timeout=_NOW_TIMEOUT, retry=False)
        return jsonify({'success': True, 'artmode': mode, 'content_id': content_id})
    except Exception as e:
        return jsonify(_err('Could not read what the TV is showing', e)), 502


@app.route('/api/artworks/thumbnails', methods=['GET'])
def artwork_thumbnails():
    ip      = request.args.get('ip',  '').strip()
    ids_raw = request.args.get('ids', '').strip()
    if not ip or not ids_raw:
        return jsonify(_err('ip and ids required')), 400
    if not validate_ip(ip):
        return jsonify(_err('Invalid IP address')), 400
    id_list = [i.strip() for i in ids_raw.split(',') if i.strip()][:12]
    for cid in id_list:
        if not validate_content_id(cid):
            return jsonify(_err(f'Invalid content_id: {cid}')), 400

    try:
        # get_thumbnail() gets no answer from 2024 Frames; the list call does.
        files = get_tv_conn(ip).execute(
            ip, lambda a: a.get_thumbnail_list(id_list), retry=False)
    except Exception as e:
        return jsonify(_err('Could not fetch thumbnails', e)), 502

    # Files come back named "<content_id>.jpg".
    thumbnails = {
        os.path.splitext(name)[0]:
            'data:image/jpeg;base64,' + base64.b64encode(bytes(data)).decode()
        for name, data in files.items()
    }
    return jsonify({'success': True, 'thumbnails': thumbnails})


@app.route('/api/select', methods=['POST'])
def select():
    data = request.get_json()
    ip         = (data or {}).get('ip', '').strip()
    content_id = (data or {}).get('content_id', '').strip()
    if not ip:
        return jsonify(_err('IP address is required')), 400
    if not validate_ip(ip):
        return jsonify(_err('Invalid IP address')), 400
    if not validate_content_id(content_id):
        return jsonify(_err('Invalid content ID')), 400
    try:
        # Showing the same artwork twice is harmless, so repeat it if it gets lost.
        get_tv_conn(ip).execute(ip, lambda a: _show_artwork(a, content_id),
                                timeout=_SHOW_GAP + _SHOW_TIMEOUT, retry_deadline=True)
        return jsonify({'success': True})
    except Exception as e:
        return jsonify(_err('Could not select artwork', e)), 502


@app.route('/api/artworks/delete', methods=['POST'])
def delete_artworks():
    data = request.get_json()
    ip          = (data or {}).get('ip', '').strip()
    content_ids = (data or {}).get('content_ids')
    if not ip:
        return jsonify(_err('IP address is required')), 400
    if not validate_ip(ip):
        return jsonify(_err('Invalid IP address')), 400
    if not isinstance(content_ids, list) or not content_ids:
        return jsonify(_err('No artworks selected')), 400
    if not all(isinstance(c, str) and validate_content_id(c) for c in content_ids):
        return jsonify(_err('Invalid content ID')), 400
    content_ids = list(dict.fromkeys(content_ids))

    from samsungtvws.exceptions import ResponseError

    def do_delete(a):
        try:
            a.delete_list(content_ids)
        except ResponseError as e:
            # One artwork the TV won't delete can fail a batch that partly worked.
            logger.warning('TV rejected part of a delete: %s', e)
        # The list shows what was really deleted; the TV's reply may not.
        left = {i.get('content_id') for i in a.available() or []}
        return [c for c in content_ids if c in left]

    try:
        # retry=False: never re-send a delete the user confirmed once.
        kept = get_tv_conn(ip).execute(
            ip, do_delete, timeout=2 * _OP_TIMEOUT + 5, retry=False)
    except Exception as e:
        return jsonify(_err('Could not confirm the removal with the TV', e)), 502
    deleted = [c for c in content_ids if c not in kept]
    return jsonify({'success': True, 'deleted': deleted, 'kept': kept})


@app.route('/api/artmode', methods=['POST'])
def artmode():
    data = request.get_json()
    ip   = (data or {}).get('ip', '').strip()
    mode = (data or {}).get('mode', 'on')
    if not ip:
        return jsonify(_err('IP address is required')), 400
    if not validate_ip(ip):
        return jsonify(_err('Invalid IP address')), 400
    if mode not in _VALID_ARTMODE_MODES:
        return jsonify(_err('mode must be "on" or "off"')), 400
    try:
        def do_set(a):
            if mode == 'on':
                _asked_for_art[a.host] = time.monotonic()
            else:
                _asked_for_art.pop(a.host, None)
            a.set_artmode(mode)

        get_tv_conn(ip).execute(ip, do_set)
        return jsonify({'success': True})
    except Exception as e:
        return jsonify(_err('Could not change Art Mode', e)), 502


@app.route('/api/artmode/settings', methods=['GET'])
def get_artmode_settings():
    ip = request.args.get('ip', '').strip()
    if not ip:
        return jsonify(_err('IP required')), 400
    if not validate_ip(ip):
        return jsonify(_err('Invalid IP address')), 400
    try:
        def do_get(a):
            settings = normalize_artmode_settings(a.get_artmode_settings())
            settings.update(normalize_slideshow(_read_slideshow(a)))
            return settings

        settings = get_tv_conn(ip).execute(ip, do_get)
        return jsonify({'success': True, 'settings': settings})
    except Exception as e:
        return jsonify(_err('Could not fetch Art Mode settings', e)), 502


@app.route('/api/mattes', methods=['GET'])
def get_mattes():
    """Return the TV's supported matte types and colour variants.

    Inspired by NickWaterton/samsung-tv-ws-api (LGPL-3.0).  See CREDITS.md.
    """
    ip = request.args.get('ip', '').strip()
    if not ip:
        return jsonify(_err('IP required')), 400
    if not validate_ip(ip):
        return jsonify(_err('Invalid IP address')), 400
    try:
        result = get_tv_conn(ip).execute(ip, lambda a: a.get_matte_list())
        return jsonify({'success': True, 'mattes': normalize_mattes(result)})
    except Exception as e:
        return jsonify(_err('Could not fetch matte list', e)), 502


@app.route('/api/artmode/settings', methods=['POST'])
def set_artmode_settings():
    data = request.get_json()
    ip = (data or {}).get('ip', '').strip()
    # Copy so we can pop motion/sensor fields without mutating the original
    settings = dict((data or {}).get('settings', {}))
    if not ip:
        return jsonify(_err('IP required')), 400
    if not validate_ip(ip):
        return jsonify(_err('Invalid IP address')), 400
    if not settings:
        return jsonify(_err('No settings provided')), 400

    errors = validate_artmode_settings(settings)
    if errors:
        return jsonify(_err('; '.join(errors))), 400

    changes = sorted(settings)

    # These are sent via dedicated TV commands, not set_artmode_settings().
    # API insight from NickWaterton/samsung-tv-ws-api — see CREDITS.md.
    motion_timer       = settings.pop('motion_timer', None)
    motion_sensitivity = settings.pop('motion_sensitivity', None)
    brightness_sensor  = settings.pop('brightness_sensor', None)

    # Pop individual settings from dict for targeted method dispatch.
    # The samsungtvws library does not expose a set_artmode_settings(); we must
    # call each setter individually.
    brightness = settings.pop('brightness', None)
    color_temperature = settings.pop('color_temperature', None)
    shuffle    = settings.pop('shuffle', None)
    display_timer = settings.pop('display_timer', None)

    try:
        def do_set(a):
            if brightness is not None:
                a.set_brightness(int(brightness))
            if color_temperature is not None:
                a.set_color_temperature(int(color_temperature))
            if shuffle is not None or display_timer is not None:
                _write_slideshow(a, shuffle, display_timer)
            if motion_timer is not None:
                a.set_motion_timer(str(motion_timer))
            if motion_sensitivity is not None:
                a.set_motion_sensitivity(str(motion_sensitivity))
            if brightness_sensor is not None:
                a.set_brightness_sensor_setting(brightness_sensor)

        def save(a):
            with _stay_out_of_art_mode(a, changes):
                do_set(a)

        get_tv_conn(ip).execute(ip, save)
        return jsonify({'success': True})
    except Exception as e:
        return jsonify(_err('Could not save Art Mode settings', e)), 502


if __name__ == '__main__':
    port  = int(os.environ.get('PORT', 5001))
    # Default to localhost-only. Set FRAME_TV_HOST=0.0.0.0 only if you need
    # LAN access from another device (and accept the security trade-off).
    host  = os.environ.get('FRAME_TV_HOST', '127.0.0.1')
    debug = os.environ.get('FLASK_DEBUG', '0') == '1'
    logger.info('Starting on http://%s:%d  (debug=%s)', host, port, debug)
    app.run(debug=debug, port=port, host=host, threaded=True)
