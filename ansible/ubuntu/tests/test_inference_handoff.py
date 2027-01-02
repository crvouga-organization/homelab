"""Updates of an origin while clients stream, with its real processes."""
import http.client
import json
import os
from pathlib import Path
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest

RUNTIME = Path(__file__).parents[2] / "inference"
SPEC = dict(model="small", engine="llama.cpp", device="cpu", state="serve", slots=4, context=4096, threads=1,
            memoryMiB=64, idleSeconds=3600, tools=True)


def free_port():
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


class Box:
    """The directory of one origin, as a deployment leaves it."""
    def __init__(self, root, load_seconds=0.2):
        self.root = Path(root)
        for file in RUNTIME.iterdir():
            if file.suffix in (".py", ".lock", ".json") and file.is_file():
                shutil.copy(file, self.root)
        shutil.copy(Path(__file__).with_name("inference_origin_fixture.py"), self.root / "launcher.py")
        self.port, self.second = free_port(), free_port()
        (self.root / "second-port").write_text(str(self.second))
        (self.root / "load-seconds").write_text(str(load_seconds))
        (self.root / "weights").write_text("")
        (self.root / "edge-origin-token").write_text("t" * 48)
        self.node = dict(backend="cpu", reserveMiB=1, budgetMiB=1024, preload="small", keepOneLoaded=True, models=[dict(SPEC)])
        self.declare()
        self.command = [sys.executable, "-B", str(self.root / "launcher.py")]

    def declare(self, **change):
        self.node["models"][0].update(change)
        pin = dict(url="https://huggingface.co/a/b/resolve/c/d.gguf", sha256="0" * 64, bytes=1)
        (self.root / "edge-origin.json").write_text(json.dumps(
            dict(id="box", port=self.port, node=self.node, catalog=dict(small=pin))))

    def release(self, file):
        with (self.root / file).open("a") as code:
            code.write("\n# A release.\n")

    def reload(self):
        return subprocess.run([sys.executable, "-B", str(self.root / "handoff.py")], capture_output=True, text=True,
                              timeout=60)

    def chat(self, tokens, port=None, stream=True):
        """Status, and the engine PID behind every token."""
        conn = http.client.HTTPConnection("127.0.0.1", port or self.second, timeout=60)
        try:
            conn.request("POST", "/v1/chat/completions", json.dumps(
                dict(model="small", stream=stream, max_tokens=tokens, messages=[dict(role="user", content="x")])),
                {"Authorization": "Bearer " + "t" * 48})
            response = conn.getresponse()
            body = response.read().decode()
            return response.status, re.findall(r'"content": "(\d+) "', body), "[DONE]" in body
        finally:
            conn.close()


class Clients:
    """Callers that never pause, on both listeners."""
    def __init__(self, box, count=2, tokens=8):
        self.box, self.tokens = box, tokens
        self.stop = threading.Event()
        self.replies, self.problems = [], []
        self.threads = [threading.Thread(target=self.run, args=(box.second if n % 2 else box.port,)) for n in range(count)]

    def run(self, port):
        while not self.stop.is_set():
            try:
                status, pids, done = self.box.chat(self.tokens, port)
                self.replies.append(pids)
                if status != 200 or len(pids) != self.tokens or not done:
                    self.problems.append((port, status, len(pids), done))
            except OSError as error:
                self.problems.append((port, repr(error)))

    def __enter__(self):
        for thread in self.threads:
            thread.start()
        return self

    def __exit__(self, *_):
        self.stop.set()
        for thread in self.threads:
            thread.join()


@unittest.skipUnless(sys.platform == "linux", "Linux keeps the node in a unit of its own")
class Handoff(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory(dir="/tmp")
        self.addCleanup(directory.cleanup)
        self.box = Box(directory.name)
        self.env = {**os.environ, "HOMELAB_FIXTURE_ABANDONED": "1.5"}
        self.env.pop("NOTIFY_SOCKET", None)
        self.origin = self.start()
        self.addCleanup(self.end)
        self.until(lambda: self.box.chat(1)[0] == 200)

    def start(self):
        return subprocess.Popen(self.box.command, env=self.env, start_new_session=True,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    def running(self, role=""):
        found = []
        for entry in Path("/proc").iterdir():
            try:
                args = (entry / "cmdline").read_bytes().split(b"\0")
                zombie = (entry / "stat").read_text().rsplit(") ", 1)[1][0] == "Z"
            except (OSError, IndexError):
                continue
            launcher = str(self.box.root / "launcher.py").encode()
            if entry.name.isdigit() and not zombie and launcher in args and b"--no-nice" not in args:
                after = args[args.index(launcher) + 1:]
                if (after[0].decode() if after and after[0] else "") == role:
                    found.append(int(entry.name))
        return found

    def end(self):
        for role in ("", "node", "engine"):
            for pid in self.running(role):
                try:
                    os.kill(pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
        self.origin.wait(5)

    def until(self, check, seconds=20):
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            try:
                if value := check():
                    return value
            except (OSError, http.client.HTTPException):
                pass
            time.sleep(0.05)
        self.fail("it did not happen in time")

    def test_a_new_gateway_interrupts_nobody_and_keeps_the_engine(self):
        before = self.box.chat(1)[1]
        old = self.running()
        slow = {}
        long = threading.Thread(target=lambda: slow.update(reply=self.box.chat(80)))
        long.start()
        with Clients(self.box) as clients:
            time.sleep(0.5)
            self.box.release("gateway.py")
            for _ in range(2):  # The second while the first origin still has a stream.
                result = self.box.reload()
                self.assertEqual(result.returncode, 0, result.stderr)
            time.sleep(0.5)
        long.join()
        self.assertEqual(clients.problems, [])
        self.assertEqual({pid for reply in clients.replies for pid in reply}, set(before))
        self.assertEqual((slow["reply"][0], len(slow["reply"][1]), slow["reply"][2]), (200, 80, True))
        self.until(lambda: len(self.running()) == 1)
        self.assertNotEqual(self.running(), old)

    def test_a_listener_nobody_claimed_yet_reaches_the_next_successor(self):
        (self.box.root / "second-delay").write_text("1")
        with Clients(self.box) as clients:
            for _ in range(2):
                self.assertEqual(self.box.reload().returncode, 0)
            time.sleep(1.5)
        self.assertEqual(clients.problems, [])
        self.until(lambda: len(self.running()) == 1)

    def test_an_origin_does_not_wait_for_a_connection_another_one_took(self):
        sys.path.insert(0, str(RUNTIME))
        self.addCleanup(sys.path.remove, str(RUNTIME))
        import gateway
        with gateway.Server(("127.0.0.1", 0), gateway.Handler) as server:
            self.assertRaises(BlockingIOError, server.get_request)

    def test_the_successor_leaves_the_slots_its_predecessor_still_uses(self):
        replies = []
        streams = [threading.Thread(target=lambda: replies.append(self.box.chat(60))) for _ in range(3)]
        for stream in streams:
            stream.start()
        time.sleep(0.4)
        self.assertEqual(self.box.reload().returncode, 0)
        with Clients(self.box, count=3, tokens=4) as clients:
            time.sleep(1)
        for stream in streams:
            stream.join()
        self.assertEqual(clients.problems, [])
        self.assertEqual([(status, len(pids)) for status, pids, _ in replies], [(200, 60)] * 3)

    def test_a_release_that_does_not_start_changes_nothing(self):
        old = self.running()
        (self.box.root / "broken").touch()
        with Clients(self.box) as clients:
            result = self.box.reload()
            time.sleep(0.3)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(clients.problems, [])
        self.assertEqual(self.running(), old)
        (self.box.root / "broken").unlink()
        self.assertEqual(self.box.reload().returncode, 0)
        self.assertEqual(self.box.chat(1)[0], 200)

    def test_a_new_memory_limit_keeps_the_engine(self):
        before = self.box.chat(1)[1]
        self.box.declare(memoryMiB=96)
        self.assertEqual(self.box.reload().returncode, 0)
        self.assertEqual(self.box.chat(1)[1], before)

    def test_another_engine_makes_callers_wait_and_fails_none(self):
        before = self.box.chat(1)[1]
        node = self.running("node")
        (self.box.root / "load-seconds").write_text("2")
        with Clients(self.box, count=1) as first:
            pass
        slow = {}
        long = threading.Thread(target=lambda: slow.update(reply=self.box.chat(60)))
        long.start()
        time.sleep(0.2)
        self.box.release("engine.py")
        self.assertEqual(self.box.reload().returncode, 0)
        waiting = [{} for _ in range(10)]  # More than the queue of an origin that only is busy.
        callers = [threading.Thread(target=lambda slot=slot: slot.update(reply=self.box.chat(2))) for slot in waiting]
        for caller in callers:
            caller.start()
        for caller in [long, *callers]:
            caller.join()
        self.assertEqual(first.problems, [])
        self.assertEqual((slow["reply"][0], set(slow["reply"][1]), len(slow["reply"][1])), (200, set(before), 60))
        for slot in waiting:
            self.assertEqual((slot["reply"][0], len(slot["reply"][1])), (200, 2))
            self.assertNotEqual(slot["reply"][1][:1], before)
        self.assertNotEqual(self.until(lambda: self.running("node")), node)

    def test_a_crashed_origin_finds_its_engine_again(self):
        before = self.box.chat(1)[1]
        os.kill(self.origin.pid, signal.SIGKILL)
        self.origin.wait()
        self.origin = self.start()
        self.assertEqual(self.until(lambda: self.box.chat(1)[1]), before)

    def test_an_engine_without_an_origin_gives_the_gpu_back(self):
        self.assertTrue(self.running("engine"))
        os.kill(self.origin.pid, signal.SIGKILL)
        self.origin.wait()
        self.until(lambda: not self.running("engine") and not self.running("node"))


if __name__ == "__main__":
    unittest.main()
