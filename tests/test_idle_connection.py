"""An idle connection the TV has dropped must be replaced before it is used."""

import os
import socket
import sys
import threading
from unittest.mock import patch

import pytest

websocket = pytest.importorskip('websocket')
pytest.importorskip('samsungtvws.art')
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

import app as app_module  # noqa: E402
from samsungtvws.art import SamsungTVArt  # noqa: E402

CLOSE_FRAME = b'\x88\x00'
TEXT_FRAME = b'\x81\x02{}'


def connect():
    """Return (art, tv_socket): a real client whose TV end the test controls."""
    ours, theirs = socket.socketpair()
    ws = websocket.WebSocket()
    ws.sock, ws.connected = ours, True
    ws.settimeout(5)
    art = SamsungTVArt('192.168.50.7')
    art.key_press_delay = 0
    art.connection = ws
    return art, theirs


@pytest.fixture
def tv(monkeypatch):
    monkeypatch.setattr(app_module, '_IDLE_CHECK_AFTER', 0)
    monkeypatch.setattr(app_module, '_PING_TIMEOUT', 0.3)
    conn = app_module.TVConnection()
    conn._art, tv_socket = connect()
    fresh = object()

    def reconnect(ip):
        conn._art = fresh

    with patch.object(conn, '_connect', side_effect=reconnect) as conn.reconnect:
        yield conn, tv_socket, fresh
    tv_socket.close()


def test_replaces_a_connection_the_tv_closed(tv):
    conn, tv_socket, fresh = tv
    tv_socket.sendall(CLOSE_FRAME)
    tv_socket.close()
    used = []
    # retry=False: uploads and removals get a live connection without being re-sent
    conn.execute('192.168.50.7', used.append, retry=False)
    assert used == [fresh]


def test_replaces_a_connection_that_went_silent(tv):
    conn, _, fresh = tv
    used = []
    conn.execute('192.168.50.7', used.append, retry=False)
    assert used == [fresh]


def test_keeps_a_connection_that_answers(tv):
    conn, tv_socket, _ = tv
    art = conn._art

    def answer():
        ping = tv_socket.recv(64)
        assert ping[0] == 0x89
        tv_socket.sendall(TEXT_FRAME + b'\x8a\x00')   # a stray event, then the pong

    thread = threading.Thread(target=answer)
    thread.start()
    used = []
    conn.execute('192.168.50.7', used.append, retry=False)
    thread.join()
    assert used == [art]
    conn.reconnect.assert_not_called()
    assert art.connection.gettimeout() == 5
