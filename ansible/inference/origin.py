"""Authenticated loopback origin for one Ubuntu worker."""
import json
import os
from pathlib import Path
import signal
import sys
import threading
import time

import control
import handoff
import host
from gateway import Failure, Handler, Router, Server


# Where the worker's node_exporter looks (ansible/observability/agent.yml).
EXPOSITION = Path("/var/lib/node_exporter/inference/homelab-inference.prom")


class OriginServer(Server):
    # ThreadingHTTPServer normally abandons requests when the listener exits.
    # Keep the session reader and engine alive until the last handler returns.
    daemon_threads = False

    def stop(self, *_):
        # shutdown must run outside the thread running serve_forever.
        threading.Thread(target=self.shutdown, daemon=True).start()


class OriginHandler(Handler):
    def end_headers(self):
        self.send_header("Cache-Control", "no-store, no-transform")
        super().end_headers()

    def reply(self, data, code=200):
        if code in (429, 503) and not self.dispatched:
            self.admission_rejected = True
        super().reply(data, code)

    def send_response(self, code, message=None):
        super().send_response(code, message)
        if getattr(self, "admission_rejected", False):
            self.send_header("X-Homelab-Admission", "rejected")
            self.admission_rejected = False

    def target(self):
        # The gateway asks for this only when no replica has spare capacity:
        # unload idle models here to make room, as an explicit target does.
        return self.server.node if self.headers.get("X-Homelab-Reclaim") == "true" else None

    def queue_node(self, model):
        if self.headers.get("X-Homelab-Wait") == "true":
            return self.server.node
        with self.server.router.lock:
            if self.target() and self.server.router.recovery_capacity((self.server.node, model)):
                return self.server.node

    def route(self):
        if (self.command, self.path) == ("POST", "/v1/chat/completions"):
            if self.headers.get_all("X-Homelab-Node"):
                raise Failure(400)
            return super().route()
        if (self.command, self.path) != ("GET", "/status"):
            raise Failure(404)
        self.authorize()
        router = self.server.router
        with router.lock:
            node = self.server.node
            summary = router.node_snapshot(node)
            models = []
            for key, spec in router.routes.items():
                if key[0] != node:
                    continue
                state = summary["models"].get(key[1])
                if not state:
                    continue
                health = router.recovery_capacity(key) if state["health"] == "recovering" else state["health"]
                if health not in ("healthy", "degraded", "busy"):
                    continue
                models.append(dict(id=key[1], health=health, reclaim=not router.ready(key),
                                   loaded=bool(state.get("loaded")), active=state["active"],
                                   slots=state["effectiveSlots"], tools=spec["tools"], context=spec["context"],
                                   tokensPerSecond=state["tokensPerSecond"], recoveries=state["recoveries"]))
        self.reply(dict(node=node, models=models, **{k: summary[k] for k in
                        ("health", "sampledAt", "rented", "hourlyRate", "currency") if k in summary}))


def measured(session):
    """Return once the node has answered, whatever it is doing."""
    until = time.monotonic() + handoff.READY_SECONDS - 10
    while True:
        try:
            return session.refresh()
        except Failure:
            if time.monotonic() >= until:
                raise SystemExit("the node does not answer") from None
            time.sleep(1)


def main():
    os.umask(0o077)
    root = Path(__file__).resolve().parent
    config = json.loads((root / "edge-origin.json").read_text())
    token = (root / "edge-origin-token").read_bytes().strip()
    if len(token) < 32:
        raise ValueError("invalid origin credential")
    node = config["id"]
    # Vulkan engines need the render group, which a unit of their own lacks.
    if sys.platform == "linux" and config["node"]["backend"] != "vulkan":
        os.environ[host.MODE] = "attach"
    with OriginServer(("127.0.0.1", config["port"]), OriginHandler) as server:
        server.node = node
        server.token, server.admin = b"Bearer " + token, None
        placement, catalog = dict(config["node"], ssh=None), config["catalog"]
        runtime = control.restore(placement, catalog)
        server.router = Router(dict(nodes={node: placement}, catalog=catalog))
        ended = handoff.take_over(server.router, lambda: measured(server.router.sessions[node]))
        control.serve(control.Control(server.router, node, runtime))
        threading.Thread(target=server.router.monitor, args=(root / "edge-origin.json", EXPOSITION), daemon=True).start()
        signal.signal(signal.SIGTERM, server.stop)
        handoff.notify("READY=1")
        handoff.settled()
        server.serve_forever()
    # systemd ends the whole unit with us. Our predecessor is part of it.
    ended.wait()


if __name__ == "__main__":
    main()
