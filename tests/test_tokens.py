"""Pairing tokens: each TV keeps its own, so switching TVs doesn't ask again."""

import os
import sys

import pytest

pytest.importorskip('samsungtvws.art')
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

import app as app_module  # noqa: E402
from samsungtvws.art import SamsungTVArt  # noqa: E402
from samsungtvws.exceptions import UnauthorizedError  # noqa: E402

A, B = '192.168.50.7', '192.168.50.8'


class Network:
    """TVs that each accept only a token they issued, and reject any other."""

    def __init__(self, *ips):
        self.issued = {ip: set() for ip in ips}
        self.prompts = []   # address of each TV that asked the user, in order

    def open(self, art):
        token = art._get_token()
        if token and token not in self.issued[art.host]:
            raise UnauthorizedError({'event': 'ms.channel.unauthorized'})
        if not token:
            self.prompts.append(art.host)   # and the user chooses Allow
            token = f'{art.host}-{len(self.prompts)}'
            self.issued[art.host].add(token)
            art._set_token(token)


@pytest.fixture
def tvs(monkeypatch, tmp_path):
    network = Network(A, B)
    monkeypatch.setattr(app_module, 'TOKEN_FILE', str(tmp_path / 'samsung_tv_token.txt'))
    monkeypatch.setattr(SamsungTVArt, 'open', lambda art: network.open(art))
    return network


def connect(ip):
    """Connect as a freshly started app would, trying again after a refusal."""
    for _ in range(2):
        try:
            return app_module.TVConnection()._connect(ip)
        except UnauthorizedError:
            pass
    pytest.fail(f'{ip} kept refusing')


def test_switching_between_two_tvs_asks_each_once(tvs):
    for ip in (A, B, A, B, A):
        connect(ip)
    assert tvs.prompts == [A, B]


def test_a_token_from_an_older_version_still_works(tvs, tmp_path):
    tvs.issued[A].add('old')
    (tmp_path / 'samsung_tv_token.txt').write_text('old')
    connect(B)   # tries the old token, is refused, then pairs
    connect(A)
    assert tvs.prompts == [B]


def test_a_tv_that_changes_address_is_not_asked_again(tvs):
    connect(A)
    tvs.issued[B] = tvs.issued[A]   # the router gave the same TV address B
    connect(B)
    assert tvs.prompts == [A]


def test_token_files_are_private(tvs, tmp_path):
    connect(A)
    connect(B)
    files = list(tmp_path.iterdir())
    assert len(files) == 2
    assert {f.stat().st_mode & 0o777 for f in files} == {0o600}


def test_an_address_cannot_name_a_file_elsewhere():
    path = app_module._token_file('fd00::1%/../../x')
    assert os.path.dirname(path) == os.path.dirname(app_module.TOKEN_FILE)
