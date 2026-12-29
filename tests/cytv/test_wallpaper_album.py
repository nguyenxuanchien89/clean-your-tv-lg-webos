import base64
import hashlib
import http.server
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

os.environ.setdefault('QT_QPA_PLATFORM', 'offscreen')
HAS_QT = importlib.util.find_spec('PySide6') is not None
if HAS_QT:
    from PySide6.QtGui import QColor, QImage
    from PySide6.QtWidgets import QApplication
    from cytv import wallpaper as w
    from cytv.wallpaper_gui import WallpaperDialog


def _save_image(path, width, height, color='#3a6482'):
    image = QImage(width, height, QImage.Format.Format_RGB32)
    image.fill(QColor(color))
    assert image.save(str(path))
    return path


@unittest.skipUnless(HAS_QT, 'Optional desktop Qt dependency is not installed')
class WallpaperAlbumTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.app = QApplication.instance() or QApplication([])

    def test_prepare_album_photo_preserves_portrait_scales_oversized_and_optional_crop(self):
        with tempfile.TemporaryDirectory() as tmp:
            portrait = _save_image(Path(tmp) / 'portrait.png', 1000, 1500, '#447799')
            env = w.prepare_album_photo(portrait, crop_16_9=False)
            self.assertEqual(env['schemaVersion'], 1)
            self.assertEqual(env['kind'], 'wallpaper')
            self.assertEqual(env['source'], 'cytv')
            self.assertEqual(env['mediaKind'], 'photo')
            self.assertEqual(env['variants'], [])
            self.assertEqual((env['image']['width'], env['image']['height']), (1000, 1500))
            self.assertEqual(env['image']['mediaType'], 'image/jpeg')
            raw = base64.b64decode(env['image']['data'], validate=True)
            self.assertEqual(len(raw), env['image']['size'])
            self.assertLessEqual(len(raw), w.IMAGE_LIMIT)
            self.assertEqual(hashlib.sha256(raw).hexdigest(), env['image']['sha256'])

            # Oversized landscape scales down within 3840x2160 keeping aspect ratio
            oversized = _save_image(Path(tmp) / 'big.png', 5000, 3000, '#558844')
            big_env = w.prepare_album_photo(oversized, crop_16_9=False)
            self.assertLessEqual(big_env['image']['width'], 3840)
            self.assertLessEqual(big_env['image']['height'], 2160)
            self.assertEqual(big_env['variants'], [])
            self.assertAlmostEqual(
                big_env['image']['width'] / big_env['image']['height'],
                5000 / 3000,
                places=2,
            )

            # Optional 16:9 crop
            cropped = w.prepare_album_photo(portrait, crop_16_9=True)
            self.assertEqual(cropped['image']['width'] * 9, cropped['image']['height'] * 16)
            self.assertEqual(cropped['variants'], [])

    def test_upload_album_sends_batch_over_single_pin_and_waits_on_ready(self):
        state = {'received': [], 'ready': True, 'polls_while_busy': 0, 'premature_posts': 0}

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                if self.headers.get('X-CYTV-PIN') != '654321':
                    self.send_response(403)
                    self.end_headers()
                    return
                if self.path == '/v1/wallpaper-capabilities':
                    is_ready = state['ready']
                    if not is_ready:
                        state['polls_while_busy'] += 1
                        if state['polls_while_busy'] >= 2:
                            state['ready'] = True
                    body = json.dumps({
                        'wallpaperProtocol': 1,
                        'mediaKind': True,
                        'multi': True,
                        'ready': is_ready,
                    }).encode()
                    self.send_response(200)
                    self.send_header('Content-Type', 'application/json')
                    self.end_headers()
                    self.wfile.write(body)
                    return
                self.send_response(404)
                self.end_headers()

            def do_POST(self):
                if self.headers.get('X-CYTV-PIN') != '654321':
                    self.send_response(403)
                    self.end_headers()
                    return
                if not state['ready']:
                    state['premature_posts'] += 1
                    self.send_response(409)
                    self.end_headers()
                    self.wfile.write(b'{"error":"busy"}')
                    return
                size = int(self.headers['Content-Length'])
                payload = json.loads(self.rfile.read(size))
                state['received'].append(payload)
                # Simulate TV becoming busy storing photo #1 before ThemeReceiver.next()
                if len(state['received']) == 1:
                    state['ready'] = False
                self.send_response(202)
                self.end_headers()
                self.wfile.write(b'{"received":true}')

        server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        original = w.http.client.HTTPConnection

        def connect(host, port, timeout):
            self.assertEqual((host, port), ('192.168.1.50', 8879))
            return original('127.0.0.1', server.server_port, timeout=timeout)

        try:
            with tempfile.TemporaryDirectory() as tmp:
                paths = [
                    _save_image(Path(tmp) / f'p{i}.png', 640, 480, color)
                    for i, color in enumerate(['#aa3322', '#22aa33', '#2233aa'])
                ]
                with patch.object(w.http.client, 'HTTPConnection', side_effect=connect):
                    result = w.upload_album('192.168.1.50', '654321', paths)
                self.assertEqual(result, {'sent': 3, 'total': 3})
                self.assertEqual(len(state['received']), 3)
                self.assertGreaterEqual(state['polls_while_busy'], 2)
                self.assertEqual(state['premature_posts'], 0, 'must poll ready before POSTing next photo')
                for env in state['received']:
                    self.assertEqual(env['mediaKind'], 'photo')
                    self.assertEqual(env['variants'], [])
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_upload_album_stops_cleanly_on_mid_batch_410(self):
        state = {'received': 0}

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                body = json.dumps({
                    'wallpaperProtocol': 1,
                    'mediaKind': True,
                    'multi': True,
                    'ready': True,
                }).encode()
                self.send_response(200)
                self.end_headers()
                self.wfile.write(body)

            def do_POST(self):
                size = int(self.headers['Content-Length'])
                self.rfile.read(size)
                if state['received'] >= 1:
                    self.send_response(410)
                    self.end_headers()
                    self.wfile.write(b'{"error":"closed"}')
                    return
                state['received'] += 1
                self.send_response(202)
                self.end_headers()
                self.wfile.write(b'{"received":true}')

        server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        original = w.http.client.HTTPConnection

        def connect(host, port, timeout):
            return original('127.0.0.1', server.server_port, timeout=timeout)

        try:
            with tempfile.TemporaryDirectory() as tmp:
                paths = [
                    _save_image(Path(tmp) / f'p{i}.png', 320, 240)
                    for i in range(4)
                ]
                with patch.object(w.http.client, 'HTTPConnection', side_effect=connect):
                    with self.assertRaisesRegex(ValueError, r'1\s*/\s*4'):
                        w.upload_album('192.168.1.50', '654321', paths)
                self.assertEqual(state['received'], 1)
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_upload_album_rejects_non_multi_receiver(self):
        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                body = json.dumps({
                    'wallpaperProtocol': 1,
                    'mediaKind': True,
                    'multi': False,
                }).encode()
                self.send_response(200)
                self.end_headers()
                self.wfile.write(body)

        server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        original = w.http.client.HTTPConnection

        def connect(host, port, timeout):
            return original('127.0.0.1', server.server_port, timeout=timeout)

        try:
            with tempfile.TemporaryDirectory() as tmp:
                paths = [_save_image(Path(tmp) / 'p0.png', 320, 240)]
                with patch.object(w.http.client, 'HTTPConnection', side_effect=connect):
                    with self.assertRaisesRegex(ValueError, 'Add photos'):
                        w.upload_album('192.168.1.50', '654321', paths)
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_wallpaper_dialog_album_mode_and_back_to_single(self):
        dialog = WallpaperDialog()
        self.addCleanup(dialog.close)
        with tempfile.TemporaryDirectory() as tmp:
            p1 = _save_image(Path(tmp) / 'a.png', 800, 600, '#336699')
            p2 = _save_image(Path(tmp) / 'b.png', 600, 800, '#996633')
            dialog.load_album([str(p1), str(p2)])
            self.assertEqual(len(dialog.album_paths), 2)
            self.assertTrue(dialog.send_button.isEnabled())
            self.assertFalse(dialog.zoom.isEnabled())
            self.assertFalse(dialog.crop_album.isHidden())
            self.assertFalse(dialog.crop_album.isChecked())
            dialog.address.setText('192.168.1.50')
            dialog.pin.setText('654321')
            with patch(
                'cytv.wallpaper_gui.wallpaper.upload_album',
                return_value={'sent': 2, 'total': 2},
            ) as mock_upload:
                dialog.send()
                end = time.monotonic() + 3
                while dialog.busy and time.monotonic() < end:
                    self.app.processEvents()
                    time.sleep(0.01)
                self.assertFalse(dialog.busy)
                mock_upload.assert_called_once()
                self.assertIn('2', dialog.status.text())

            # Switching back to single file restores crop sliders and hides album checkbox
            dialog.load_file(str(p1))
            self.assertEqual(dialog.album_paths, [])
            self.assertTrue(dialog.zoom.isEnabled())
            self.assertTrue(dialog.crop_album.isHidden())


if __name__ == '__main__':
    unittest.main()
