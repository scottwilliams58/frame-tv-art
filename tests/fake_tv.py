"""A pretend Frame TV: the real samsungtvws client with its network calls replaced.

The answers follow the shapes samsungtvws 3.0.4 parses. They have not been
compared with a real TV.
"""

import json

from samsungtvws.art import SamsungTVArt
from samsungtvws.exceptions import ResponseError


class FakeTVArt(SamsungTVArt):
    def __init__(self, *args, legacy_slideshow=False, artworks=(), locked=(), **kwargs):
        super().__init__(*args or ('192.168.50.7',), **kwargs)
        self.legacy_slideshow = legacy_slideshow
        self.artmode = 'on'
        self.switches_itself_on = False   # turn Art Mode on when a setting changes
        self.current = None              # artwork on screen; None: the TV won't say
        self.artworks = list(artworks)   # content IDs, repeats allowed
        self.locked = set(locked)        # IDs the TV refuses to delete
        self.sent = []   # every set_* and delete request, in order
        self.settings = {
            'brightness': '7', 'color_temperature': '-2', 'motion_timer': '30',
            'motion_sensitivity': '3', 'brightness_sensor_setting': 'on',
        }
        self.slideshow = {'value': '15', 'type': 'shuffleslideshow', 'category_id': 'MY-C0004'}

    def _request_json(self, request, *, wait_for_sub_event=None, **params):
        if request.startswith(('set_', 'delete_')):
            self.sent.append((request, params))
        if request.endswith('slideshow_status') and self.legacy_slideshow:
            raise ResponseError(f'`{request}` request failed with error number -1')
        if request == 'get_artmode_status':
            return {'value': self.artmode}
        if request == 'set_artmode_status':
            self.artmode = params['value']
            return {}
        if request.startswith('set_') and self.switches_itself_on:
            self.artmode = 'on'
        if request == 'get_current_artwork':
            if self.current is None:
                raise ResponseError(f'`{request}` request failed with error number -1')
            return {'content_id': self.current}
        if request == 'select_image':
            self.current, self.artmode = params['content_id'], 'on'
            return {}
        if request == 'get_content_list':
            return {'content_list': json.dumps([{'content_id': c} for c in self.artworks])}
        if request == 'delete_image_list':
            ids = {i['content_id'] for i in params['content_id_list']}
            self.artworks = [c for c in self.artworks if c not in ids - self.locked]
            if ids & self.locked:
                raise ResponseError(f'`{request}` request failed with error number -1')
            return {'content_id_list': json.dumps(params['content_id_list'])}
        if request == 'get_artmode_settings':
            items = [{'item': k, 'value': v} for k, v in self.settings.items()]
            return {'event': 'artmode_settings', 'data': json.dumps(items)}
        if request in ('get_slideshow_status', 'get_auto_rotation_status'):
            return dict(self.slideshow)
        if request in ('set_slideshow_status', 'set_auto_rotation_status'):
            self.slideshow = dict(params)
        elif request == 'get_matte_list':
            return {
                'matte_type_list': json.dumps(
                    [{'matte_type': 'none'}, {'matte_type': 'modern'}, {'matte_type': 'shadowbox'}]),
                'matte_color_list': json.dumps([{'color': 'black'}, {'color': 'polar'}]),
            }
        elif request.startswith('set_'):
            self.settings[request[len('set_'):]] = params.get('value')
        return {}

    def get_thumbnail_list(self, content_id_list=None):
        # A real 2024 Frame names each file "<content_id>.jpg".
        return {f'{cid}.jpg': bytearray(b'jpeg') for cid in content_id_list}
