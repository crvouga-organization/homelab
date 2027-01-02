"""Loopback OpenAI chat gateway. Only the manager has access to fleet SSH."""
from collections import defaultdict
from contextlib import closing, contextmanager
from functools import partial
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import math
import os
from pathlib import Path
import re
import select
import socket
import threading
import time

from deploy import ADMISSION
import handoff
from session import Failure, Session, VLLM_START_SECONDS

ROOT = Path(__file__).resolve().parent
MAX_BODY = 16 << 20
MAX_EVENT = 1 << 20
# A proxy gives up on a reply that stays silent, Cloudflare after about 100
# seconds. Loading a model and reading a long prompt can take longer.
BEAT = 10
LOOK = 1  # Seconds without output before looking whether the client is still there.
STALE = 45
# Match longevity gpuFailC (85 C) so node-level degraded slot halving at 80 C
# cools the GPU before new admissions pause.
HOT_C = 85
KV_LIMIT = .95
COOLDOWN = 15
QUEUE_LIMIT = 8
BG_GRACE = 0.15
BG_STARVE = 5
BG_WAIT = 12
BG_QUEUE = 4
TITLE_PROMPT = "You are a title generator. You output ONLY a thread title."


def _is_background(body, marked=False):
    if marked:
        return True
    if body.get("tools"):
        return False
    for message in body.get("messages") or []:
        if isinstance(message, dict) and message.get("role") in ("system", "developer"):
            content = message.get("content")
            if isinstance(content, str) and TITLE_PROMPT in content:
                return True
    return False


EVENT_END = re.compile(br"\r?\n\r?\n")


def check_event(lines):
    """Replace upstream error payloads with bounded categories, never diagnostics."""
    data = b"\n".join(line[5:].lstrip() for line in lines if line.startswith(b"data:"))
    error_event = any(line.startswith(b"event:") and line[6:].strip() == b"error" for line in lines)
    if b'"error"' not in data and not error_event:
        return
    try:
        value = json.loads(data)
    except (ValueError, RecursionError):
        raise Failure(502) from None
    if isinstance(value, dict) and ("error" in value or value.get("object") == "error" or error_event):
        error = value.get("error", value)
        code = str(error.get("code")) if isinstance(error, dict) else ""
        if code in ("500", "502", "503"):
            raise Failure(503 if code == "503" else 502)
        if code == "504":
            raise Failure(504)
        raise Failure(400)
    if error_event:
        raise Failure(502)


def stream_events(reply):
    """Keep a partial SSE event private until we know whether it is an error."""
    pending = bytearray()
    for chunk in reply:
        if not chunk:
            yield None if pending else b""  # Check for disconnect even mid-event.
            continue
        start = max(0, len(pending) - 3)
        pending.extend(chunk)
        while match := EVENT_END.search(pending, start):
            if match.end() > MAX_EVENT:
                raise Failure(502)
            event = bytes(pending[:match.end()])
            del pending[:match.end()]
            start = 0
            lines = [line for line in event.splitlines() if line and not line.startswith(b":")]
            if not lines:
                yield b""
                continue
            check_event(lines)
            yield event
        if len(pending) > MAX_EVENT:
            raise Failure(502)
    if pending.strip():
        raise Failure(502)


class Router:
    def __init__(self, config):
        self.catalog = config["catalog"]
        self.sessions = {name: Session(node, config["catalog"])
                         for name, node in config["nodes"].items()}
        self.routes = {(name, s["model"]): s for name, node in config["nodes"].items()
                       for s in node["models"] if s["state"] == "serve"}
        self.lock = threading.Condition()
        self.queue = self.rejected = 0
        # Requests by model that the origin we replaced still has to finish.
        self.elsewhere = {}
        self._checking = set()
        self._bg_queue = 0
        self._bg_active = False
        self.metrics = defaultdict(lambda: dict(active=0, requests=0, errors=0, latencyMs=0,
                                                tokensPerSecond=0, last=0, retry=0, backoff=0,
                                                probing=False, recoveries=0, preTokenRetries=0, lastError=None))

    def reload_admission(self, path):
        # Ansible replaces the existing configuration atomically. Admission
        # changes must leave the sessions and their generations intact.
        config = json.loads(path.read_text())
        nodes = config["nodes"] if "nodes" in config else {config["id"]: config["node"]}
        with self.lock:
            for name, session in self.sessions.items():
                policy = nodes.get(name, {"draining": True})
                for field in ADMISSION:
                    if field in policy:
                        session.node[field] = policy[field]
                    else:
                        session.node.pop(field, None)
            self.lock.notify_all()

    def slots(self, key):
        name, model = key
        state = self.sessions[name].status.get("models", {}).get(model, {})
        slots = self.routes[key]["slots"]
        slots = max(1, slots // 2) if state.get("degraded") else slots
        return max(0, slots - self.elsewhere.get(model, 0))

    def queue_limit(self):
        # Everyone waits while a node is replaced, not only who found no slot.
        replacing = any(session.status.get("replacing") for session in self.sessions.values())
        return Server.CONNECTIONS if replacing else QUEUE_LIMIT

    def speed(self, key):
        name, model = key
        state = self.sessions[name].status.get("models", {}).get(model, {})
        if state.get("engine") == "vllm":
            return state.get("stats", {}).get("vllm", {}).get("generatedTokensPerSecond")
        return self.metrics[key]["tokensPerSecond"]

    def node_snapshot(self, name):
        session = self.sessions[name]
        age = time.monotonic() - session.sampled
        status = session.status if age < STALE else {}
        policy = {k: session.node[k] for k in ADMISSION if k in session.node}
        policy.setdefault("rented", False)
        draining = policy.get("draining", False)
        models = {}
        for model, state in status.get("models", {}).items():
            key = name, model
            stats = self.metrics[key]
            slots = self.slots(key) if key in self.routes else 0
            if draining:
                health = "draining"
            elif stats["probing"] or stats["backoff"] or state.get("startFailed"):
                health = "recovering"
            else:
                health = self.capacity(key, targeted=True)
                if health == "healthy":
                    if stats["active"] >= slots:
                        health = "busy"
                    elif state.get("degraded"):
                        health = "degraded"
            models[model] = dict(state, health=health, effectiveSlots=slots,
                                 **{k: v for k, v in stats.items()
                                    if k not in ("last", "retry", "backoff", "probing")})
            models[model]["tokensPerSecond"] = self.speed(key)
        # One bad model should not sideline healthy siblings.
        states = {m["health"] for m in models.values()}
        health = next((s for s in ("healthy", "degraded", "busy", "recovering") if s in states), "unavailable")
        return {**status, **policy, "models": models, "sampledAt": time.time() - age,
                "health": "draining" if draining else health}

    def snapshot(self):
        with self.lock:
            nodes = {name: self.node_snapshot(name) for name in self.sessions}
            return dict(nodes=nodes, sampledAt=time.time(), queue=self.queue, rejected=self.rejected)

    def prometheus(self):
        """Numeric-only Prometheus exposition for the VictoriaMetrics hub.

        Labels are bounded to the fleet's declared nodes and models plus a
        fixed health vocabulary; no prompts, paths, users or raw diagnostics
        ever appear. Counters are the gateway's cumulative request and error
        counts; gauges are the last sampled values of ``snapshot()``.
        """
        snap = self.snapshot()
        families = {}

        def sample(kind, name, help_text, labels, value):
            try:
                number = float(value)
            except (TypeError, ValueError):
                return
            if not math.isfinite(number):
                return
            label = ",".join(f'{key}="{str(val).replace(chr(92), chr(92) * 2).replace(chr(34), chr(92) + chr(34))}"'
                             for key, val in labels.items())
            # Every digit counts: a rate is the difference of two large totals.
            number = int(number) if number.is_integer() else number
            # One header per family: node_exporter refuses a file that repeats it.
            family = families.setdefault(name, [f"# HELP {name} {help_text}", f"# TYPE {name} {kind}"])
            family.append(f"{name}{{{label}}} {number}" if label else f"{name} {number}")

        gauge, counter = partial(sample, "gauge"), partial(sample, "counter")
        gauge("homelab_inference_queue", "Gateway requests waiting for a slot.", {}, snap.get("queue"))
        counter("homelab_inference_rejected", "Gateway requests rejected for queue capacity.", {}, snap.get("rejected"))
        for node, state in snap.get("nodes", {}).items():
            gauge("homelab_inference_up", "Node reported healthy by the gateway.", {"node": node},
                  1 if state.get("health") == "healthy" else 0)
            hardware = state.get("hardware") or {}
            if hardware.get("gpuTemperatureC") is not None:
                gauge("homelab_inference_gpu_temperature_celsius", "GPU temperature from the node sample.",
                      {"node": node}, hardware["gpuTemperatureC"])
            if hardware.get("gpuPowerWatts") is not None:
                gauge("homelab_inference_gpu_power_watts", "GPU power draw from the node sample.",
                      {"node": node}, hardware["gpuPowerWatts"])
            if hardware.get("vramFreeMiB") is not None:
                gauge("homelab_inference_vram_free_mib", "Free VRAM from the node sample.",
                      {"node": node}, hardware["vramFreeMiB"])
            for model, mstate in state.get("models", {}).items():
                labels = {"node": node, "model": model}
                # Health changes with load. On a counter it would start a new
                # series each time, and lose what was counted in between.
                gauge("homelab_inference_model_loaded", "Model is loaded on the node.",
                      {**labels, "health": str(mstate.get("health", "unknown"))}, 1 if mstate.get("loaded") else 0)
                gauge("homelab_inference_effective_slots", "Slots available for the model.", labels,
                      mstate.get("effectiveSlots"))
                gauge("homelab_inference_active_requests", "Requests in flight for the model.", labels,
                      mstate.get("active"))
                counter("homelab_inference_requests_total", "Gateway requests served for the model.", labels,
                        mstate.get("requests"))
                counter("homelab_inference_errors_total", "Gateway errors for the model.", labels,
                        mstate.get("errors"))
                counter("homelab_inference_recoveries_total", "Successful recoveries for the model.", labels,
                        mstate.get("recoveries"))
                counter("homelab_inference_pre_token_retries_total", "Pre-token retries for the model.", labels,
                        mstate.get("preTokenRetries"))
                gauge("homelab_inference_last_latency_ms", "Last request latency for the model in milliseconds.", labels,
                      mstate.get("latencyMs"))
                gauge("homelab_inference_tokens_per_second", "Last measured decode rate for the model.", labels,
                      mstate.get("tokensPerSecond"))
                engine = mstate.get("stats") or {}
                gauge("homelab_inference_engine_memory_mib", "Engine memory the kernel cannot take back.", labels,
                      engine.get("heldMiB"))
                gauge("homelab_inference_engine_memory_limit_mib", "Memory at which the kernel kills the engine.",
                      labels, engine.get("limitMiB"))
                native = engine.get("llama") or {}
                counter("homelab_inference_llama_prompt_tokens_total", "Prompt tokens processed since the model was loaded.",
                        labels, native.get("promptTokensTotal"))
                counter("homelab_inference_llama_cached_prompt_tokens_total",
                        "Prompt tokens reused from the cache since the model was loaded.",
                        labels, native.get("cachedPromptTokensTotal"))
                counter("homelab_inference_llama_predicted_tokens_total",
                        "Tokens generated since the model was loaded.", labels, native.get("predictedTokensTotal"))
        return "".join(line + "\n" for family in families.values() for line in family)

    def expose(self, path):
        """Hand the exposition to the machine's node_exporter, which runs as
        another user and reads every *.prom file of the directory."""
        tmp = path.with_suffix(".tmp")
        tmp.write_text(self.prometheus())
        tmp.chmod(0o644)
        tmp.replace(path)

    def monitor(self, config=ROOT / "config.json", exposition=None):
        for session in self.sessions.values():
            threading.Thread(target=session.monitor, daemon=True).start()
        while not handoff.retired.is_set():
            try:
                self.reload_admission(config)
            except (OSError, ValueError, KeyError, TypeError, AttributeError):
                pass  # Keep the last complete policy during a replacement.
            self.schedule_recovery()
            try:
                tmp = ROOT / "metrics.tmp"
                tmp.write_text(json.dumps(self.snapshot()))
                tmp.replace(ROOT / "metrics.json")
            except OSError:
                pass
            if exposition:
                try:
                    self.expose(exposition)
                except OSError:
                    pass  # Its age tells the hub (homelab-inference-origin-silent).
            time.sleep(10)

    def recovery_capacity(self, key, *, switch=True):
        """Only an explicit switch may replace a warm sibling to run a probe."""
        name, model = key
        session = self.sessions.get(name)
        if not session or key not in self.routes or (switch and not session.node.get("keepOneLoaded")):
            return None
        stats = self.metrics[key]
        state = session.status.get("models", {}).get(model, {})
        if stats["retry"] > time.monotonic() or not (
                stats["backoff"] or stats["probing"] or state.get("startFailed")):
            return None
        capacity = self.capacity(key, targeted=switch, probe=True)
        if capacity == "unavailable":
            return None
        if stats["probing"] or stats["active"] or state.get("active") or capacity == "busy":
            return "busy"
        return "degraded"

    def schedule_recovery(self, requested=None):
        # Only a request for this model authorizes replacing an idle sibling.
        # The probe itself is always synthetic and runs once per node.
        with self.lock:
            probing = {name for (name, _), stats in self.metrics.items() if stats["probing"]}
            switch = requested is not None
            for key in (requested,) if switch else self.routes:
                name = key[0]
                if name in probing or self.recovery_capacity(key, switch=switch) != "degraded":
                    continue
                stats = self.metrics[key]
                stats["probing"] = True
                probing.add(name)
                threading.Thread(target=self.recover, args=(key, stats, switch), daemon=True).start()

    def recover(self, key, stats, switch):
        name, model = key
        session = self.sessions[name]
        with self.lock:
            spec = self.routes.get(key)
            if not spec or self.metrics[key] is not stats or session.node.get("draining"):
                stats["probing"] = False
                return
        try:
            startup = VLLM_START_SECONDS if spec.get("engine") == "vllm" else 180
            options = {"body": {"switch": True}} if switch else {}
            list(session.rpc("recover", model, timeout=startup + 60, **options))
            session.refresh()
            state = session.status.get("models", {}).get(model, {})
            if not state.get("cached") or state.get("failed") or state.get("startFailed"):
                raise Failure(503)
        except Failure:
            with self.lock:
                stats["backoff"] = min(300, max(COOLDOWN, 2 * stats["backoff"]))
                stats["retry"] = time.monotonic() + stats["backoff"]
        else:
            with self.lock:
                stats["backoff"] = stats["retry"] = 0
                stats["recoveries"] += 1
        finally:
            with self.lock:
                stats["probing"] = False
                self.lock.notify_all()

    def ready(self, key, *, targeted=False, probe=False):
        return self.capacity(key, targeted=targeted, probe=probe) == "healthy"

    def capacity(self, key, *, targeted=False, probe=False):
        """Keep a cached model visible during contention. Only healthy capacity admits a call."""
        name, model = key
        session = self.sessions[name]
        s = self.routes.get(key)
        if s is None:
            return "unavailable"  # Removed while a request waited for it.
        now = time.monotonic()
        status = session.status
        state = status.get("models", {}).get(model, {})
        hw = status.get("hardware", {})
        stats = self.metrics[key]
        free = hw.get("availableMiB", 0)
        headroom = hw.get("admissionMiB", free)
        native = state.get("stats", {}).get("vllm", {})
        if (status.get("replacing") and not state.get("failed") and not session.node.get("draining")
                and now - session.sampled < STALE):
            return "busy"  # The node is being replaced and comes back. Callers wait.
        if (state.get("thermalPause") or session.node.get("draining") or not state.get("cached") or state.get("failed")
                or now - session.sampled >= STALE or (hw.get("gpuTemperatureC") or 0) >= HOT_C
                or min(free, headroom) < max(1, session.node["reserveMiB"])
                or (s["device"] != "cpu" and s["device"] not in hw.get("devices", []))):
            return "unavailable"
        # A stuck engine can still report a full internal queue after every
        # client has left. Only the idle restart may bypass that signal.
        if not probe and (state.get("startFailed") or stats["backoff"] or stats["probing"] or stats["retry"] > now):
            return "unavailable"
        if status.get("starting") or (not probe and (
                native.get("kvCacheUtilization", 0) >= KV_LIMIT or native.get("requestsWaiting", 0))):
            return "busy"
        # Two different cold models can be requested between samples. Reserve
        # their budgets as soon as a request is assigned, even during startup.
        others = [other for other in session.node["models"] if other["model"] != model]
        available = session.node["budgetMiB"] - s["memoryMiB"]
        if session.node.get("keepOneLoaded"):
            # Choosing another model on a dedicated node authorizes a switch.
            targeted = targeted or not probe
            available = min(available, 0)
        def occupied(other):
            usage = self.metrics[name, other["model"]]
            return usage["active"] or usage["probing"]

        reserved = sum(other["memoryMiB"] for other in others if occupied(other))
        if available < 0:
            return "unavailable"
        if reserved > available:
            return "busy"
        cold = not state.get("loaded")
        reclaimable = 0
        if cold:
            idle = [other for other in others
                    if status["models"].get(other["model"], {}).get("loaded") and not occupied(other)]
            used = reserved + sum(other["memoryMiB"] for other in idle)
            if used > available:
                if not targeted:
                    return "unavailable"
                # Only an explicit target may displace warm replicas. The node
                # remeasures actual RAM and device headroom after eviction.
                reclaimable = sum(other["memoryMiB"] for other in idle
                                  if not status["models"][other["model"]].get("active"))
                if used - reclaimable > available:
                    return "busy"
            device_free = hw.get("deviceFreeMiB", {}).get(s["device"], 0)
            if s["device"] != "cpu" and device_free + reclaimable < s["memoryMiB"]:
                return "unavailable"
        required = session.node["reserveMiB"] + (s["memoryMiB"] if cold else 0)
        if free + reclaimable < required or (cold and headroom + reclaimable < s["memoryMiB"]):
            return "unavailable"
        return "healthy"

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
                    if not states or time.monotonic() - session.sampled >= STALE:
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
    def background_gate(self, background, waiting=None):
        if not background:
            yield
            return
        # Give simultaneous interactive arrivals first choice without preempting
        # active generations. Bound queued background turns and prevent starvation.
        start = time.monotonic()
        with self.lock:
            if self._bg_queue >= BG_QUEUE:
                self.rejected += 1
                raise Failure(429)
            self._bg_queue += 1
        try:
            while True:
                with self.lock:
                    elapsed = time.monotonic() - start
                    if elapsed >= BG_WAIT:
                        self.rejected += 1
                        raise Failure(429)
                    if not self._bg_active and elapsed >= BG_GRACE and (
                        elapsed >= BG_STARVE or not any(s["active"] for s in self.metrics.values())
                    ):
                        self._bg_active = True
                        break
                    remaining = BG_WAIT - elapsed
                    delay = BG_GRACE - elapsed if elapsed < BG_GRACE else min(0.2, remaining)
                    self.lock.wait(timeout=max(0.01, min(0.2, delay)))
                if waiting:
                    waiting()
        finally:
            with self.lock:
                self._bg_queue -= 1
        try:
            yield
        finally:
            with self.lock:
                self._bg_active = False
                self.lock.notify_all()

    def verify_loaded(self, key):
        """Confirm whether a warm dedicated model is still healthy after a single 502/504."""
        name, model = key
        with self.lock:
            spec = self.routes.get(key)
            if not spec:
                self._checking.discard(key)
                self.lock.notify_all()
                return
            body = dict(model=model, temperature=0,
                        max_tokens=min(512, max(1, spec["context"] // 4)),
                        stream=False,
                        messages=[dict(role="user", content="Reply only OK.")])
            if spec.get("tools"):
                body["reasoning_effort"] = "low"
        outcome = "deferred"
        try:
            # Not self.reserve: a launcher that wraps it to contain failures of
            # its own would swallow this one. Recovery then never starts, and the
            # two checks set each other off hundreds of times a second.
            with Router.reserve(self, model, name, body, background=False, _probe=True):
                outcome = "failed"
                try:
                    reply = self.sessions[name].rpc("targeted-chat", model, body, timeout=45)
                    choice = json.loads(b"".join(reply))["choices"][0]
                    content = choice["message"].get("content")
                    if (not isinstance(content, str) or not content.strip()
                            or choice.get("finish_reason") in ("error", "content_filter")):
                        raise Failure(502)
                except (ValueError, KeyError, IndexError, TypeError, AttributeError):
                    raise Failure(502) from None
                outcome = "passed"
        except Failure as error:
            if error.status not in (502, 504):
                outcome = "deferred"
        finally:
            with self.lock:
                self._checking.discard(key)
                stats = self.metrics[key]
                stats["lastGenerationCheck"] = outcome
                self.lock.notify_all()

    @contextmanager
    def reserve(self, model, target, body, *, waiting=None, background=None, _probe=False):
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
            session = self.sessions[key[0]]
            state = session.status.get("models", {}).get(model, {})
            speed = self.speed(key) or 0
            return (bool(state.get("degraded")), bool(session.node.get("rented")),
                    not state.get("loaded"), m["active"] / self.slots(key), -speed, m["last"])

        is_background = _is_background(body) if background is None else bool(background)
        check = False
        try:
            with self.background_gate(is_background, waiting):
                with self.lock:
                    until = time.monotonic() + (VLLM_START_SECONDS if waiting else 3)
                    queued = False  # Who was let in stays, whatever the limit is later.
                    while True:
                        ready = [k for k in candidates if self.ready(k, targeted=target is not None)]
                        recovery = self.recovery_capacity((target, model)) if target and not ready else None
                        if recovery == "degraded" and (not waiting or (
                                (queued or self.queue < self.queue_limit()) and time.monotonic() < until)):
                            self.schedule_recovery((target, model))
                        if not ready and not (waiting and (recovery or any(
                                self.capacity(k, targeted=target is not None) == "busy" for k in candidates))):
                            self.rejected += 1
                            raise Failure(503)
                        free = [k for k in ready if self.metrics[k]["active"] < self.slots(k)]
                        if free:
                            ranks = {k: rank(k) for k in free}
                            key = min(free, key=ranks.get)
                            # Keep unrelated currencies and unknown prices in performance
                            # order. Only compare prices within the winning class.
                            node = self.sessions[key[0]].node
                            if node.get("rented") and node.get("currency") and "hourlyRate" in node:
                                peers = [k for k in free if ranks[k][:2] == ranks[key][:2]
                                         and self.sessions[k[0]].node.get("currency") == node["currency"]
                                         and "hourlyRate" in self.sessions[k[0]].node]
                                key = min(peers, key=lambda k: (self.sessions[k[0]].node["hourlyRate"], ranks[k]))
                            stats = self.metrics[key]
                            break
                        remaining = until - time.monotonic()
                        if remaining <= 0 or not queued and self.queue >= self.queue_limit():
                            self.rejected += 1
                            raise Failure(429)
                        self.queue += 1
                        queued = True
                        try:
                            self.lock.wait(min(remaining, LOOK) if waiting else remaining)
                            if waiting:
                                # A slow or disconnected client must not hold up other
                                # admissions, status requests or generation completions.
                                self.lock.release()
                                try:
                                    waiting()
                                finally:
                                    self.lock.acquire()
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
                            session = self.sessions[key[0]]
                            state = session.status.get("models", {}).get(key[1], {})
                            isolate = (not _probe and error.status in (502, 504)
                                       and session.node.get("keepOneLoaded")
                                       and state.get("loaded"))
                            if isolate:
                                stats["lastFailureDetails"] = dict(
                                    status=error.status,
                                    seconds=round(time.monotonic() - start, 1),
                                    streaming=bool(body.get("stream")),
                                    tools=bool(body.get("tools")),
                                    structured=bool(body.get("response_format")),
                                )
                                if key not in self._checking:
                                    self._checking.add(key)
                                    check = True
                            else:
                                stats["retry"] = time.monotonic() + COOLDOWN
                                # 503 also covers an admission race. A failed generation
                                # or a wedged engine needs a verified restart.
                                if error.status in (502, 504):
                                    stats["backoff"] = COOLDOWN
                    raise
                finally:
                    with self.lock:
                        stats["latencyMs"] = round((time.monotonic() - start) * 1000, 1)
                        stats["active"] -= 1
                        self.lock.notify_all()
        finally:
            if check:
                threading.Thread(target=self.verify_loaded, args=(key,), daemon=True).start()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, data, code=200):
        payload = json.dumps(data).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        if code == 429 or code >= 500:
            self.send_header("Retry-After", "5")  # As the edge does (edge/worker.mjs).
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def reply_text(self, text, code=200):
        payload = text.encode()
        self.send_response(code)
        self.send_header("Content-Type", "text/plain; version=0.0.4")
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

    def priority(self):
        values = self.headers.get_all("X-Homelab-Priority", [])
        if len(values) > 1 or (values and values[0] not in ("background", "interactive")):
            raise Failure(400)
        return values[0] if values else None

    def start_stream(self, name):
        self.send_response(200)
        self.send_header("X-Homelab-Node", name)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        self.started = self.streaming = True

    def queue_node(self, model):
        return None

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
            if self.path == "/prometheus" and admin:
                # Loopback-only by construction (Server binds 127.0.0.1 and the
                # public handler never reaches this route); admin token only.
                return self.reply_text(router.prometheus())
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
        last_beat = None

        def waiting():
            nonlocal last_beat
            if self.left():
                raise BrokenPipeError
            now = time.monotonic()
            if last_beat is None or now - last_beat >= BEAT:
                if not self.started:
                    self.start_stream(queue_node)
                self.wfile.write(b": waiting\n\n")
                last_beat = now

        queue_node = self.queue_node(model) if stream else None
        priority = self.priority()
        extra = {} if priority is None else {"background": priority == "background"}
        with router.reserve(model, target, body, waiting=waiting if queue_node else None,
                            **extra) as ((name, _), stats):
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
                received = False
                last = time.monotonic()
                try:
                    for attempt in range(2):
                        try:
                            with closing(session.rpc(action, model, body, beat=LOOK)) as reply:
                                for chunk in stream_events(reply) if stream else reply:
                                    if chunk:
                                        received = True
                                    else:
                                        if self.left():
                                            raise BrokenPipeError
                                        if chunk is None or not stream or time.monotonic() - last < BEAT:
                                            continue
                                    last = time.monotonic()
                                    yield chunk
                            if not received:
                                raise Failure(502)
                            return
                        except Failure as error:
                            # Before headers the edge owns failover. After a
                            # heartbeat we can only retry here, on this node.
                            with router.lock:
                                stats["lastError"] = {400: "invalid-request", 502: "generation",
                                                      503: "unavailable", 504: "timeout"}.get(error.status, "other")
                            if (attempt or received or not cold or not stream or not self.started
                                    or error.status not in (502, 503)
                                    or self.headers.get("X-Homelab-Retry") == "true"):
                                raise
                            if self.left():
                                raise BrokenPipeError from None
                            # The last monitor sample can still show the cold
                            # launch. The failed RPC is closed, so it is now
                            # safe to sample the shared session again.
                            if session.status.get("starting"):
                                session.refresh()
                            if self.left():
                                raise BrokenPipeError from None
                            with router.lock:
                                if not router.ready((name, model), targeted=target is not None):
                                    raise
                                stats["preTokenRetries"] += 1
                finally:
                    # Status and tokens share one reader. Drain or cancel the
                    # reply first so a full token queue cannot block status.
                    # Still measure any eviction before releasing the slot.
                    if cold and received:
                        try:
                            session.refresh()
                        except Failure:
                            pass  # The monitor samples again.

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
                    if stream and not self.started:
                        self.start_stream(name)
                    elif not self.started:
                        self.send_response(200)
                        self.send_header("X-Homelab-Node", name)
                        self.send_header("Content-Type", "application/json")
                        self.send_header("Content-Length", str(len(chunk)))
                        self.end_headers()
                        self.started = True
                    if not chunk:
                        # An SSE comment, which clients skip, between two events.
                        self.wfile.write(b": waiting\n\n")
                        continue
                    self.wfile.write(chunk)
                    sample.extend(chunk)
                    if len(sample) > MAX_EVENT:
                        del sample[:-MAX_EVENT]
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
    CONNECTIONS = 48
    slots = threading.BoundedSemaphore(CONNECTIONS)

    def server_bind(self):
        listener = handoff.adopt(self.server_address)
        if listener is None:
            super().server_bind()
        else:
            self.socket.close()
            self.socket = listener
            self.server_address = listener.getsockname()
            self.server_name, self.server_port = self.server_address[:2]
        handoff.register(self)

    def server_close(self):
        handoff.forget(self)
        super().server_close()

    def process_request(self, request, address):
        request.settimeout(60)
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
