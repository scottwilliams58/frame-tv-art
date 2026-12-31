"""Uploading only sends the picture; showing it is a separate, checked request."""

import base64
import io
import os
import sys

import pytest

pytest.importorskip('samsungtvws.art')
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))
sys.path.insert(0, os.path.dirname(__file__))

import app as app_module  # noqa: E402
from fake_tv import FakeTVArt  # noqa: E402
from PIL import Image  # noqa: E402

IP = '192.168.50.7'


class TV(FakeTVArt):
    def upload(self, path, matte=None):
        self.artworks.append('MY_F9')
        return 'MY_F9'


class Conn:
    def __init__(self, art):
        self.art = art

    def execute(self, ip, fn, **kwargs):
        return fn(self.art)


def test_upload_leaves_showing_to_the_select_route(monkeypatch, tmp_path):
    tv = TV()
    monkeypatch.setattr(app_module, 'UPLOAD_FOLDER', str(tmp_path))
    monkeypatch.setattr(app_module, 'get_tv_conn', lambda ip: Conn(tv))
    picture = io.BytesIO()
    Image.new('RGB', (16, 9)).save(picture, 'PNG')
    res = app_module.app.test_client().post('/api/upload', json={
        'ip': IP, 'image': base64.b64encode(picture.getvalue()).decode()})
    assert res.get_json() == {'success': True, 'content_id': 'MY_F9'}
    assert tv.artworks == ['MY_F9']
    assert tv.current is None, 'a failed display would go unreported here'
    assert not list(tmp_path.iterdir()), 'the temporary file should be removed'
