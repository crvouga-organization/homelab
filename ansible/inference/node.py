"""One private stdio session per node. EOF releases every model on the node."""
import base64
import json
import os
import sys
import threading
import time

import artifacts
from engine import Engine, hardware, memory, admission_memory


class Busy(Exception):
    pass


class Node:
    def __init__(self, config, catalog):
        self.config = config
        self.catalog = catalog
        self.specs = {s["model"]: s for s in config["models"]}
        self.lock = threading.RLock()
        self.engines = {}
        self.active = {m: 0 for m in self.specs}
        self.last = {}
        self.paths = {}
        self.failures = set()
        self.unavailable = set()

    def reconcile(self):
        wanted = {self.catalog[m]["sha256"] for m, s in self.specs.items()
                  if s["state"] != "absent"}
        for model, spec in self.specs.items():
            try:
                artifact = self.catalog[model]
                if spec["state"] != "absent":
                    self.paths[model] = artifacts.fetch(artifact)
                elif artifact["sha256"] not in wanted:
                    artifacts.remove(artifact)
                self.failures.discard(model)
            except Exception:
                self.failures.add(model)

    def stop(self, model):
        with self.lock:
            if self.active[model]:
                raise Busy()
            if model in self.engines:
                self.engines.pop(model).close()

    def expire(self):
        with self.lock:
            if not self.engines:
                return
            pressure = memory()[1] < self.config["reserveMiB"]
            for model in list(self.engines):
                if not self.active[model] and (
                    time.monotonic() - self.last[model] >= self.specs[model]["idleSeconds"]
                    or pressure or not self.engines[model].healthy()
                ):
                    self.stop(model)

    def acquire(self, model):
        with self.lock:
            s = self.specs[model]
            if model not in self.paths or s["state"] != "serve":
                raise Busy()
            if self.active[model] >= s["slots"]:
                raise Busy()
            if model in self.engines and not self.engines[model].healthy():
                self.stop(model)
            free = memory()[1] - self.config["reserveMiB"]
            if free < 0:
                raise Busy()
            if model not in self.engines:
                used = sum(self.specs[m]["memoryMiB"] for m in self.engines)
                if s["memoryMiB"] > min(free, admission_memory(), self.config["budgetMiB"] - used):
                    raise Busy()
                if s["device"] != "cpu" and hardware()["deviceFreeMiB"].get(s["device"], 0) < s["memoryMiB"]:
                    raise Busy()
                engine = Engine(s, self.paths[model])
                try:
                    engine.start()
                    if memory()[1] < self.config["reserveMiB"]:
                        raise Busy()
                except Exception:
                    self.unavailable.add(model)
                    engine.close()
                    raise
                self.unavailable.discard(model)
                self.engines[model] = engine
            self.active[model] += 1
            return self.engines[model]

    def run(self, action, model, body):
        if action == "status":
            info = hardware()
            with self.lock:
                result = {"hardware": info, "models": {}}
                for m, s in self.specs.items():
                    engine = self.engines.get(m)
                    result["models"][m] = {
                        "state": s["state"], "device": s["device"],
                        "cached": m in self.paths, "failed": m in self.failures, "startFailed": m in self.unavailable,
                        "loaded": bool(engine and engine.healthy()),
                        "active": self.active[m], "slots": s["slots"],
                        "stats": engine.stats() if engine else {},
                    }
            yield json.dumps(result).encode()
        elif action == "unload":
            self.stop(model)
        elif action in ("load", "chat"):
            engine = self.acquire(model)
            try:
                if action == "chat":
                    yield from engine.chat(body)
            finally:
                with self.lock:
                    self.active[model] -= 1
                    self.last[model] = time.monotonic()
        else:
            raise ValueError()


def main():
    os.umask(0o077)
    policy = json.loads(sys.stdin.buffer.readline())
    node = Node(policy["node"], policy["catalog"])
    output = threading.Lock()
    slots = threading.BoundedSemaphore(2 + sum(s["slots"] for s in node.specs.values()))

    def send(key, data=None, error=None):
        with output:
            print(json.dumps([key, data, error]), flush=True)

    def request(key, action, model, body):
        error = None
        try:
            for chunk in node.run(action, model, body):
                send(key, base64.b64encode(chunk).decode())
        except Busy:
            error = 503
        except ValueError:
            error = 400
        except Exception:
            error = 502
        finally:
            slots.release()
        send(key, error=error)

    def maintain():
        while True:
            time.sleep(3)
            node.expire()

    def downloads():
        for delay in (60, 300, 1800):
            node.reconcile()
            if not node.failures:
                return
            time.sleep(delay)
        node.reconcile()

    # Do not suspend eviction during a long download.
    threading.Thread(target=downloads, daemon=True).start()
    threading.Thread(target=maintain, daemon=True).start()
    try:
        for line in sys.stdin.buffer:
            args = json.loads(line)
            if slots.acquire(False):
                threading.Thread(target=request, args=args, daemon=True).start()
            else:
                send(args[0], error=429)
    finally:
        with node.lock:
            for engine in node.engines.values():
                engine.close()


if __name__ == "__main__":
    main()
