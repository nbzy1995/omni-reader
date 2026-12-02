"""Optional downloads must never replace a fixture with different upstream bytes."""
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import zipfile

SPEC = importlib.util.spec_from_file_location(
    'sample_fixture', Path(__file__).resolve().parents[1] / 'fetch-sample-epub.py'
)
fixture = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(fixture)


def epub_bytes():
    stream = io.BytesIO()
    with zipfile.ZipFile(stream, 'w') as archive:
        archive.writestr('mimetype', 'application/epub+zip')
        archive.writestr('content.xhtml', '<p>A public test passage.</p>')
    return stream.getvalue()


class SampleFixtureTests(unittest.TestCase):
    def test_valid_cached_epub_does_not_request_network(self):
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / 'book.epub'
            data = epub_bytes()
            target.write_bytes(data)
            with patch.object(fixture.urllib.request, 'urlopen') as request:
                fixture.restore(target, 'https://example.invalid/book', len(data), hashlib.sha256(data).hexdigest())
            request.assert_not_called()

    def test_changed_digest_preserves_existing_file_and_cleans_temporary(self):
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / 'book.epub'
            target.write_bytes(b'existing local fixture')
            data = epub_bytes()
            with patch.object(fixture.urllib.request, 'urlopen', return_value=io.BytesIO(data)):
                with self.assertRaisesRegex(RuntimeError, 'size/SHA-256'):
                    fixture.restore(target, 'https://example.invalid/book', len(data), '0' * 64)
            self.assertEqual(target.read_bytes(), b'existing local fixture')
            self.assertEqual(list(Path(directory).glob('*.download')), [])

    def test_oversized_upstream_preserves_existing_file(self):
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / 'book.epub'
            target.write_bytes(b'existing local fixture')
            with patch.object(fixture.urllib.request, 'urlopen', return_value=io.BytesIO(b'x' * 20)):
                with self.assertRaisesRegex(RuntimeError, 'exceeds the pinned 10 bytes'):
                    fixture.restore(target, 'https://example.invalid/book', 10, '0' * 64)
            self.assertEqual(target.read_bytes(), b'existing local fixture')
            self.assertEqual(list(Path(directory).glob('*.download')), [])

    def test_matching_hash_without_epub_structure_is_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / 'book.epub'
            data = b'not an epub'
            with patch.object(fixture.urllib.request, 'urlopen', return_value=io.BytesIO(data)):
                with self.assertRaises(zipfile.BadZipFile):
                    fixture.restore(target, 'https://example.invalid/book', len(data), hashlib.sha256(data).hexdigest())
            self.assertFalse(target.exists())
            self.assertEqual(list(Path(directory).glob('*.download')), [])

    def test_availability_distinguishes_missing_and_integrity_failure(self):
        with tempfile.TemporaryDirectory() as directory:
            directory = Path(directory)
            data = epub_bytes()
            manifest = {'epub': {'filename': 'book.epub', 'bytes': len(data), 'sha256': hashlib.sha256(data).hexdigest()}}
            self.assertEqual(fixture.availability(directory, manifest)['epub'], {'available': False, 'reason': 'missing'})
            (directory / 'book.epub').write_bytes(b'changed upstream')
            self.assertEqual(fixture.availability(directory, manifest)['epub'], {'available': False, 'reason': 'integrity'})
            (directory / 'book.epub').write_bytes(data)
            fixture.publish_availability(directory, manifest)
            self.assertEqual(json.loads((directory / 'availability.json').read_text())['epub'], {'available': True})


if __name__ == '__main__':
    unittest.main()
