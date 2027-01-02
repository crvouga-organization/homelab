"""Multiplex bounded request streams through one supervised SSH session."""
import base64
import json
from pathlib import Path
import queue
import subprocess
import sys
import threading
import time
import uuid

import deploy
import handoff
from engine import VLLM_START_SECONDS


class Failure(Exception):
    def __init__(self, status):
        self.status = status


def command(node, version):
    if node["ssh"] is None:
        return [sys.executable, "-u", str(Path(__file__).with_name("node.py"))]
    remote = '/usr/bin/python3 -u "$HOME/.local/share/homelab/inference/node.py"'
    if node["backend"] == "vulkan":
        # Keep access to the render group scoped to this process tree.
        remote = ('sudo -n -u "$(id -un)" -g render -- /usr/bin/env '
                  'XDG_RUNTIME_DIR="/run/user/$(id -u)" ' + remote)
    # An offline worker might have missed the update. Do not send the new
    # catalog to an old implementation that cannot enforce its constraints.
    guard = 'test "$(cat "$HOME/.local/share/homelab/inference/version")" = ' + version
    return [*node["ssh"], guard + " && " + remote]


class Session:
    def __init__(self, node, catalog):
        self.node = node
        self.version = deploy.version(node, catalog) if node["ssh"] else None
        self.policy = {"node": {**node, "ssh": None}, "catalog": catalog}
        self.lock = threading.Lock()
        self.writer = threading.Lock()
        self.sampling = threading.Lock()
        self.pending = {}
        self.proc = None
        self.status = {}
        self.sampled = 0
        self.closed = False

    @staticmethod
    def interrupt(stream, error):
        try:
            if stream.full():
                stream.get_nowait()
        except queue.Empty:
            pass
        stream.put_nowait((None, error))

    def read(self, proc):
        try:
            for line in proc.stdout:
                key, data, error = json.loads(line)
                with self.lock:
                    stream = self.pending.get(key)
                if stream:
                    try:
                        stream.put((data, error), timeout=10)
                    except queue.Full:
                        # A stalled client must not block every stream indefinitely.
                        with self.lock:
                            self.pending.pop(key, None)
                        self.interrupt(stream, 504)
        finally:
            with self.lock:
                if self.proc is proc:
                    self.proc = None
                    self.status = {}
                    for stream in self.pending.values():
                        self.interrupt(stream, 503)
                    self.pending.clear()
            proc.stdin.close()
            proc.stdout.close()
            try:
                proc.wait(8)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()

    def request_timeout(self, action, model):
        if action in ("load", "chat", "targeted-chat"):
            state = self.status.get("models", {}).get(model, {})
            if not state.get("loaded") and any(
                    s["model"] == model and s.get("engine") == "vllm" for s in self.node["models"]):
                return VLLM_START_SECONDS + 600
        return 600

    def rpc(self, action, model="", body=None, timeout=None, beat=None):
        """Yield the reply's chunks, and b"" for every `beat` seconds without one."""
        if timeout is None:
            timeout = self.request_timeout(action, model)
        key = uuid.uuid4().hex
        stream = queue.Queue(256)
        proc = None
        ended = False
        try:
            with self.writer:
                with self.lock:
                    if self.closed:
                        raise Failure(503)
                    initial = self.proc is None
                    if initial and handoff.retired.is_set():
                        # Our settings are old. They must not replace the node
                        # that our successor uses.
                        raise Failure(503)
                    if initial:
                        self.proc = subprocess.Popen(command(self.node, self.version), stdin=subprocess.PIPE,
                                                     stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
                        threading.Thread(target=self.read, args=(self.proc,), daemon=True).start()
                    proc = self.proc
                    self.pending[key] = stream
                # The reader must be free to drain stdout while a long prompt is written.
                if initial:
                    proc.stdin.write(json.dumps(self.policy).encode() + b"\n")
                proc.stdin.write(json.dumps([key, action, model, body]).encode() + b"\n")
                proc.stdin.flush()
            deadline = time.monotonic() + timeout
            while True:
                remaining = max(0, deadline - time.monotonic())
                try:
                    data, error = stream.get(timeout=min(remaining, beat or remaining))
                except queue.Empty:
                    if beat is None or remaining <= beat:
                        raise
                    yield b""
                    continue
                if error or data is None:
                    ended = True
                if error:
                    raise Failure(error)
                if data is None:
                    return
                yield base64.b64decode(data)
        except queue.Empty:
            raise Failure(504) from None
        except (OSError, ValueError):
            raise Failure(503) from None
        finally:
            with self.lock:
                self.pending.pop(key, None)
            if proc and not ended:
                self.cancel(proc, key)

    def cancel(self, proc, key):
        # Nobody reads the rest. Without this an abandoned generation holds
        # its slot on the node until it reaches its token limit.
        try:
            with self.writer:
                proc.stdin.write(json.dumps([key, "cancel", "", None]).encode() + b"\n")
                proc.stdin.flush()
        except (OSError, ValueError):
            pass  # The session ended, and its generations with it.

    def refresh(self):
        # A monitor sample started before an unload must never overwrite the
        # newer capacity measurement that acknowledges the operation.
        with self.sampling:
            try:
                status = json.loads(b"".join(self.rpc("status", timeout=180)))
                if not isinstance(status, dict) or not isinstance(status.get("models"), dict):
                    raise ValueError()
                self.status = status
                self.sampled = time.monotonic()
            except (Failure, ValueError):
                self.status = {}
                raise Failure(503) from None

    def monitor(self):
        while not self.closed:
            try:
                self.refresh()
            except Failure:
                pass
            models = self.status.get("models", {}).values()
            warming = self.status.get("replacing") or self.status.get("starting") or any(m["state"] != "absent" and not m["cached"] and not m["failed"] for m in models)
            time.sleep(2 if warming else 10)

    def close(self):
        with self.lock:
            self.closed = True
            if self.proc:
                self.proc.stdin.close()
