"""The CPU engine that is built on the worker, and the relay in front of it."""
import http.client
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parents[2] / "inference"))
import artifacts
import engine
import ikllama
import variants
sys.path.pop(0)

SPEC = dict(model="m", engine=ikllama.NAME, device="cpu", slots=2, context=512, threads=3, memoryMiB=256, tools=True)
SERVER = """
import http.server, sys, time
class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_): pass
    def do_GET(self):
        self.send_response(200); self.send_header("Content-Length", "2"); self.end_headers(); self.wfile.write(b"ok")
    def do_POST(self):
        self.send_response(200); self.end_headers()
        try:
            for _ in range(200):
                self.wfile.write(b"x" * 1024); self.wfile.flush(); time.sleep(.02)
        except OSError:
            open(sys.argv[2], "w").close()
http.server.ThreadingHTTPServer(("127.0.0.1", int(sys.argv[1])), Handler).serve_forever()
"""


class Building(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.object(artifacts, "ROOT", self.root))
        self.enterContext(patch.object(ikllama, "supported", return_value=True))
        self.build = self.enterContext(patch.object(ikllama, "_build", side_effect=self.built))
        self.enterContext(patch.object(ikllama, "_run"))
        ikllama.clear_cancel()

    def built(self, source):
        path = source / "llama-server"
        path.write_bytes(b"server")
        return path

    def test_one_build_serves_until_the_commit_or_the_processor_changes(self):
        self.assertTrue(ikllama.install())
        self.assertFalse(ikllama.install())
        self.assertEqual(ikllama.server().stat().st_mode & 0o777, 0o700)
        self.assertEqual(list((self.root / "ik-build").iterdir()), [])
        ikllama.server().write_bytes(b"changed")
        self.assertTrue(ikllama.install())
        with patch.dict(artifacts.POLICY, ikLlama="f" * 40):
            self.assertTrue(ikllama.install())
        self.assertEqual(self.build.call_count, 3)

    def test_a_failed_build_keeps_the_earlier_server(self):
        ikllama.install()
        self.build.side_effect = subprocess.CalledProcessError(1, "cmake")
        with patch.dict(artifacts.POLICY, ikLlama="f" * 40), self.assertRaises(subprocess.SubprocessError):
            ikllama.install()
        self.assertEqual(ikllama.server().read_bytes(), b"server")

    def test_only_a_cpu_placement_that_names_it_is_eligible(self):
        pin = {"sha256": "a"}
        self.assertEqual(list(variants.candidates(SPEC, pin, "cpu")), [ikllama.NAME])
        self.assertEqual(list(variants.candidates(dict(SPEC, engine="auto"), pin, "cpu")), ["llama.cpp"])
        self.assertEqual(list(variants.candidates(dict(SPEC, device="Vulkan0"), pin, "vulkan")), [])

    def test_removing_the_last_model_stops_a_build_that_is_still_running(self):
        started = threading.Event()
        released = threading.Event()

        def slow(source):
            started.set()
            released.wait(5)
            if ikllama.cancelled():
                raise ikllama.Cancelled()
            return self.built(source)

        self.build.side_effect = slow
        error = []

        def run():
            try:
                ikllama.install()
            except Exception as caught:
                error.append(caught)

        worker = threading.Thread(target=run)
        worker.start()
        self.assertTrue(started.wait(2))
        ikllama.request_cancel()
        released.set()
        worker.join(2)
        self.assertFalse(worker.is_alive())
        self.assertTrue(error and isinstance(error[0], ikllama.Cancelled))
        self.assertFalse(ikllama.server().exists())


class Running(unittest.TestCase):
    def test_shards_are_found_by_the_names_the_engine_expects(self):
        instance = engine.Engine(dict(SPEC, shards=[Path("/b")], draft="mtp"), Path("/a"))
        with tempfile.TemporaryDirectory() as root, patch.object(engine, "_can_isolate", return_value=True):
            instance._directory, instance._socket = type("D", (), dict(name=root)), "sock"
            args = [str(a) for a in instance._command()]
            self.assertEqual([p.readlink() for p in sorted(Path(root).iterdir())], [Path("/a"), Path("/b")])
            self.assertEqual(args[args.index("--model") + 1], root + "/weights-00001-of-00002.gguf")
            self.assertEqual(args[args.index("--ctx-size") + 1], "1024")
            self.assertEqual(args[args.index("--spec-type") + 1], "mtp")
            self.assertEqual(args[args.index("--batch-size") + 1], "256")
            self.assertNotIn("-rtr", args)
            self.assertEqual(args[args.index("--slot-prompt-similarity") + 1], "0.35")
            self.assertIn("--unshare-net", args)
        single = engine.Engine(dict(SPEC, kvCacheDtype="q8_0", slotPromptSimilarity=0.4), Path("/a"))
        with tempfile.TemporaryDirectory() as root, patch.object(engine, "_can_isolate", return_value=True):
            single._directory, single._socket = type("D", (), dict(name=root)), "sock"
            args = [str(a) for a in single._ik()]
            self.assertIn("-rtr", args)
            self.assertIn("--metrics", args)
            self.assertEqual(args[args.index("--cache-type-k") + 1], "q8_0")
            self.assertEqual(args[args.index("--cache-type-v") + 1], "q8_0")
            self.assertEqual(args[args.index("--slot-prompt-similarity") + 1], "0.4")
        with patch.object(engine, "_can_isolate", return_value=False), self.assertRaises(ValueError):
            instance._ik()

    def test_the_relay_streams_and_a_client_that_leaves_ends_the_request(self):
        with tempfile.TemporaryDirectory(dir="/tmp") as root, socket.socket() as free:
            free.bind(("127.0.0.1", 0))
            port = str(free.getsockname()[1])
            free.close()
            path, left = root + "/s", Path(root) / "left"
            relay = subprocess.Popen([sys.executable, "-I", engine.__file__, "--relay", path, port,
                                      sys.executable, "-c", SERVER, port, left])
            try:
                def request(method):
                    conn = engine._Connection(path, 5)
                    try:
                        conn.request(method, "/")
                        return conn, conn.getresponse()
                    except (OSError, http.client.HTTPException):
                        conn.close()
                        raise

                for _ in range(100):
                    try:
                        conn, response = request("GET")
                        break
                    except (OSError, http.client.HTTPException):
                        time.sleep(.05)
                self.assertEqual(response.read(), b"ok")
                conn.close()
                conn = engine._Connection(path, 5)
                conn.request("POST", "/", b"")
                sock = conn.sock
                self.assertEqual(conn.getresponse().read(1024), b"x" * 1024)
                engine._hang_up(sock)
                for _ in range(100):
                    if left.exists():
                        break
                    time.sleep(.05)
                self.assertTrue(left.exists())
            finally:
                subprocess.run(["pkill", "-P", str(relay.pid)])
                relay.wait(5)


if __name__ == "__main__":
    unittest.main()
