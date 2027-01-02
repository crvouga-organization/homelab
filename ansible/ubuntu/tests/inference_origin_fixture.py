"""An origin with a stand-in engine, launched the way an operator's own file
may launch it: engine, router and a second listener are wrapped. The same file
runs the node, the engine and the origin. A file named systemd keeps the
systemd units and scopes a worker uses."""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import threading
import time

HERE = Path(__file__).resolve().parent
SYSTEMD = (HERE / "systemd").exists()
sys.path.insert(0, str(HERE))


def serve_engine(path):
    import http.server
    import socketserver

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def address_string(self):
            return "local"

        def answer(self, body, code=200):
            self.send_response(code)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            self.answer(b"{}", 200 if self.path == "/health" else 404)

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            self.send_response(200)
            self.end_headers()
            for n in range(body["max_tokens"]):
                event = dict(choices=[dict(index=0, delta=dict(content=f"{os.getpid()} "), finish_reason=None)])
                self.wfile.write(b"data: " + json.dumps(event).encode() + b"\n\n")
                self.wfile.flush()
                time.sleep(0.05)
            self.wfile.write(b"data: [DONE]\n\n")

    class Server(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
        daemon_threads = True

    time.sleep(float((HERE / "load-seconds").read_text()))
    Server(path, Handler).serve_forever()


def start_node():
    import engine
    import host
    import node

    engine._can_isolate = lambda: False
    node.heat_level = lambda: 0  # Of the machine that runs the test.

    class Engine(engine.Engine):
        def _command(self):
            args = super()._command()
            return args if SYSTEMD else args[args.index("--") + 1:]

        def _llama(self):
            return [sys.executable, "-I", engine.__file__, "--no-nice", sys.executable, __file__, "engine", self._socket]

    node.Engine = Engine
    node.artifacts.fetch = lambda pin, progress: HERE / "weights"
    host.ABANDONED_SECONDS = float(os.environ.get("HOMELAB_FIXTURE_ABANDONED", "60"))
    host.HANDOVER_SECONDS = 1
    if not SYSTEMD:
        host.start = lambda: subprocess.Popen(
            sys.orig_argv, env={**os.environ, host.MODE: "serve"}, start_new_session=True,
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    node.main()


def start_origin():
    import origin
    import session

    session.command = lambda placement, version: [sys.executable, "-B", "-u", __file__, "node"]
    origin.EXPOSITION = HERE / "measured.prom"

    def second(shared, port):
        spec = importlib.util.spec_from_file_location("second_gateway", HERE / "gateway.py")
        api = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(api)

        class Chat(api.Handler):
            def authorize(self):
                return False

            def queue_node(self, model):
                return shared.node

        delay = HERE / "second-delay"
        time.sleep(float(delay.read_text()) if delay.exists() else 0)
        while True:
            try:
                with api.Server(("127.0.0.1", port), Chat) as server:
                    server.daemon_threads = False
                    server.router = shared.router
                    server.serve_forever()
            except OSError:
                time.sleep(1)

    class Dual(origin.OriginServer):
        def serve_forever(self, *args, **kwargs):
            port = int((HERE / "second-port").read_text())
            threading.Thread(target=second, args=(self, port), daemon=True).start()
            return super().serve_forever(*args, **kwargs)

    origin.OriginServer = Dual
    if (HERE / "broken").exists():
        raise SystemExit("a release that does not start")
    origin.main()


if __name__ == "__main__":
    if sys.argv[1:2] == ["engine"]:
        serve_engine(sys.argv[2])
    elif sys.argv[1:] == ["node"]:
        start_node()
    else:
        start_origin()
