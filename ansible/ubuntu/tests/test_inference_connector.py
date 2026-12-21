"""Offline connector integrity and supervision tests."""
import hashlib
import io
from pathlib import Path
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parents[2] / "inference"))
import connector
sys.path.pop(0)


class Connector(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.binary = root / "cloudflared"
        self.enterContext(patch.multiple(connector, ROOT=root, BINARY=self.binary))
        self.enterContext(patch.multiple(connector.platform, system=lambda: "Darwin", machine=lambda: "arm64"))

    def test_install_verifies_before_replace_and_skips_verified_executable(self):
        def download(url, pin, path):
            with tarfile.open(path, "w:gz") as tar:
                member = tarfile.TarInfo("cloudflared")
                member.size = 4
                tar.addfile(member, io.BytesIO(b"test"))

        self.binary.write_bytes(b"previous")
        with patch.object(connector.artifacts, "_download", side_effect=download) as fetch:
            with self.assertRaises(ValueError):
                connector.install()
            self.assertEqual(self.binary.read_bytes(), b"previous")
            with patch.dict(connector.artifacts.POLICY["cloudflared"],
                            executableSha256=hashlib.sha256(b"test").hexdigest()):
                self.assertTrue(connector.install())
                self.assertFalse(connector.install())
                self.assertEqual(self.binary.stat().st_mode & 0o777, 0o700)
                self.assertEqual(fetch.call_count, 2)

    def test_restarts_after_failure_without_inheriting_secrets(self):
        with patch.object(connector.subprocess, "run", side_effect=[OSError(), None]) as run, \
                patch.object(connector.time, "sleep", side_effect=[None, StopIteration()]):
            with self.assertRaises(StopIteration):
                connector.run()
            self.assertEqual(run.call_count, 2)
            self.assertEqual(set(run.call_args.kwargs["env"]), {"HOME", "PATH"})
            self.assertEqual(run.call_args.args[0][-2:], ["--token-file", connector.ROOT / "tunnel-token"])
