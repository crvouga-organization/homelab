"""Loopback OpenAI chat gateway. Only the manager has access to fleet SSH."""
from collections import defaultdict
from contextlib import closing, contextmanager
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import select
import socket
import threading
import time

from session import Failure, Session

ROOT = Path(__file__).resolve().parent
MAX_BODY = 1 << 20
# A proxy gives up on a reply that stays silent, Cloudflare after about 100
# seconds. Loading a model and reading a long prompt can take longer.
BEAT = 10
LOOK = 1  # Seconds without output before looking whether the client is still there.


class Router:
    def __init__(self, config):
        self.catalog = config["catalog"]
        self.sessions = {name: Session(node, config["catalog"])
                         for name, node in config["nodes"].items()}
        self.routes = {(name, s["model"]): s for name, node in config["nodes"].items()
                       for s in node["models"] if s["state"] == "serve"}
        self.lock = threading.Condition()
        self.queue = self.rejected = 0
        self.metrics = defaultdict(lambda: dict(active=0, requests=0, errors=0, latencyMs=0,
                                                tokensPerSecond=0, last=0, retry=0))

    def snapshot(self):
        with self.lock:
            nodes = {}
            for name, session in self.sessions.items():
                status = session.status
                if time.monotonic() - session.sampled > 45 or not status:
                    nodes[name] = {}
                    continue
                models = {}
                for model, state in status["models"].items():
                    stats = self.metrics[name, model]
                    models[model] = {**state, **{k: v for k, v in stats.items()
                                                 if k not in ("last", "retry")}}
                nodes[name] = {**status, "models": models}
            return dict(nodes=nodes, sampledAt=time.time(), queue=self.queue, rejected=self.rejected)

    def monitor(self):
        for session in self.sessions.values():
            threading.Thread(target=session.monitor, daemon=True).start()
        while True:
            try:
                tmp = ROOT / "metrics.tmp"
                tmp.write_text(json.dumps(self.snapshot()))
                tmp.replace(ROOT / "metrics.json")
            except OSError:
                pass
            time.sleep(10)

    def ready(self, key, *, targeted=False):
        name, model = key
        session = self.sessions[name]
        s = self.routes.get(key)
        if s is None:
            return False  # Removed while a request waited for it.
        now = time.monotonic()
        status = session.status
        state = status.get("models", {}).get(model, {})
        hw = status.get("hardware", {})
        if (not state or not state.get("cached") or state.get("failed")
                or now - session.sampled >= 45 or self.metrics[key]["retry"] > now
                or (s["device"] != "cpu" and s["device"] not in hw.get("devices", []))):
            return False
        # Two different cold models can be requested between samples. Reserve
        # their budgets as soon as a request is assigned, even during startup.
        others = [other for other in session.node["models"] if other["model"] != model]
        available = session.node["budgetMiB"] - s["memoryMiB"]
        if session.node.get("keepOneLoaded"):
            # Choosing another model on a dedicated node authorizes a switch.
            targeted = True
            available = min(available, 0)
        reserved = sum(other["memoryMiB"] for other in others
                       if self.metrics[name, other["model"]]["active"])
        if reserved > available:
            return False
        cold = not state.get("loaded")
        reclaimable = 0
        if cold:
            idle = [other for other in others
                    if status["models"].get(other["model"], {}).get("loaded")
                    and not self.metrics[name, other["model"]]["active"]]
            used = reserved + sum(other["memoryMiB"] for other in idle)
            if used > available:
                if not targeted:
                    return False
                # Only an explicit target may displace warm replicas. The node
                # remeasures actual RAM and device headroom after eviction.
                reclaimable = sum(other["memoryMiB"] for other in idle
                                  if not status["models"][other["model"]].get("active"))
                if used - reclaimable > available:
                    return False
            device_free = hw.get("deviceFreeMiB", {}).get(s["device"], 0)
            if s["device"] != "cpu" and device_free + reclaimable < s["memoryMiB"]:
                return False
        required = session.node["reserveMiB"] + (s["memoryMiB"] if cold else 0)
        free = hw.get("availableMiB", 0)
        return (free + reclaimable >= required
                and (not cold or hw.get("admissionMiB", free) + reclaimable >= s["memoryMiB"]))

    def models(self, target=None):
        with self.lock:
            return sorted({key[1] for key in self.routes
                           if (target is None or key[0] == target) and self.ready(key, targeted=target is not None)})

    def model_list(self, target, management=False):
        # Open WebUI reads llama.cpp's status.value. Keep server arguments,
        # file names and device details out of both discovery endpoints.
        with self.lock:
            if target is None:
                names = self.models()
                states = {}
            else:
                session = self.sessions.get(target)
                if session is None:
                    raise Failure(404)
                states = session.status.get("models", {})
                if management:
                    if not states or time.monotonic() - session.sampled > 45:
                        raise Failure(503)
                    names = sorted(m for m, state in states.items()
                                   if (target, m) in self.routes and state.get("cached"))
                else:
                    names = self.models(target)
            data = []
            for name in names:
                entry = dict(id=name, object="model", created=0, owned_by="homelab")
                if target is not None:
                    entry["status"] = {"value": "loaded" if states.get(name, {}).get("loaded") else "unloaded"}
                if not management:
                    entry["homelab"] = {"ready_nodes": sorted(
                        node for node, model in self.routes
                        if model == name and (target is None or node == target)
                        and self.ready((node, model), targeted=target is not None)
                    )}
                data.append(entry)
            return dict(object="list", data=data)

    @contextmanager
    def reserve(self, model, target, body):
        limit = body.get("max_completion_tokens", body.get("max_tokens", 1))
        if type(limit) is not int or limit < 1 or ("max_tokens" in body and "max_completion_tokens" in body):
            raise Failure(400)
        with self.lock:
            candidates = [k for k, s in self.routes.items()
                          if k[1] == model and (target is None or k[0] == target)
                          and (not body.get("tools") or s["tools"]) and s["context"] > limit]
        if not candidates:
            raise Failure(404)

        def rank(key):
            m = self.metrics[key]
            # Prefer a warm instance when equally busy, then measured generation speed.
            state = self.sessions[key[0]].status.get("models", {}).get(key[1], {})
            return (m["active"] / self.routes[key]["slots"], not state.get("loaded"),
                    -m["tokensPerSecond"], m["last"])

        with self.lock:
            until = time.monotonic() + 3
            while True:
                ready = [k for k in candidates if self.ready(k, targeted=target is not None)]
                if not ready:
                    self.rejected += 1
                    raise Failure(503)
                key = min(ready, key=rank)
                stats = self.metrics[key]
                if stats["active"] < self.routes[key]["slots"]:
                    break
                remaining = until - time.monotonic()
                if remaining <= 0 or self.queue >= 8:
                    self.rejected += 1
                    raise Failure(429)
                self.queue += 1
                try:
                    self.lock.wait(remaining)
                finally:
                    self.queue -= 1
            stats["active"] += 1
            stats["requests"] += 1
            start = stats["last"] = time.monotonic()
        try:
            yield key, stats
        except Exception as error:
            with self.lock:
                stats["errors"] += 1
                if isinstance(error, Failure) and error.status >= 500:
                    stats["retry"] = time.monotonic() + 15
            raise
        finally:
            with self.lock:
                stats["latencyMs"] = round((time.monotonic() - start) * 1000, 1)
                stats["active"] -= 1
                self.lock.notify_all()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, data, code=200):
        payload = json.dumps(data).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def handle_api(self):
        self.started = False
        self.dispatched = False
        self.streaming = False  # Between two events of a started stream.
        try:
            self.route()
        except (ValueError, TypeError, RecursionError, Failure) as error:
            code = error.status if isinstance(error, Failure) else 400
            data = {"error": {"message": self.responses[code][0], "code": code}}
            if not self.started:
                self.reply(data, code)
            elif self.streaming:
                # The status is sent already: tell the client in the stream.
                self.wfile.write(b"data: " + json.dumps(data).encode() + b"\n\n")

    do_GET = do_POST = handle_api

    def left(self):
        """Whether the client hung up. Only a write would tell otherwise."""
        try:
            return bool(select.select([self.connection], [], [], 0)[0]
                        and not self.connection.recv(1, socket.MSG_PEEK))
        except OSError:
            return True

    def authorize(self):
        if len(self.headers.get_all("Authorization", [])) != 1:
            raise Failure(401)
        auth = self.headers.get("Authorization", "").encode()
        admin = self.server.admin is not None and hmac.compare_digest(auth, self.server.admin)
        if not admin and not hmac.compare_digest(auth, self.server.token):
            raise Failure(401)
        return admin

    def target(self):
        if len(self.headers.get_all("X-Homelab-Node", [])) > 1:
            raise Failure(400)
        return self.headers.get("X-Homelab-Node")

    def route(self):
        admin = self.authorize()
        router = self.server.router
        target = self.target()
        if self.command == "GET":
            if self.path == "/catalog" and admin:
                return self.reply(router.catalog)
            if self.path == "/v1/models":
                return self.reply(router.model_list(target))
            if self.path == "/models" and admin and target:
                return self.reply(router.model_list(target, management=True))
            if self.path == "/health":
                ok = bool(router.models())
                return self.reply({"ready": ok}, 200 if ok else 503)
            if self.path == "/metrics" and admin:
                return self.reply(router.snapshot())
            raise Failure(404)
        size = int(self.headers.get("Content-Length", "0"))
        if not 0 < size <= MAX_BODY or self.headers.get("Transfer-Encoding"):
            raise Failure(413)
        body = json.loads(self.rfile.read(size))
        if not isinstance(body, dict) or not isinstance(body.get("model"), str):
            raise Failure(400)
        model = body["model"]
        if self.path in ("/load", "/unload", "/models/load", "/models/unload") and admin:
            if (target, model) not in router.routes:
                raise Failure(404)
            action = self.path.rsplit("/", 1)[1]
            session = router.sessions[target]
            list(session.rpc(action, model))
            session.refresh()
            with router.lock:
                if action == "load":
                    router.metrics[target, model]["retry"] = 0
                router.lock.notify_all()
            return self.reply({"success": True} if self.path.startswith("/models/") else {"ok": True})
        if self.path != "/v1/chat/completions":
            raise Failure(404)
        stream = body.get("stream", False)
        if type(stream) is not bool:
            raise Failure(400)
        with router.reserve(model, target, body) as ((name, _), stats):
            if "max_tokens" not in body and "max_completion_tokens" not in body:
                context = router.routes[name, model]["context"]
                native = router.catalog.get(model, {}).get("variants")
                body["max_tokens"] = min(2048, context // 2 if native else context - 1)
            action = "targeted-chat" if target is not None else "chat"
            self.dispatched = True
            session = router.sessions[name]
            cold = not session.status.get("models", {}).get(model, {}).get("loaded")
            # A failed or interrupted generation is never replayed on another node.
            sample = bytearray()

            def generate():
                # Closing the reply before its end cancels the generation.
                with closing(session.rpc(action, model, body, beat=LOOK)) as reply:
                    last = time.monotonic()
                    for chunk in reply:
                        if not chunk:
                            if self.left():
                                raise BrokenPipeError
                            if not stream or time.monotonic() - last < BEAT:
                                continue
                        last = time.monotonic()
                        yield chunk

            with closing(generate()) as chunks:
                if not stream:
                    try:
                        result = json.loads(b"".join(chunks))
                    except ValueError:
                        raise Failure(502) from None
                    if not isinstance(result, dict):
                        raise Failure(502)
                    result["homelab"] = {"node": name}
                    chunks = (json.dumps(result).encode(),)
                for chunk in chunks:
                    if chunk and cold:
                        # The last sample predates this start and whatever it
                        # evicted. Measure before the reservation ends, or the
                        # next request is offered room that is already taken.
                        cold = False
                        try:
                            session.refresh()
                        except Failure:
                            pass  # The monitor samples again.
                    if not self.started:
                        self.send_response(200)
                        self.send_header("X-Homelab-Node", name)
                        self.send_header("Content-Type", "text/event-stream" if stream else "application/json")
                        if not stream:
                            self.send_header("Content-Length", str(len(chunk)))
                        self.end_headers()
                        self.started = True
                    self.streaming = stream and (not sample or sample.endswith(b"\n\n"))
                    if not chunk:
                        # An SSE comment, which clients skip, between two events.
                        if self.streaming:
                            self.wfile.write(b": waiting\n\n")
                        continue
                    self.wfile.write(chunk)
                    sample.extend(chunk)
                    if len(sample) > MAX_BODY:
                        del sample[:-MAX_BODY]
                    self.streaming = stream and sample.endswith(b"\n\n")
            if not self.started:
                raise Failure(502)
            for line in reversed(sample.splitlines()):
                if b'"timings"' in line:
                    try:
                        rate = json.loads(line.removeprefix(b"data: "))["timings"]["predicted_per_second"]
                        with router.lock:
                            stats["tokensPerSecond"] = round(float(rate), 2)
                    except (ValueError, TypeError, KeyError):
                        pass
                    break


class Server(ThreadingHTTPServer):
    slots = threading.BoundedSemaphore(48)

    def process_request(self, request, address):
        request.settimeout(15)
        if self.slots.acquire(False):
            super().process_request(request, address)
        else:
            self.shutdown_request(request)

    def process_request_thread(self, request, address):
        try:
            super().process_request_thread(request, address)
        finally:
            self.slots.release()

    def handle_error(self, *args):
        pass  # Never log request bodies, credentials or engine diagnostics.


class PublicHandler(Handler):
    def authorize(self):
        if self.server.allow_anonymous:
            return False
        return super().authorize()

    def end_headers(self):
        self.send_header("Cache-Control", "no-store, no-transform")
        super().end_headers()

    def route(self):
        host = self.server.hostname
        if (self.headers.get_all("X-Forwarded-Proto") != ["https"]
                or len(self.headers.get_all("Host", [])) != 1
                or self.headers["Host"].lower() not in (host, host + ":443")
                or (self.command, self.path) not in {
                    ("GET", "/v1/models"), ("POST", "/v1/chat/completions")}):
            raise Failure(404)
        super().route()


class PublicServer(Server):
    allow_anonymous = False
    slots = threading.BoundedSemaphore(16)
    admin = None


def publish(private, config):
    import connector

    while True:
        try:
            public = PublicServer(("127.0.0.1", config["originPort"]), PublicHandler)
            break
        except OSError:
            time.sleep(15)
    with public:
        public.allow_anonymous = config.get("allowAnonymous", False)
        public.hostname = config["hostname"]
        public.router, public.token = private.router, private.token
        threading.Thread(target=connector.run, daemon=True).start()
        public.serve_forever()


if __name__ == "__main__":
    os.umask(0o077)
    with Server(("127.0.0.1", 11435), Handler) as server:
        config = json.loads((ROOT / "config.json").read_text())
        server.router = Router(config)
        server.token, server.admin = [b"Bearer " + (ROOT / purpose).read_bytes().strip()
                                       for purpose in ("inference-token", "inference-admin")]
        if min(len(server.token), len(server.admin)) < 39 or server.token == server.admin:
            raise ValueError("invalid credentials")
        threading.Thread(target=server.router.monitor, daemon=True).start()
        if "cloudflare" in config:
            threading.Thread(target=publish, args=(server, config["cloudflare"]), daemon=True).start()
        server.serve_forever()
