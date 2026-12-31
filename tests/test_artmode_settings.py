"""Settings and mattes: what the page reads from the TV and what Save sends back."""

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


class Conn:
    def __init__(self, art):
        self.art = art

    def execute(self, ip, fn, **kwargs):
        return fn(self.art)


@pytest.fixture
def tv():
    art = FakeTVArt()
    with patch.object(app_module, 'get_tv_conn', lambda ip: Conn(art)):
        yield art


@pytest.fixture
def client():
    return app_module.app.test_client()


def save(client, **settings):
    return client.post('/api/artmode/settings', json={'ip': IP, 'settings': settings})


def test_reads_every_setting_the_page_shows(tv, client):
    settings = client.get(f'/api/artmode/settings?ip={IP}').get_json()['settings']
    assert settings == {
        'brightness': '7', 'color_temperature': '-2', 'motion_timer': '30',
        'motion_sensitivity': '3', 'brightness_sensor': 'on',
        'display_timer': '15', 'shuffle': True,
    }


def test_save_sends_only_what_was_given(tv, client):
    assert save(client, color_temperature=3).status_code == 200
    assert tv.sent == [('set_color_temperature', {'value': 3})]


@pytest.mark.parametrize('change, expected', [
    ({'shuffle': False}, {'value': '15', 'type': 'slideshow'}),
    ({'display_timer': '60'}, {'value': '60', 'type': 'shuffleslideshow'}),
    ({'display_timer': 'off'}, {'value': 'off', 'type': 'shuffleslideshow'}),
])
def test_slideshow_change_keeps_the_rest(tv, client, change, expected):
    assert save(client, **change).status_code == 200
    assert tv.slideshow == {**expected, 'category_id': 'MY-C0004'}


def test_slideshow_falls_back_to_the_older_command(tv, client):
    tv.legacy_slideshow = True
    assert save(client, shuffle=False).status_code == 200
    assert tv.sent[-1][0] == 'set_auto_rotation_status'
    assert tv.slideshow['value'] == '15'


@pytest.mark.parametrize('bad', [
    {'color_temperature': 'warm1'}, {'color_temperature': 6}, {'display_timer': '2'},
])
def test_rejects_values_the_tv_does_not_take(tv, client, bad):
    assert save(client, **bad).status_code == 400
    assert tv.sent == []


def test_mattes_pair_each_type_with_each_color(tv, client):
    mattes = client.get(f'/api/mattes?ip={IP}').get_json()['mattes']
    assert mattes == [
        {'matte_type': 'modern', 'color': ['black', 'polar']},
        {'matte_type': 'shadowbox', 'color': ['black', 'polar']},
    ]


def test_mattes_accept_the_older_list_answer():
    assert app_module.normalize_mattes(['none', 'modern_black', {'matte_type': 'panel', 'color': ['sand']}]) == [
        {'matte_type': 'modern_black', 'color': []},
        {'matte_type': 'panel', 'color': ['sand']},
    ]


def test_brightness_zero_is_valid(tv, client):
    assert save(client, brightness=0).get_json()['success']
    assert tv.settings['brightness'] == 0


def test_thumbnails_are_keyed_by_content_id(tv, client):
    data = client.get(f'/api/artworks/thumbnails?ip={IP}&ids=MY_F0002,MY_F0003').get_json()
    assert set(data['thumbnails']) == {'MY_F0002', 'MY_F0003'}
    assert data['thumbnails']['MY_F0002'].startswith('data:image/jpeg;base64,')


@pytest.mark.parametrize('switches_itself_on', [True, False])
@pytest.mark.parametrize('mode', ['on', 'off'])
def test_save_leaves_art_mode_as_it_was(tv, client, monkeypatch, mode, switches_itself_on):
    monkeypatch.setattr(app_module, '_ARTMODE_WATCH', 0)
    tv.artmode = mode
    tv.switches_itself_on = switches_itself_on
    assert save(client, brightness=4).status_code == 200
    assert tv.artmode == mode


def test_save_right_after_turning_art_mode_on_keeps_it_on(tv, client, monkeypatch):
    monkeypatch.setattr(app_module, '_ARTMODE_WATCH', 0)
    monkeypatch.setattr(app_module, '_asked_for_art', {})
    tv.artmode = 'off'
    assert client.post('/api/artmode', json={'ip': IP, 'mode': 'on'}).status_code == 200
    # A real TV may still answer "off" for a moment, then switch.
    tv.artmode, tv.switches_itself_on = 'off', True
    assert save(client, brightness=4).status_code == 200
    assert tv.artmode == 'on'


@pytest.mark.parametrize('current', ['MY_F0002', None])
def test_now_reports_art_mode_even_if_the_artwork_is_unknown(tv, client, current):
    tv.artmode, tv.current = 'off', current
    data = client.get(f'/api/now?ip={IP}').get_json()
    assert data == {'success': True, 'artmode': 'off', 'content_id': current}
