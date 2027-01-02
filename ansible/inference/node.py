"""The engines of one node. Without a host (host.py) it serves one private
stdio session, and EOF releases every model on the node."""
import base64
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import threading
import time

import artifacts
import cuda_engine
import ikllama
import variants
import selection
import native
from engine import Engine, hardware, memory, admission_memory


GGUF = ("llama.cpp", ikllama.NAME)
SLOT_WAIT = 3  # Seconds.
PROBE_SECONDS = 30
PROBE_TOKENS = 512  # Reasoning before a tool call also counts against this budget.
PROBE_BYTES = 65536


def longevity_status():
    try:
        with open('/run/homelab-longevity/status.json', encoding='utf-8') as stream:
            data = json.load(stream)
        if 0 <= time.time() - data['sampledAt'] <= 90:
            return data
    except (OSError, ValueError, KeyError, TypeError):
        pass
    return {}


def heat_level():
    return max(longevity_status().get('levels', {}).values(), default=0)


class Busy(Exception):
    pass


class Removed(Exception):
    pass


class Call:
    """One request, which its client may abandon before or while it generates."""
    def __init__(self):
        self.lock = threading.Lock()
        self.cancelled = False
        self.abort = None

    def started(self, abort):
        with self.lock:
            self.abort = abort
            cancelled = self.cancelled
        if cancelled:
            abort()

    def cancel(self):
        with self.lock:
            self.cancelled = True
            abort = self.abort
        if abort:
            abort()


def probe(engine, spec, call):
    """Exercise the chat path, including a local, synthetic tool round trip."""
    timer = threading.Timer(PROBE_SECONDS, call.cancel)
    timer.daemon = True
    timer.start()
    messages = []

    def complete(**options):
        if call.cancelled:
            raise RuntimeError("probe cancelled")
        body = dict(model=spec["model"], messages=list(messages), temperature=0,
                    max_tokens=min(PROBE_TOKENS, max(1, spec["context"] // 4)), **options)
        response = bytearray()
        for chunk in engine.chat(body, call.started):
            if call.cancelled or len(response) + len(chunk) > PROBE_BYTES:
                raise RuntimeError("probe exceeded limit")
            response.extend(chunk)
        choice = json.loads(response)["choices"][0]
        if choice.get("finish_reason") in ("length", "error", "content_filter"):
            raise RuntimeError("incomplete probe response")
        return choice["message"]

    try:
        if spec["tools"]:
            tool = dict(type="function", function=dict(name="ping", parameters=dict(type="object", properties={})))
            messages.append(dict(role="user", content="Call ping with no arguments. Then repeat its result."))
            message = complete(tools=[tool], tool_choice=dict(type="function", function=dict(name="ping")))
            invocation, = message["tool_calls"]
            if (invocation["function"]["name"] != "ping" or not invocation["id"]
                    or json.loads(invocation["function"]["arguments"]) != {}):
                raise RuntimeError("invalid probe tool call")
            messages.extend([dict(role="assistant", content="", tool_calls=[invocation]),
                             dict(role="tool", tool_call_id=invocation["id"], content="OK")])
        else:
            messages.append(dict(role="user", content="Reply OK."))
        content = complete()["content"]
        if call.cancelled or not isinstance(content, str) or not re.search(r"\bOK\b", content, re.IGNORECASE):
            raise RuntimeError("invalid probe response")
    finally:
        timer.cancel()


class Node:
    def __init__(self, config, catalog, last_model_path=None):
        self.config = config
        self.catalog = catalog
        self.last_model_path = Path(last_model_path) if last_model_path else Path(__file__).resolve().with_name('last-model')
        self.specs = {s["model"]: s for s in config["models"]}
        # The last model served, remembered across restarts so the first
        # request after a power cut does not wait for a whole load. Only a
        # model this node still serves is remembered.
        self.last_used = None
        try:
            remembered = self.last_model_path.read_text().strip()
        except OSError:
            remembered = None
        if remembered in self.specs and self.specs[remembered]["state"] == "serve":
            self.last_used = remembered
        self.lock = threading.RLock()
        self.engines = {}
        self.starting = None
        self.active = {m: 0 for m in self.specs}
        self.last = {}
        self.paths = {}
        self.selected = {}
        self.scores = {}
        self.partial = set()
        self.rejected = set()
        self.failures = set()
        self.unavailable = set()
        self.downloaded = {}
        self.building = False
        self.retiring = False
        self.resuming = False
        self.changed = threading.Event()

    def preload_target(self):
        """The model to load as soon as its weights are ready: the declared
        preload, else the last model served. None when neither is served."""
        for name in (self.config.get("preload"), self.last_used):
            if name in self.specs and self.specs[name]["state"] == "serve":
                return name
        return None

    def remember(self, model):
        """Keep `model` as the last one served, for the next restart."""
        if self.last_used == model:
            return
        self.last_used = model
        try:
            pending = self.last_model_path.with_suffix('.tmp')
            pending.write_text(model + '\n')
            pending.replace(self.last_model_path)
        except OSError:
            pass  # Preloading is a kindness, not a reason to fail a request.

    def reconfigure(self, config, catalog):
        """Take over what a running engine does not depend on. False when the
        rest differs, which needs another node."""
        def fixed(spec):
            return {k: v for k, v in spec.items() if k not in ("memoryMiB", "idleSeconds")}

        with self.lock:
            specs = {s["model"]: s for s in config["models"]}
            if (config["backend"] != self.config["backend"] or catalog != self.catalog
                    or {m: fixed(s) for m, s in specs.items()} != {m: fixed(s) for m, s in self.specs.items()}):
                return False
            for model, engine in self.engines.items():
                if specs[model]["memoryMiB"] != self.specs[model]["memoryMiB"]:
                    engine.resize(specs[model]["memoryMiB"])
            self.config, self.specs = config, specs
            return True

    def add(self, spec, pin):
        with self.lock:
            model = spec["model"]
            self.catalog[model] = pin
            self.active[model] = 0
            self.specs[model] = spec
        self.changed.set()

    def remove(self, model):
        with self.lock:
            self.stop(model)
            if self.last_used == model:
                self.last_used = None
                try:
                    self.last_model_path.unlink(missing_ok=True)
                except OSError:
                    pass
            # A download in progress notices, and ends.
            del self.specs[model], self.active[model]
            pin = self.catalog.pop(model)
            for known in (self.paths, self.selected, self.scores, self.last, self.downloaded):
                known.pop(model, None)
            for group in (self.partial, self.rejected, self.failures, self.unavailable):
                group.discard(model)
            if not any(spec.get("engine") == ikllama.NAME for spec in self.specs.values()):
                ikllama.request_cancel()
        self.discard(pin)

    def discard(self, pin):
        with self.lock:
            keep = {digest for model, spec in self.specs.items() if spec["state"] != "absent"
                    for digest in artifacts.digests(self.catalog[model])}
            # Under the lock, or a model added now could lose a file it shares.
            artifacts.remove({k: v for k, v in pin.items() if k not in ("variants", "huggingface")}, keep)

    def progress(self, model, pin):
        def report(done):
            if self.catalog.get(model) is not pin:
                raise Removed()
            self.downloaded[model] = done
        return report

    def downloads(self):
        """Retry incomplete artifacts until ready. A catalog change wakes us immediately."""
        delays = (60, 300, 1800)
        attempt = 0
        while True:
            self.changed.clear()
            self.reconcile()
            pending = self.failures or self.partial
            if self.changed.wait(delays[attempt] if pending else None):
                attempt = 0
            else:
                attempt = min(attempt + 1, len(delays) - 1)

    def reconcile(self):
        wanted = set()
        with self.lock:
            specs, catalog = dict(self.specs), dict(self.catalog)
        for model, spec in specs.items():
            if spec["state"] == "absent":
                continue
            pin = catalog[model]
            for name in variants.candidates(spec, pin, self.config["backend"]):
                if name in GGUF:
                    wanted |= artifacts.digests(pin)
                elif name in cuda_engine.ENGINES:
                    wanted.add(variants.digest(pin["huggingface"]))
                else:
                    wanted.add(variants.digest(pin["variants"][name]))
        for model, spec in specs.items():
            if model in self.paths and model not in self.partial:
                continue
            pin = catalog[model]
            base = {k: v for k, v in pin.items() if k not in ("variants", "huggingface")}
            try:
                if spec["state"] == "absent":
                    if base:
                        artifacts.remove(base, wanted)
                    for files in pin.get("variants", {}).values():
                        if variants.digest(files) not in wanted:
                            variants.remove(files)
                else:
                    paths = dict(self.paths.get(model, {}))
                    eligible = list(variants.candidates(spec, pin, self.config["backend"]))
                    for name in eligible:
                        if name in paths:
                            continue
                        try:
                            if name == ikllama.NAME:
                                self.building = True
                                ikllama.clear_cancel()
                                try:
                                    ikllama.install()
                                except ikllama.Cancelled:
                                    raise Removed()
                                finally:
                                    self.building = False
                            if name in GGUF:
                                paths[name] = artifacts.fetch(base, self.progress(model, pin))
                            elif name in cuda_engine.ENGINES:
                                checkpoint = cuda_engine.validate_checkpoint(pin["huggingface"])
                                cuda_engine.discard_damaged(checkpoint)
                                paths[name] = checkpoint
                            else:
                                paths[name] = variants.fetch(pin["variants"][name])
                        except (OSError, ValueError, RuntimeError, subprocess.SubprocessError):
                            continue
                    if not paths:
                        raise ValueError("no compatible artifacts")
                    with self.lock:
                        if self.catalog.get(model) is not pin:
                            raise Removed()  # Or added again with another file.
                        self.paths[model] = paths
                        if len(paths) < len(eligible):
                            self.partial.add(model)
                        else:
                            self.partial.discard(model)
                self.failures.discard(model)
                if (model == self.preload_target() and spec["state"] == "serve"
                        and not self.config.get("draining") and model not in self.engines):
                    # Admission may be busy. Keep verified weights ready for
                    # ordinary requests and let the gateway recover failures.
                    try:
                        list(self.run("load", model, None))
                    except (Busy, RuntimeError):
                        pass
                    finally:
                        self.resuming = False
            except Removed:
                # What arrived after the removal has no owner.
                try:
                    self.discard(pin)
                except OSError:
                    pass  # This thread has other models to fetch.
            except Exception:
                with self.lock:
                    if self.catalog.get(model) is pin:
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
                if self.active[model]:
                    continue
                if not self.engines[model].healthy():
                    self.unavailable.add(model)
                if (model in self.unavailable or pressure or (not self.config.get("keepOneLoaded") and
                        time.monotonic() - self.last[model] >= self.specs[model]["idleSeconds"])):
                    self.stop(model)

    def make_room(self, needed, *, targeted):
        # Plan the whole eviction before stopping anything. With an active
        # generation the remaining budget may be too small even after eviction.
        # A dedicated node reserves its entire capacity for one model.
        budget = self.config["budgetMiB"]
        if self.config.get("keepOneLoaded"):
            targeted = True
            budget = min(budget, needed)
        spare = budget - sum(self.specs[m]["memoryMiB"] for m in self.engines)
        if spare >= needed:
            return
        if not targeted:
            raise Busy()
        idle = sorted((m for m in self.engines if not self.active[m]), key=self.last.get)
        for count, model in enumerate(idle, 1):
            spare += self.specs[model]["memoryMiB"]
            if spare >= needed:
                for victim in idle[:count]:
                    self.stop(victim)
                return
        raise Busy()

    def launch(self, spec, paths, name):
        free = memory()[1] - self.config["reserveMiB"]
        if spec["memoryMiB"] > min(free, admission_memory()):
            raise Busy()
        device = spec["device"]
        if device != "cpu" and hardware()["deviceFreeMiB"].get(device, 0) < spec["memoryMiB"]:
            raise Busy()
        pin = self.catalog[spec["model"]]
        simple = bool(pin.get("variants")) and not spec["tools"]
        shards = [artifacts.locations(file)[0] for file in pin.get("shards", [])]
        options = dict(spec, engine=name, simple=simple, shards=shards)
        if "dflash2" in pin:
            options["drafter"] = artifacts.locations(pin["dflash2"])[0]
        if "mmproj" in pin:
            options["mmproj"] = artifacts.locations(pin["mmproj"])[0]
        engine = Engine(options, paths[name])
        # Startup owns the scheduling lock and can take minutes. Publish a
        # stable inventory for the status thread until the engine is ready.
        self.starting = self.model_states(starting=True)
        try:
            engine.start()
            if memory()[1] < self.config["reserveMiB"]:
                raise Busy()
            return engine
        except Exception:
            engine.close()
            raise
        finally:
            self.starting = None

    def acquire(self, model, body=None, *, targeted=False):
        # The gateway gives a slot away as soon as it has asked to cancel its
        # call, which ends here a moment later. A refusal would make the
        # gateway avoid this instance for a while.
        until = time.monotonic() + SLOT_WAIT
        while self.active[model] >= self.specs[model]["slots"] and time.monotonic() < until:
            time.sleep(0.02)
        with self.lock:
            s = self.specs[model]
            if model not in self.paths or s["state"] != "serve" or self.retiring:
                raise Busy()
            level = heat_level()
            if level >= 2 or self.active[model] >= (max(1, s["slots"] // 2) if level else s["slots"]):
                raise Busy()
            paths = self.paths[model]
            if body and not native.supports(body) and ikllama.NAME not in paths and not any(e in paths for e in cuda_engine.ENGINES):
                if "llama.cpp" not in paths:
                    raise ValueError("unsupported native request")
                paths = {"llama.cpp": paths["llama.cpp"]}
            if model in self.engines and not self.engines[model].healthy():
                self.unavailable.add(model)
            if model in self.unavailable and body is not None:
                raise RuntimeError("engine needs verification")
            if model in self.engines and (self.selected[model] not in paths or model in self.unavailable):
                self.stop(model)
            free = memory()[1] - self.config["reserveMiB"]
            if free < 0:
                raise Busy()
            if model not in self.engines:
                self.make_room(s["memoryMiB"], targeted=targeted)

                def launch(name):
                    return self.launch(s, paths, name)

                order, scores = selection.rank(s, self.catalog[model], paths,
                                               hardware() if len(paths) > 1 else {}, launch)
                if len(paths) > 1:
                    self.scores[model] = scores
                    self.rejected.discard(model)
                    if len(order) != len(paths):
                        self.rejected.add(model)
                for name in order:
                    try:
                        engine = launch(name)
                    except (RuntimeError, OSError, ValueError):
                        self.rejected.add(model)
                        continue
                    if len(self.paths[model]) == 1:
                        self.rejected.discard(model)
                    self.selected[model] = name
                    self.unavailable.discard(model)
                    self.engines[model] = engine
                    break
                else:
                    self.unavailable.add(model)
                    raise RuntimeError("no healthy engine")
            self.active[model] += 1
            return self.engines[model]

    def recover(self, model, call, *, switch=False):
        with self.lock:
            if not switch and self.config.get("keepOneLoaded") and self.engines.keys() - {model}:
                raise Busy()
            self.stop(model)  # Refuses a restart while any generation is active.
            engine = self.acquire(model)
        try:
            probe(engine, self.specs[model], call)
        except Exception:
            with self.lock:
                self.unavailable.add(model)
            raise
        finally:
            with self.lock:
                self.active[model] -= 1
                self.last[model] = time.monotonic()
                if model in self.unavailable:
                    self.stop(model)
                else:
                    self.remember(model)

    def model_states(self, *, starting=False):
        models = {}
        level = heat_level()
        for m, s in self.specs.items():
            engine = None if starting else self.engines.get(m)
            loaded = bool(engine and engine.healthy())
            models[m] = {
                "engine": self.selected.get(m), "candidates": list(self.paths.get(m, {})),
                "benchmark": self.scores.get(m, {}), "thermalPause": level >= 2,
                "degraded": bool(level) or m in self.partial or m in self.rejected,
                "state": s["state"], "device": s["device"],
                "cached": m in self.paths, "failed": m in self.failures,
                "startFailed": m in self.unavailable or bool(engine and not loaded),
                "loaded": loaded,
                "active": self.active[m], "slots": s["slots"],
                "downloadedBytes": self.downloaded.get(m, 0),
                "stats": engine.stats() if engine else {},
            }
        return models

    def status(self):
        # Sample hardware even while starting. Never renew an old reading or
        # offer a slot until the normal locked status can be measured again.
        while not self.lock.acquire(timeout=0.1):
            starting = self.starting
            if starting is not None:
                return dict(hardware=hardware(), building=self.building, starting=True, models=starting)
        try:
            models = self.model_states()
        finally:
            self.lock.release()
        # Until the model is back, or cannot be, callers of the last node wait.
        target = self.preload_target() if self.resuming else None
        back = {"replacing": True} if target and target not in self.engines and target not in self.failures else {}
        return dict(hardware=hardware(), building=self.building, models=models, **back)

    def run(self, action, model, body, call=None):
        if action == "status":
            yield json.dumps(self.status()).encode()
        elif action == "unload":
            self.stop(model)
        elif action == "add":
            self.add(body["placement"], body["artifact"])
        elif action == "remove":
            self.remove(model)
        elif action == "recover":
            self.recover(model, call or Call(), switch=body == {"switch": True})
        elif action in ("load", "chat", "targeted-chat"):
            engine = self.acquire(model, body, targeted=action != "chat")
            try:
                if action != "load":
                    call = call or Call()
                    if not call.cancelled:
                        yield from engine.chat(body, call.started)
            finally:
                with self.lock:
                    self.active[model] -= 1
                    self.last[model] = time.monotonic()
                    self.remember(model)
        else:
            raise ValueError()


def start(config, catalog, resume=False):
    node = Node(config, catalog)
    node.resuming = resume

    def maintain():
        while True:
            time.sleep(3)
            node.expire()

    # Do not suspend eviction during a long download.
    threading.Thread(target=node.downloads, daemon=True).start()
    threading.Thread(target=maintain, daemon=True).start()
    return node


def converse(node, source, sink):
    """Answer one gateway until it leaves. What it still waits for ends with it."""
    output = threading.Lock()
    calls = {}

    def send(key, data=None, error=None):
        with output:
            sink.write(json.dumps([key, data, error]).encode() + b"\n")
            sink.flush()

    def request(key, action, model, body, call):
        error = None
        try:
            for chunk in node.run(action, model, body, call):
                send(key, base64.b64encode(chunk).decode())
        except Busy:
            error = 503
        except ValueError:
            error = 400
        except Exception:
            error = 502
        finally:
            calls.pop(key, None)
        try:
            send(key, error=error)
        except (OSError, ValueError):
            pass  # The gateway left.

    try:
        for line in source:
            args = json.loads(line)
            if args[1] == "cancel":
                call = calls.get(args[0])
                if call:
                    call.cancel()
            elif len(calls) < 2 + sum(s["slots"] for s in list(node.specs.values())):
                call = calls[args[0]] = Call()
                threading.Thread(target=request, args=(*args, call), daemon=True).start()
            else:
                send(args[0], error=429)
    finally:
        for call in list(calls.values()):
            call.cancel()


def main():
    os.umask(0o077)
    mode = os.environ.pop("HOMELAB_INFERENCE_NODE", None)
    if mode:
        import host
        return host.attach() if mode == "attach" else host.serve(start, converse)
    policy = json.loads(sys.stdin.buffer.readline())
    node = start(policy["node"], policy["catalog"])
    try:
        converse(node, sys.stdin.buffer, sys.stdout.buffer)
    finally:
        with node.lock:
            for engine in node.engines.values():
                engine.close()


if __name__ == "__main__":
    main()
