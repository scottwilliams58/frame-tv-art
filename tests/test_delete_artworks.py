"""Removing artworks: only what was asked for, and only reported once it is gone."""

import os
import sys
from unittest.mock import patch

import pytest

pytest.importorskip('samsungtvws.art')
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))
sys.path.insert(0, os.path.dirname(__file__))

import app as app_module  # noqa: E402
from fake_tv import FakeTVArt  # noqa: E402

IP = '192.168.50.7'


def delete(art, content_ids):
    """Returns (response, execute() options)."""
    options = {}

    class Conn:
        def execute(self, ip, fn, **kwargs):
            options.update(kwargs)
            return fn(art)

    with patch.object(app_module, 'get_tv_conn', lambda ip: Conn()):
        res = app_module.app.test_client().post(
            '/api/artworks/delete', json={'ip': IP, 'content_ids': content_ids})
    return res, options


def test_removes_only_the_chosen_artworks_in_one_unrepeated_request():
    art = FakeTVArt(artworks=['MY_F1', 'MY_F2', 'MY_F2', 'MY_F3'])
    res, options = delete(art, ['MY_F2', 'MY_F2', 'MY_F3'])
    assert res.get_json() == {'success': True, 'deleted': ['MY_F2', 'MY_F3'], 'kept': []}
    assert art.artworks == ['MY_F1']
    assert len(art.sent) == 1
    assert options['retry'] is False


def test_reports_artworks_the_tv_kept():
    art = FakeTVArt(artworks=['MY_F1', 'SAM-1'], locked=['SAM-1'])
    res, _ = delete(art, ['MY_F1', 'SAM-1'])
    assert res.get_json() == {'success': True, 'deleted': ['MY_F1'], 'kept': ['SAM-1']}


@pytest.mark.parametrize('content_ids', [None, [], 'MY_F1', [1], ['MY_F1', '../x'], ['']])
def test_bad_requests_never_reach_the_tv(content_ids):
    art = FakeTVArt(artworks=['MY_F1'])
    res, _ = delete(art, content_ids)
    assert res.status_code == 400
    assert art.sent == []


def test_no_answer_is_an_error_not_a_success():
    art = FakeTVArt(artworks=['MY_F1'])
    with patch.object(art, 'available', side_effect=TimeoutError('no answer')):
        res, _ = delete(art, ['MY_F1'])
    assert res.status_code == 502
    assert res.get_json()['success'] is False
