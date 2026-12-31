"""Displaying artworks on a TV that ignores requests sent too close together."""

import os
import sys
import time
from unittest.mock import patch

import pytest

pytest.importorskip('samsungtvws.art')
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))
sys.path.insert(0, os.path.dirname(__file__))

import app as app_module  # noqa: E402
from fake_tv import FakeTVArt  # noqa: E402

IP = '192.168.50.7'
SETTLE = 0.2   # how long this pretend TV ignores display requests after one


class SlowTV(FakeTVArt):
    ignore_next = False

    def __init__(self):
        super().__init__()
        self.shown, self.last = [], float('-inf')

    def is_alive(self):
        return True

    def close(self):
        pass

    def select_image(self, content_id, category=None, show=True):
        too_soon = time.monotonic() - self.last < SETTLE
        if too_soon or self.ignore_next:
            self.ignore_next = False
            time.sleep(1)   # no reply; the app's deadline ends the wait
            return
        self.last = time.monotonic()
        self.shown.append(content_id)


@pytest.fixture
def tv(monkeypatch):
    monkeypatch.setattr(app_module, '_SHOW_GAP', SETTLE + 0.05)
    monkeypatch.setattr(app_module, '_SHOW_TIMEOUT', 0.2)
    monkeypatch.setattr(app_module, '_last_shown', {})
    art, conn = SlowTV(), app_module.TVConnection()

    def connect(ip):
        conn._art = art
        art.connects = getattr(art, 'connects', 0) + 1

    with patch.object(conn, '_connect', side_effect=connect), \
            patch.object(app_module, 'get_tv_conn', lambda ip: conn):
        yield art


def show(content_id):
    return app_module.app.test_client().post(
        '/api/select', json={'ip': IP, 'content_id': content_id}).status_code


def test_quick_picks_are_spaced_out(tv):
    assert [show('MY_F1'), show('MY_F2')] == [200, 200]
    assert tv.shown == ['MY_F1', 'MY_F2']
    assert tv.connects == 1, 'neither pick should have needed a retry'


def test_a_lost_request_is_repeated(tv):
    tv.ignore_next = True
    assert show('MY_F1') == 200
    assert tv.shown == ['MY_F1']
    assert tv.connects == 2
