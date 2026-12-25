"""Authenticated loopback origin for one Ubuntu worker."""
import json
import os
from pathlib import Path
import threading

import control
from gateway import Failure, Handler, Router, Server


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

    def queue_node(self):
        return self.server.node if self.headers.get("X-Homelab-Wait") == "true" else None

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
                if not state or state["health"] not in ("healthy", "degraded", "busy"):
                    continue
                models.append(dict(id=key[1], health=state["health"], reclaim=not router.ready(key),
                                   loaded=bool(state.get("loaded")), active=state["active"],
                                   slots=state["effectiveSlots"], tools=spec["tools"], context=spec["context"],
                                   tokensPerSecond=state["tokensPerSecond"], recoveries=state["recoveries"]))
        self.reply(dict(node=node, models=models, **{k: summary[k] for k in
                        ("health", "sampledAt", "rented", "hourlyRate", "currency") if k in summary}))


def main():
    os.umask(0o077)
    root = Path(__file__).resolve().parent
    config = json.loads((root / "edge-origin.json").read_text())
    token = (root / "edge-origin-token").read_bytes().strip()
    if len(token) < 32:
        raise ValueError("invalid origin credential")
    node = config["id"]
    with Server(("127.0.0.1", config["port"]), OriginHandler) as server:
        server.node = node
        server.token, server.admin = b"Bearer " + token, None
        placement, catalog = dict(config["node"], ssh=None), config["catalog"]
        runtime = control.restore(placement, catalog)
        server.router = Router(dict(nodes={node: placement}, catalog=catalog))
        control.serve(control.Control(server.router, node, runtime))
        threading.Thread(target=server.router.monitor, args=(root / "edge-origin.json",), daemon=True).start()
        server.serve_forever()


if __name__ == "__main__":
    main()
