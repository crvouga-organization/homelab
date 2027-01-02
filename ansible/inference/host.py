"""Keep the node and its engines running while origins come and go.

The node runs in a systemd unit of its own and serves each origin over a Unix
socket, with the lines node.py otherwise reads from a pipe. An origin starts
this file's attach(), which connects it, or starts the node. Only what an
engine depends on replaces the node: the code and binaries it runs, its
weights and its arguments. Requests wait through that instead of failing. A
node no origin uses ends by itself, and its engines with it.
"""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import queue
import socket
import subprocess
import sys
import threading
import time

import deploy

MODE = "HOMELAB_INFERENCE_NODE"
ROOT = Path(__file__).resolve().parent
SOCKET = ROOT / "node.sock"
ABANDONED_SECONDS = 60  # systemd starts a crashed origin again after 5.
DRAIN_SECONDS = 600  # As long as a stopped origin may take.
HANDOVER_SECONDS = 3  # The new origin takes the listeners over once it has a status.


def digest():
    """What the engines of this node run."""
    key = hashlib.sha256(os.path.realpath(ROOT / "bin").encode())
    program = Path(sys.argv[0]).resolve()  # An operator may launch the node from another file.
    for path in (*(ROOT / name for name in deploy.FILES), Path(__file__).resolve(), program):
        if path.is_file():
            key.update(hashlib.sha256(path.read_bytes()).digest())
    return key.hexdigest()


class Host:
    def __init__(self, create, converse, code=None):
        self.create, self.converse = create, converse
        self.code = code or digest()
        self.lock = threading.Lock()
        self.node = None
        self.origins = 0
        self.left = time.monotonic()

    def accept(self, hello):
        policy = hello["policy"]
        if self.node is None:
            self.node = self.create(policy["node"], policy["catalog"], bool(hello.get("resume")))
            return True
        return (not self.node.retiring and hello["code"] == self.code
                and self.node.reconfigure(policy["node"], policy["catalog"]))

    def serve(self, conn):
        with conn, conn.makefile("rb") as source, conn.makefile("wb") as sink:
            try:
                hello = json.loads(source.readline())
                with self.lock:
                    accepted = self.accept(hello)
                    self.origins += accepted
                try:
                    sink.write(json.dumps({"accepted": accepted}).encode() + b"\n")
                    sink.flush()
                    if accepted:
                        self.converse(self.node, source, sink)
                    elif source.readline():
                        self.retire()
                finally:
                    if accepted:
                        with self.lock:
                            self.origins -= 1
                            self.left = time.monotonic()
            except (OSError, ValueError, KeyError, TypeError):
                pass

    def retire(self):
        """End after the generations that run now."""
        self.node.retiring = True
        until = time.monotonic() + DRAIN_SECONDS
        while time.monotonic() < until:
            with self.node.lock:  # Held through a load, which then has its request.
                if not any(self.node.active.values()):
                    break
            time.sleep(0.1)
        self.end()

    def end(self):
        SOCKET.unlink(missing_ok=True)  # Before the lock of the next node is free.
        for engine in list(self.node.engines.values()) if self.node else ():
            engine.close()
        os._exit(0)

    def abandoned(self):
        while True:
            time.sleep(1)
            with self.lock:
                if self.origins or time.monotonic() - self.left < ABANDONED_SECONDS:
                    continue
                if self.node:
                    self.node.retiring = True
            self.end()


def serve(create, converse):
    SOCKET.unlink(missing_ok=True)
    host = Host(create, converse)
    with socket.socket(socket.AF_UNIX) as listener:
        listener.bind(str(SOCKET))
        SOCKET.chmod(0o600)
        listener.listen(16)
        threading.Thread(target=host.abandoned, daemon=True).start()
        while True:
            conn, _ = listener.accept()
            threading.Thread(target=host.serve, args=(conn,), daemon=True).start()


def start():
    """A unit of its own: the origin's would end it with the origin."""
    subprocess.run(["/usr/bin/systemd-run", "--user", "--quiet", "--collect", "--expand-environment=no",
                    "--unit=homelab-inference-node-" + os.urandom(6).hex() + ".service",
                    "--description=Homelab inference node", f"--working-directory={ROOT}",
                    f"--setenv={MODE}=serve", "--setenv=PATH=" + os.environ.get("PATH", os.defpath),
                    f"--setenv=HOME={Path.home()}",
                    "--property=UMask=0077", "--property=KillMode=mixed", "--property=StandardOutput=null",
                    "--property=StandardError=null", "--", *sys.orig_argv],
                   check=True, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, timeout=30)


def connect(hello):
    """A connection and whether the node takes us. Starts one if none runs."""
    with (ROOT / "node.lock").open("w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        started = False
        until = time.monotonic() + 30
        while True:
            conn = socket.socket(socket.AF_UNIX)
            try:
                conn.connect(str(SOCKET))
                break
            except OSError:
                conn.close()
                if time.monotonic() >= until:
                    raise
                if not started:
                    start()
                    started = True
                time.sleep(0.05)
    conn.sendall(json.dumps(hello).encode() + b"\n")
    source = conn.makefile("rb")
    return conn, source, json.loads(source.readline())["accepted"]


def waiting_status(node):
    """What an origin reads while its node is replaced: every model is busy."""
    return dict(hardware={}, replacing=True, models={
        spec["model"]: dict(cached=spec["state"] == "serve", loaded=False, failed=False, active=0, stats={},
                            state=spec["state"], slots=spec["slots"], device=spec["device"],
                            engine=spec.get("engine")) for spec in node["models"]})


class Attachment:
    """Lines between an origin's pipe and the node."""
    def __init__(self, source, sink, connect=connect, handover=HANDOVER_SECONDS):
        self.source, self.sink, self.connect, self.handover = source, sink, connect, handover
        self.lines = queue.Queue()
        self.asked = threading.Event()

    def read(self):
        for line in self.source:
            self.lines.put(line)
        self.lines.put(None)

    def reply(self, key, data):
        import base64
        for row in ([key, base64.b64encode(data).decode(), None], [key, None, None]):
            self.sink.write(json.dumps(row).encode() + b"\n")
        self.sink.flush()

    def replace(self, conn, source, hello):
        try:
            self.asked.wait(30)
            time.sleep(self.handover)
            conn.sendall(b"retire\n")
            source.read()  # Until it has ended.
            conn.close()
            while True:
                found = self.connect({**hello, "resume": True})
                if found[2]:
                    break
                found[0].close()
                time.sleep(1)
        except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
            found = None
        self.lines.put(found or False)

    def run(self):
        policy = json.loads(self.source.readline())
        hello = dict(code=digest(), policy=policy)
        conn, source, accepted = self.connect(hello)
        threading.Thread(target=self.read, daemon=True).start()
        held = []
        if not accepted:
            threading.Thread(target=self.replace, args=(conn, source, hello), daemon=True).start()
            while True:
                line = self.lines.get()
                if line is None or line is False:
                    return
                if isinstance(line, tuple):
                    conn, source, _ = line
                    break
                args = json.loads(line)
                if args[1] == "status":
                    self.reply(args[0], json.dumps(waiting_status(policy["node"])).encode())
                    self.asked.set()
                elif args[1] == "cancel":
                    held = [other for other in held if json.loads(other)[0] != args[0]]
                else:
                    held.append(line)

        def forward():
            try:
                for line in held:
                    conn.sendall(line)
                while (line := self.lines.get()) is not None:
                    conn.sendall(line)
            except OSError:
                pass
            finally:
                try:
                    conn.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass

        threading.Thread(target=forward, daemon=True).start()
        try:
            for line in source:
                self.sink.write(line)
                self.sink.flush()
        except OSError:
            pass


def attach():
    Attachment(sys.stdin.buffer, sys.stdout.buffer).run()
    os._exit(0)  # A thread may still read the pipe.
