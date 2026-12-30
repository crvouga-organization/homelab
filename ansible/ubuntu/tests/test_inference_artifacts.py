"""Exercise downloads, cache publication and runtime upgrades entirely offline."""
from concurrent.futures import ThreadPoolExecutor
import gzip
import hashlib
import importlib.util
import io
from pathlib import Path
import tarfile
import tempfile
import unittest
from unittest.mock import Mock, patch

SOURCE = Path(__file__).parents[2] / "inference" / "artifacts.py"
SPEC = importlib.util.spec_from_file_location("artifacts", SOURCE)
artifacts = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(artifacts)


def pin(data):
    return dict(sha256=hashlib.sha256(data).hexdigest(), bytes=len(data))


def archive(entries):
    stream = io.BytesIO()
    with tarfile.open(fileobj=stream, mode="w") as tar:
        for name, data in entries:
            member = tarfile.TarInfo(name)
            if isinstance(data, str):
                member.type = tarfile.SYMTYPE
                member.linkname = data
                tar.addfile(member)
            else:
                member.size = len(data)
                tar.addfile(member, io.BytesIO(data))
    return gzip.compress(stream.getvalue(), mtime=0)


class Artifacts(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.enterContext(patch.object(artifacts, "ROOT", self.root))
        self.disk = self.enterContext(patch.object(artifacts.shutil, "disk_usage"))
        self.disk.return_value.free = 10 * artifacts.GIB
        opener = self.enterContext(patch.object(artifacts.urllib.request, "build_opener"))
        self.network = opener.return_value.open
        self.payload = b"GGUFmodel"
        self.model = dict(url=artifacts.POLICY["smokeModel"]["url"], **pin(self.payload))

        def response(url, timeout):
            stream = io.BytesIO(self.payload)
            stream.status = 200
            stream.url = url
            return stream

        self.network.side_effect = response

    def test_drafter_is_verified_cached_and_retained_while_shared(self):
        draft = dict(url=self.model["url"].replace(".gguf", "-draft.gguf"), **pin(b"GGUFdraft"))
        combined = dict(self.model, dflash2=draft)
        with self.assertRaises(ValueError):
            artifacts.fetch(combined)
        self.payload = b"GGUFdraft"
        target = artifacts.fetch(combined)
        self.assertEqual(target.read_bytes(), b"GGUFmodel")
        self.assertEqual(artifacts.digests(combined), {self.model["sha256"], draft["sha256"]})
        artifacts.remove(combined, artifacts.digests(draft))
        self.assertFalse(target.exists())
        self.assertEqual(artifacts.locations(draft)[0].read_bytes(), self.payload)

    def test_mmproj_is_verified_cached_and_retained_while_shared(self):
        draft = dict(url=self.model["url"].replace(".gguf", "-draft.gguf"), **pin(b"GGUFdraft"))
        projector = dict(url=self.model["url"].replace(".gguf", "-mmproj.gguf"), **pin(b"GGUFvision"))
        combined = dict(self.model, dflash2=draft, mmproj=projector)
        payloads = {
            self.model["url"]: b"GGUFmodel",
            draft["url"]: b"GGUFdraft",
            projector["url"]: b"GGUFvision",
        }
        def response(url, timeout):
            stream = io.BytesIO(payloads[url])
            stream.status = 200
            stream.url = url
            return stream
        self.network.side_effect = response
        target = artifacts.fetch(combined)
        self.assertEqual(target.read_bytes(), b"GGUFmodel")
        self.assertEqual(artifacts.digests(combined),
                         {self.model["sha256"], draft["sha256"], projector["sha256"]})
        self.assertEqual(artifacts.locations(projector)[0].read_bytes(), b"GGUFvision")
        artifacts.remove(combined, artifacts.digests(projector))
        self.assertFalse(target.exists())
        self.assertFalse(artifacts.locations(draft)[0].exists())
        self.assertTrue(artifacts.locations(projector)[0].exists())
        other_rev = dict(projector, url=projector["url"].replace(projector["url"].split("/")[6], "f" * 40))
        with self.assertRaises(ValueError):
            artifacts.pieces(dict(self.model, mmproj=other_rev))

    def test_validation_precedes_download_or_removal(self):
        url = self.model["url"]
        commit = url.split("/")[-2]
        for changes in [
            dict(url=url.replace(commit, "main")), dict(url=url + "?q=1"),
            dict(url=url.replace(".co/", ".co.example/")), dict(url=url.replace("https", "http")),
            dict(url=url.replace(commit, commit + "/..")), dict(url=url + "/other.zip"),
            dict(sha256="../outside"), dict(bytes=True), dict(bytes=-1), dict(bytes=1 << 50),
            dict(extra="unexpected"),
        ]:
            for action in (artifacts.fetch, artifacts.remove):
                with self.subTest(changes=changes, action=action), self.assertRaises(ValueError):
                    action(self.model | changes)
        self.network.assert_not_called()
        self.assertFalse((self.root / "models").exists())

    def test_redirects_cannot_downgrade_or_leave_distribution_hosts(self):
        for url in ("http://cdn.hf.co/file", "https://cdn.hf.co.example/file", "https://127.0.0.1"):
            with self.assertRaises(ValueError):
                artifacts._Redirects().redirect_request(None, None, 302, "", {}, url)

    def test_concurrent_cache_hits_repair_and_removal(self):
        with ThreadPoolExecutor(max_workers=4) as pool:
            paths = list(pool.map(artifacts.fetch, [self.model] * 4))
        path = self.root / "models" / self.model["sha256"]
        self.assertEqual(paths, [path] * 4)
        self.network.assert_called_once()
        path.write_bytes(b"GGUFwrong")
        self.assertEqual(artifacts.fetch(self.model).read_bytes(), self.payload)
        self.assertEqual(self.network.call_count, 2)
        artifacts.remove(self.model)
        artifacts.remove(self.model)
        self.assertFalse(path.exists())

    def test_a_download_reports_its_progress_and_can_be_ended(self):
        seen = []
        artifacts.fetch(self.model, seen.append)
        self.assertEqual(seen[-1], self.model["bytes"])
        artifacts.remove(self.model)
        with self.assertRaises(InterruptedError):
            artifacts.fetch(self.model, Mock(side_effect=InterruptedError))
        self.assertEqual(list((self.root / "models").iterdir()), [])

    def test_the_rest_of_a_killed_download_is_cleared(self):
        stage = self.root / "models" / "tmpkilled"
        stage.mkdir(parents=True)
        (stage / "download").write_bytes(b"GGUFpart")
        path = artifacts.fetch(self.model)
        self.assertEqual(list(path.parent.iterdir()), [path])

    def test_failed_download_preserves_prior_file(self):
        path = artifacts.fetch(self.model)
        path.write_bytes(b"prior")
        for self.payload in (b"GGUFoversize", b"GGUF", b"GGUFwrong"):
            with self.assertRaises(ValueError):
                artifacts.fetch(self.model)
            self.assertEqual(path.read_bytes(), b"prior")
            self.assertEqual(list(path.parent.iterdir()), [path])
        self.payload = b"not a model"
        with self.assertRaises(ValueError):
            artifacts.fetch(self.model | pin(self.payload))

    def test_reserve_checked_before_network(self):
        self.disk.return_value.free = artifacts.RESERVE
        with self.assertRaises(OSError):
            artifacts.fetch(self.model)
        self.network.assert_not_called()

    def test_platform_selection(self):
        for system, machine, expected in [
            ("Linux", "x86_64", {"cpu", "vulkan", "cuda"}),
            ("Linux", "aarch64", {"cpu", "vulkan", "cuda"}),
            ("Darwin", "arm64", {"cpu", "metal"}),
            ("Darwin", "x86_64", set()),
        ]:
            with patch.object(artifacts.platform, "system", return_value=system), \
                    patch.object(artifacts.platform, "machine", return_value=machine):
                for backend in ("cpu", "vulkan", "cuda", "metal", "other"):
                    if backend in expected:
                        assets = artifacts._archives(backend)
                        self.assertEqual(len(assets), 2 if backend == "cuda" else 1)
                    else:
                        with self.assertRaises(ValueError):
                            artifacts.install(backend)
        self.network.assert_not_called()

    def install(self, entries):
        self.payload = archive(entries)
        with patch.object(artifacts, "_archives", return_value=[dict(file="runtime", **pin(self.payload))]):
            return artifacts.install("cpu")

    def test_atomic_install_repair_and_failed_upgrades(self):
        entries = [("build/llama-server", b"server"), ("build/liba.so.1", b"library"),
                   ("build/liba.so", "liba.so.1")]
        runtime = self.root / "bin"
        self.assertTrue(self.install(entries))
        self.assertFalse(self.install(entries))
        self.network.assert_called_once()
        self.assertEqual((runtime / "liba.so").read_bytes(), b"library")
        (runtime / "liba.so.1").write_bytes(b"damaged")
        self.assertTrue(self.install(entries))
        previous = runtime.readlink()
        for entry in [("../libbad.so", b"escape"), ("libbad.so", "../outside"),
                      ("/absolute", b"escape"), ("libbad.so", "libmissing.so")]:
            with self.assertRaises(ValueError):
                self.install(entries + [entry])
            self.assertEqual(runtime.readlink(), previous)
            self.assertEqual((runtime / "llama-server").read_bytes(), b"server")
        self.assertTrue(self.install([("llama-server", b"upgrade")] + entries[1:]))
        self.assertEqual((runtime / "llama-server").read_bytes(), b"upgrade")
        self.assertFalse((self.root / previous).exists())
