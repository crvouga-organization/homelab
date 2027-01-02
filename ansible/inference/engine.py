"""Private llama.cpp model management and OpenAI chat within each placement's budget."""
import atexit
import base64
from functools import cache, partial
import http.client
import json
import math
import os
from pathlib import Path
import re
import select
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time

VLLM_START_SECONDS = 1800
SERVER = Path(__file__).parent / "bin" / "llama-server"
# Built by ikllama.py. This file also runs alone, so it imports no sibling.
IK = "ik_llama.cpp"
IK_SERVER = Path(__file__).parent / "ik" / "llama-server"
LINUX = sys.platform == "linux"
MIB = 1 << 20
# A private PID namespace makes the kernel reap the router and its children
# when the Bubblewrap monitor exits, including on supervisor pipe EOF.
ISOLATE = ["/usr/bin/bwrap", "--unshare-net", "--unshare-pid", "--dev-bind", "/", "/",
           "--proc", "/proc", "--die-with-parent", "--"]


def _environment():
    # In particular, never inherit LLAMA_ARG_*, provider credentials or proxies.
    return {k: os.environ[k] for k in ("PATH", "HOME", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS")
            if k in os.environ}


def _read(*command):
    try:
        return subprocess.check_output(command, stderr=subprocess.DEVNULL, env=_environment(),
                                       timeout=5, text=True)
    except (OSError, subprocess.SubprocessError, UnicodeError):
        return ""


@cache
def _can_isolate():
    # The router binds a Unix socket, but its child servers use TCP loopback.
    # Keep single-server mode on machines without private network namespaces.
    return LINUX and _read(*ISOLATE, "/usr/bin/printf", "ok") == "ok"


def scope_headroom(path):
    """A recently unloaded checkpoint can still be on the active file LRU."""
    try:
        caps = [(path / name).read_text().strip() for name in ("memory.high", "memory.max")]
        maximum = min(int(n) for n in caps if n != "max")
        current = int((path / "memory.current").read_text())
        values = dict(row.split() for row in (path / "memory.stat").read_text().splitlines())
        reclaimable = int(values.get("inactive_file", 0))
        # Do not rely on evicting mapped weights or writing dirty pages.
        # Without the breakdown, keep the conservative inactive-only estimate.
        fields = ("file_mapped", "file_dirty", "file_writeback")
        if "active_file" in values and all(k in values for k in fields):
            protected = sum(int(values[k]) for k in fields)
            reclaimable += max(0, int(values["active_file"]) - protected)
        return max(0, maximum - current + min(current, reclaimable)) // MIB
    except (OSError, ValueError):
        return None


def admission_memory():
    # systemd-run creates scopes below app.slice, outside the SSH login scope.
    free = memory()[1]
    if LINUX:
        uid = os.getuid()
        user = Path(f"/sys/fs/cgroup/user.slice/user-{uid}.slice")
        manager = user / f"user@{uid}.service"
        for path in (user, manager, manager / "app.slice"):
            headroom = scope_headroom(path)
            if headroom is not None:
                free = min(free, headroom)
    return free


def memory():
    if LINUX:
        memory = dict(re.findall(r"^(MemTotal|MemAvailable):\s+(\d+)", Path("/proc/meminfo").read_text(), re.M))
        total = int(memory["MemTotal"]) // 1024
        available = int(memory["MemAvailable"]) // 1024
    else:
        total = int(_read("/usr/sbin/sysctl", "-n", "hw.memsize") or 0) // MIB
        vm = _read("/usr/bin/vm_stat")
        page = re.search(r"page size of (\d+)", vm)
        pages = re.findall(r"Pages (?:free|inactive|speculative):\s+(\d+)", vm)
        available = sum(map(int, pages)) * int(page[1]) // MIB if page else 0

    return total, available


def hardware():
    total, available = memory()
    devices = re.findall(r"^\s*([\w.-]+): (.+) \((\d+) MiB, (\d+) MiB free\)",
                         _read(SERVER, "--list-devices"), re.M)
    devices = [d for d in devices if re.fullmatch(r"(?:MTL|Vulkan|CUDA)[0-9]+", d[0])
               and not re.search(r"llvmpipe|lavapipe|swiftshader|software rasterizer", d[1], re.I)]
    busy = []
    adapters = []
    if LINUX:
        for device in sorted(Path("/sys/class/drm").glob("renderD*/device")):
            try:
                driver = (device / "driver").resolve(strict=True).name
                info = dict(line.split("=", 1) for line in (device / "uevent").read_text().splitlines() if "=" in line)
                adapter = dict(driver=driver, id=info.get("PCI_ID", info.get("OF_COMPATIBLE_0")))
                if (device / "mem_info_vram_total").exists():
                    adapter["total"] = int((device / "mem_info_vram_total").read_text()) // MIB
                    adapter["used"] = int((device / "mem_info_vram_used").read_text()) // MIB
                adapters.append(adapter)
            except (OSError, ValueError):
                continue
        for file in Path("/sys/class/drm").glob("card*/device/gpu_busy_percent"):
            try:
                busy.append(int(file.read_text()))
            except (OSError, ValueError):
                pass
        if any(name.startswith("CUDA") for name, *_ in devices):
            values = _read("nvidia-smi", "--query-gpu=utilization.gpu", "--format=csv,noheader,nounits")
            busy.extend(int(v) for v in values.split() if v.isdigit())
    else:
        data = _read("/usr/sbin/ioreg", "-r", "-c", "IOAccelerator", "-l")
        busy.extend(int(n) for n in re.findall(r'"Device Utilization %"=(\d+)', data))
    capacity = {d[0]: int(d[3]) for d in devices}
    cuda_metrics = {}
    if LINUX and any(name.startswith("CUDA") for name, *_ in devices):
        raw_cuda = _read("nvidia-smi", "--query-gpu=power.draw,temperature.gpu", "--format=csv,noheader,nounits")
        if raw_cuda.strip():
            cols = [c.strip() for c in raw_cuda.splitlines()[0].split(",")]
            if len(cols) >= 2:
                try:
                    cuda_metrics["gpuPowerWatts"] = float(cols[0])
                    cuda_metrics["gpuTemperatureC"] = float(cols[1])
                except ValueError:
                    pass
    return dict(admissionMiB=admission_memory(), adapters=adapters, deviceFreeMiB=capacity, architecture=os.uname().machine, os=sys.platform, cpu=os.cpu_count(), load1=os.getloadavg()[0], ramMiB=total,
                availableMiB=available, devices=[d[0] for d in devices],
                gpu=[d[1] for d in devices], vramMiB=sum(int(d[2]) for d in devices) or sum(a.get("total", 0) for a in adapters),
                vramFreeMiB=sum(capacity.values()) if devices else sum(a.get("total", 0) - a.get("used", 0) for a in adapters), gpuUtilization=max(busy, default=None), **cuda_metrics)


def _supervise():
    # A pipe survives systemd-run --scope's exec. EOF also covers a killed
    # gateway, even though the server lives in a separate scope on Linux.
    argv = sys.argv[1:]
    if argv[:1] == ["--no-nice"]:
        argv = argv[1:]
    else:
        os.nice(10)
    with subprocess.Popen(argv, stdin=subprocess.DEVNULL) as server:
        while server.poll() is None:
            if select.select([0], [], [], 0.25)[0]:
                server.terminate()
                try:
                    server.wait(3)
                except subprocess.TimeoutExpired:
                    server.kill()
                return


def _relay(path, port, command, *, watch_owner=False):
    """Serve a TCP-only server on a Unix socket, inside its private network."""
    def pump(source, target):
        try:
            while data := source.recv(65536):
                target.sendall(data)
        except OSError:
            pass
        # Either side leaving ends both: a client that hangs up must stop the
        # generation it asked for.
        for end in (source, target):
            _hang_up(end)

    def connect(client):
        with client:
            try:
                upstream = socket.create_connection(("127.0.0.1", port), 5)
            except OSError:
                return  # Still loading.
            with upstream:
                upstream.settimeout(None)
                back = threading.Thread(target=pump, args=(upstream, client), daemon=True)
                back.start()
                pump(client, upstream)
                back.join()

    with socket.socket(socket.AF_UNIX) as listener:
        listener.bind(path)
        listener.listen(64)
        # CUDA runs directly in its scope. The isolated relay instead has a
        # supervisor outside Bubblewrap and inherits /dev/null as stdin.
        readers = [listener, 0] if watch_owner else [listener]
        with subprocess.Popen(command, stdin=subprocess.DEVNULL, start_new_session=watch_owner) as server:
            try:
                while server.poll() is None:
                    ready = select.select(readers, [], [], 0.25)[0]
                    if 0 in ready:
                        break
                    if listener in ready:
                        client, _ = listener.accept()
                        threading.Thread(target=connect, args=(client,), daemon=True).start()
            finally:
                if watch_owner:
                    # The API server may exit before its GPU workers.
                    try:
                        os.killpg(server.pid, signal.SIGTERM)
                        server.wait(3)
                    except (ProcessLookupError, subprocess.TimeoutExpired):
                        pass
                    try:
                        os.killpg(server.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass


class _Connection(http.client.HTTPConnection):
    def __init__(self, path, timeout):
        super().__init__("localhost", timeout=timeout)
        self.path = path

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self.path)


_VLLM_FIELDS = {
    "num_requests_running": "requestsRunning",
    "num_requests_waiting": "requestsWaiting",
    "kv_cache_usage_perc": "kvCacheUtilization",
    "num_preemptions_total": "preemptionsTotal",
    "prompt_tokens_total": "promptTokensTotal",
    "generation_tokens_total": "generatedTokensTotal",
    "time_to_first_token_seconds_sum": "ttftSecondsSum",
    "time_to_first_token_seconds_count": "ttftSamples",
    "prefix_cache_queries_total": "prefixCacheQueriesTotal",
    "prefix_cache_hits_total": "prefixCacheHitsTotal",
    "spec_decode_num_drafts_total": "dflashDraftsTotal",
    "spec_decode_num_draft_tokens_total": "dflashDraftTokensTotal",
    "spec_decode_num_accepted_tokens_total": "dflashAcceptedTokensTotal",
    "request_failure_total": "requestsFailedTotal",
    "request_queue_time_seconds_sum": "queueTimeSecondsSum",
    "request_queue_time_seconds_count": "queueTimeSecondsCount",
}


def _vllm_values(text, dflash):
    """One private server per replica. Aggregate series and discard every label."""
    values = {}
    for line in text.splitlines():
        match = re.fullmatch(r"vllm:(\w+)(?:\{(.*)\})?\s+(\S+)(?:\s+\d+)?", line.strip())
        if not match:
            continue
        name, labels, raw = match.groups()
        key = _VLLM_FIELDS.get(name)
        if name == "request_success_total":
            reason = re.search(r'(?:^|,)\s*finish(?:ed)?_reason="(error|abort)"(?:,|$)', labels or "")
            if reason:
                key = "errorsTotal" if reason[1] == "error" else "requestsAbortedTotal"
        if not key or (key.startswith("dflash") and not dflash):
            continue
        try:
            value = float(raw)
        except ValueError:
            continue
        if not 0 <= value <= 2**53 - 1:
            continue
        if key not in ("kvCacheUtilization", "ttftSecondsSum", "queueTimeSecondsSum"):
            if not value.is_integer():
                continue
            value = int(value)
        values[key] = values.get(key, 0) + value
    if "errorsTotal" in values:
        values.setdefault("requestsFailedTotal", values.pop("errorsTotal"))
    if values.get("kvCacheUtilization", 0) > 1:
        del values["kvCacheUtilization"]
    return {k: v for k, v in values.items() if v <= 2**53 - 1}


def _vllm_measurements(values, previous, seconds):
    result = dict(values)
    for key, numerator, denominator in (
        ("prefixCacheHitRate", "prefixCacheHitsTotal", "prefixCacheQueriesTotal"),
        ("dflashAcceptanceRate", "dflashAcceptedTokensTotal", "dflashDraftTokensTotal"),
    ):
        if values.get(denominator) and numerator in values and values[numerator] <= values[denominator]:
            result[key] = values[numerator] / values[denominator]
    if values.get("ttftSamples") and "ttftSecondsSum" in values:
        result["ttftMeanMs"] = 1000 * values["ttftSecondsSum"] / values["ttftSamples"]
    if values.get("dflashDraftsTotal") and "dflashAcceptedTokensTotal" in values:
        result["dflashMeanAcceptanceLength"] = 1 + values["dflashAcceptedTokensTotal"] / values["dflashDraftsTotal"]
    # A reset, missing counter or failed scrape must not produce a rate.
    for key in ("promptTokens", "generatedTokens"):
        total = key + "Total"
        if seconds > 0 and total in previous and total in values and values[total] >= previous[total]:
            result["windowSeconds"] = seconds
            result[key] = values[total] - previous[total]
            result[key + "PerSecond"] = result[key] / seconds
    return result


class _VllmMetrics:
    """Sample outside both engine and node locks. Never wait on a scrape in stats()."""
    def __init__(self, path, dflash):
        self.path = path
        self.dflash = dflash
        self.stop = threading.Event()
        self.latest = None

    def _read(self):
        conn = _Connection(self.path, 1)
        try:
            conn.request("GET", "/metrics")
            with conn.getresponse() as response:
                if response.status != 200:
                    return {}
                body = response.read(MIB + 1)
                return _vllm_values(body.decode(), self.dflash) if len(body) <= MIB else {}
        except (OSError, http.client.HTTPException, ValueError):
            return {}
        finally:
            conn.close()

    def run(self):
        previous, last = {}, 0
        while not self.stop.is_set():
            values = self._read()
            now = time.monotonic()
            sample = _vllm_measurements(values, previous, now - last)
            self.latest = (now, dict(sample, sampledAt=time.time())) if sample else None
            previous, last = values, now
            self.stop.wait(10)

    def snapshot(self):
        sample = self.latest
        if sample and time.monotonic() - sample[0] <= 25:
            return {"vllm": sample[1]}
        return {}


_LLAMA_FIELDS = {
    "prompt_tokens_total": "promptTokensTotal",
    "prompt_tokens_cached_total": "cachedPromptTokensTotal",
    "tokens_predicted_total": "predictedTokensTotal",
}


def _llama_values(text):
    """One private server per replica. Aggregate series and discard labels."""
    values = {}
    for line in text.splitlines():
        match = re.fullmatch(r"llamacpp:(\w+)(?:\{(.*)\})?\s+(\S+)(?:\s+\d+)?", line.strip())
        if not match:
            continue
        key = _LLAMA_FIELDS.get(match.group(1))
        if not key:
            continue
        try:
            value = float(match.group(3))
        except ValueError:
            continue
        if not 0 <= value <= 2**53 - 1 or not value.is_integer():
            continue
        values[key] = values.get(key, 0) + int(value)
    return values


def _llama_measurements(values, previous, seconds):
    result = dict(values)
    for key, total in (("promptTokens", "promptTokensTotal"), ("predictedTokens", "predictedTokensTotal")):
        if seconds > 0 and total in previous and total in values and values[total] >= previous[total]:
            result[key] = values[total] - previous[total]
            result[key + "PerSecond"] = result[key] / seconds
    return result


class _LlamaMetrics:
    """Sample llama-server /metrics outside both locks, like _VllmMetrics.

    Telemetry only: a failed scrape yields no sample, never blocks a load.
    A router answers only for a model it is asked about by name.
    """
    def __init__(self, path, model=None):
        self.path = path
        self.query = f"/metrics?model={model}" if model else "/metrics"
        self.stop = threading.Event()
        self.latest = None

    def _read(self):
        conn = _Connection(self.path, 1)
        try:
            conn.request("GET", self.query)
            with conn.getresponse() as response:
                if response.status != 200:
                    return {}
                body = response.read(MIB + 1)
                return _llama_values(body.decode()) if len(body) <= MIB else {}
        except (OSError, http.client.HTTPException, ValueError):
            return {}
        finally:
            conn.close()

    def run(self):
        previous, last = {}, 0
        while not self.stop.is_set():
            values = self._read()
            now = time.monotonic()
            sample = _llama_measurements(values, previous, now - last)
            self.latest = (now, dict(sample, sampledAt=time.time())) if sample else None
            previous, last = values, now
            self.stop.wait(10)

    def snapshot(self):
        sample = self.latest
        if sample and time.monotonic() - sample[0] <= 25:
            return {"llama": sample[1]}
        return {}


def _hang_up(sock):
    try:
        sock.shutdown(socket.SHUT_RDWR)
    except OSError:
        pass  # The reply has ended.


FIELDS = set("""model messages stream stream_options max_tokens max_completion_tokens temperature
                top_p stop seed presence_penalty frequency_penalty logprobs top_logprobs
                user n tools tool_choice parallel_tool_calls response_format reasoning_effort""".split())


def _check_refs(value):
    # llama.cpp converts schemas to grammars. Only local references are safe.
    if isinstance(value, dict):
        ref = value.get("$ref", "#")
        if not isinstance(ref, str) or not ref.startswith("#"):
            raise ValueError("external schema references are unsupported")
        for child in value.values():
            _check_refs(child)
    elif isinstance(value, list):
        for child in value:
            _check_refs(child)


def _finite(value):
    number = float(value)
    if not math.isfinite(number):
        raise ValueError("non-finite tool argument")
    return number


def _normalize_tool_history(tools, messages):
    """Validate prior assistant tool calls without mutating caller input."""
    no_inputs = set()
    for tool in tools:
        fn = tool.get("function")
        schema = fn.get("parameters")
        if (isinstance(schema, dict) and schema.get("type") == "object"
                and not schema.get("properties") and not schema.get("required")
                and set(schema) <= {"$schema", "type", "properties", "required",
                                    "additionalProperties", "description"}
                and isinstance(fn.get("name"), str)):
            no_inputs.add(fn["name"])
    out = []
    for message in messages:
        if message.get("role") != "assistant" or message.get("tool_calls") is None:
            out.append(message)
            continue
        calls = message["tool_calls"]
        if not isinstance(calls, list):
            raise ValueError("unsupported tool_calls")
        updated = []
        changed = False
        for call in calls:
            fn = call.get("function") if isinstance(call, dict) else None
            if not isinstance(fn, dict) or not isinstance(fn.get("name"), str) or not fn["name"]:
                raise ValueError("unsupported tool_call function")
            original = args = fn.get("arguments")
            try:
                if isinstance(args, str):
                    args = json.loads(args, parse_constant=_finite, parse_float=_finite) if args.strip() else None
                if args is None and fn["name"] in no_inputs:
                    args = {}
                    original = None
                if not isinstance(args, dict):
                    raise ValueError("unsupported tool_call arguments")
                # Keep valid argument strings byte-identical for prompt caching while
                # rejecting non-finite numbers and lone surrogates before llama.cpp.
                encoded = json.dumps(args, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
                encoded.encode("utf-8")
            except (TypeError, RecursionError, OverflowError, UnicodeError):
                raise ValueError("unsupported tool_call arguments") from None
            if isinstance(original, str):
                updated.append(call)
            else:
                updated.append({**call, "function": {**fn, "arguments": encoded}})
                changed = True
        out.append({**message, "tool_calls": updated} if changed else message)
    return out


def _payload(body, model, *, images=False):
    if not isinstance(body, dict):
        raise ValueError("invalid chat request")
    messages = body.get("messages")
    if (body.keys() - FIELDS or body.get("model", model) != model or
            not isinstance(messages, list) or not messages or body.get("n", 1) != 1):
        raise ValueError("unsupported chat request")
    if "response_format" in body:
        fmt = body["response_format"]
        if not isinstance(fmt, dict) or fmt.get("type") not in ("text", "json_object", "json_schema"):
            raise ValueError("unsupported response format")
    tools = body.get("tools", [])
    if not isinstance(tools, list) or not all(
            isinstance(tool, dict) and tool.get("type") == "function" and
            isinstance(tool.get("function"), dict) for tool in tools):
        raise ValueError("only function tools are supported")
    normalized = _normalize_tool_history(tools, [_message(message, images) for message in messages])
    _check_refs(body)
    return json.dumps({**body, "messages": normalized, "model": model}, allow_nan=False).encode()


# OpenCode replays vLLM's "reasoning" alongside the assistant's reply.
# Normalize it to the existing reasoning_content field before dispatch.
def _message(message, images):
    if not isinstance(message, dict):
        raise ValueError("unsupported message")
    out = message.copy()
    if out.get("role") == "assistant":
        if out.get("refusal") in (None, ""):
            out.pop("refusal", None)
        reasoning = out.pop("reasoning", None)
        if reasoning is not None:
            if out.get("reasoning_content") not in (None, reasoning):
                raise ValueError("conflicting reasoning fields")
            out["reasoning_content"] = reasoning
        if out.get("reasoning_content") is not None:
            if not isinstance(out["reasoning_content"], str):
                raise ValueError("unsupported reasoning")
            if out.get("content") is None:
                out["content"] = ""
        elif out.get("content") is None and not out.get("tool_calls"):
            out["content"] = ""
    if out.keys() - {"role", "content", "name", "tool_calls", "tool_call_id", "reasoning_content"}:
        raise ValueError("unsupported message")
    content = out.get("content")
    if isinstance(content, str) or (content is None and out.get("tool_calls")):
        return out
    if not isinstance(content, list):
        raise ValueError("unsupported content")
    parts = []
    for part in content:
        if (isinstance(part, dict) and part.keys() == {"type", "text"}
                and part["type"] == "text" and isinstance(part["text"], str)):
            parts.append(part)
        elif out.get("role") in ("user", "tool") and _inline_image(part):
            parts.append(part if images else {"type": "text", "text": (
                "[Image unavailable. Use text evidence or another tool. Do not assume what it shows.]"
            )})
        else:
            raise ValueError("unsupported content part")
    out["content"] = parts
    if not images and parts != content:
        out["content"] = "\n".join(part["text"] for part in parts)
    return out


def _inline_image(part):
    # Never let a client direct the engine to a URL or local path.
    if not isinstance(part, dict) or part.keys() != {"type", "image_url"} or part["type"] != "image_url":
        return False
    image = part["image_url"]
    if (not isinstance(image, dict) or image.keys() - {"url", "detail"}
            or image.get("detail", "auto") not in ("auto", "low", "high")):
        return False
    url = image.get("url")
    if not isinstance(url, str):
        return False
    header, _, data = url.partition(",")
    return (header in ("data:image/png;base64", "data:image/jpeg;base64", "data:image/webp;base64")
            and bool(data) and bool(base64.b64decode(data, validate=True)))


class ChatRejected(ValueError):
    """The backend refused the input before returning any answer."""


class Engine:
    def __init__(self, spec, path):
        self.spec = dict(spec)
        self.path = path
        self._lock = threading.Lock()
        self._process = self._directory = self._socket = None
        self._active = self._completed = 0
        self._router = False
        self._metrics = None
        self._last_failure = None

    def _llama(self):
        s = self.spec
        device = s["device"]
        cpu = device == "cpu"
        if not cpu and not re.fullmatch(r"(?:Vulkan|CUDA|MTL)[0-9]+", device):
            raise ValueError("expected one device ID")
        args = [sys.executable, "-I", __file__]
        if not cpu:
            args.append("--no-nice")
        shards = [str(path) for path in s.get("shards", [])]
        if self._router:
            # One preset per scope preserves the per-model CPU and memory caps.
            # Use a fixed path in the INI, independent of the user's home path.
            root = Path(self._directory.name)
            weights = root / "weights.gguf"
            weights.symlink_to(self.path.resolve())
            preset = root / "models.ini"
            lines = ["version = 1", f'[{s["model"]}]', f"model = {weights}"]
            if shards:
                lines.append("shard = " + ",".join(shards))
            if s.get("mmproj"):
                lines.append(f'mmproj = {s["mmproj"]}')
            preset.write_text("\n".join(lines) + "\n")
            args.extend([*ISOLATE, SERVER, "--models-preset", preset, "--models-max", "1",
                         "--no-models-autoload"])
        else:
            args.extend([SERVER, "--model", self.path, "--alias", s["model"]])
            if shards:
                args.extend(["--shard", ",".join(shards)])
            if s.get("mmproj"):
                args.extend(["--mmproj", str(s["mmproj"])])
        args.extend(["--host", self._socket, "--offline", "--verbosity", "4", "--no-ui",
                     "--metrics", "--no-agent", "--no-mmproj", "--fit", "off", "--cache-ram", "0",
                     # Some models resume a chat from snapshots, tens of MiB each. The
                     # default of 32 outgrows the memory limit during a long chat.
                     "--ctx-checkpoints", "8",
                     "--threads", str(s["threads"]), "--parallel", str(s["slots"]),
                     "--ctx-size", str(s["context"] * s["slots"]), "--no-kv-unified",
                     "--poll", "0", "--no-context-shift", "--split-mode", "none",
                     "--device", "none" if cpu else device, "--gpu-layers", "0" if cpu else "all"])
        if s.get("simple"):
            # Match the non-thinking Qwen3 template used by both native engines.
            args.extend(["--reasoning", "off", "--chat-template-kwargs", '{"enable_thinking":false}'])
        if cpu:
            args.extend(["--no-op-offload", "--no-kv-offload"])
        if device.startswith("Vulkan"):
            # Avoid paging weights into an already full shared-memory GPU budget.
            # A split model may keep a table of many GiB that is read row by
            # row: that needs the mapping, and only the rows stay in memory.
            args.extend(["--load-mode", "mmap", "--lazy-mode", "auto"] if shards else
                        ["--load-mode", "none", "--lazy-mode", "off"])
            args.extend(["--no-repack", "--no-warmup"])
        if s.get("drafter"):
            args.extend(["--model-draft", str(s["drafter"]), "--spec-type", "draft-dflash2",
                         "--spec-draft-n-max", str(s["speculativeTokens"]),
                         "--spec-draft-sampling", s.get("speculativeSampling", "probabilistic"),
                         "--flash-attn", "on", "--device-draft", device,
                         "--gpu-layers-draft", "all", "--jinja"])
        if s.get("draft") == "mtp":
            # The model's own extra layers guess the next tokens, and it keeps
            # those it would have written itself.
            args.extend(["--spec-type", "draft-mtp"])
        kv = s.get("kvCacheDtype")
        if kv in ("q8_0", "q4_0", "f8_e4m3"):
            args.extend(["--cache-type-k", kv, "--cache-type-v", kv])
            if "--flash-attn" not in args:
                args.extend(["--flash-attn", "on"])
        if s.get("prefixCaching") is False:
            args.append("--no-cache-prompt")
        elif s.get("prefixCaching") is True or s.get("slotPromptSimilarity") is not None or s["slots"] > 1:
            similarity = float(s.get("slotPromptSimilarity", 0.35))
            args.extend(["--cache-prompt", "--slot-prompt-similarity", f"{similarity:g}"])
        if s.get("tools") and "--jinja" not in args:
            args.append("--jinja")
        # How much of a prompt is read at once: more is faster on a GPU, takes
        # more memory, and is how long an abandoned prompt still runs.
        batch = s.get("batch", 512 if cpu or device.startswith("Vulkan") else None)
        if batch:
            args.extend(["--batch-size", str(batch), "--ubatch-size", str(batch)])
        return args

    def _ik(self):
        s = self.spec
        if s["device"] != "cpu" or not _can_isolate():
            raise ValueError("expected an isolated CPU placement")
        # It finds the shards of a model by the name of the first.
        files = [self.path, *s.get("shards", [])]
        names = [Path(self._directory.name) / (f"weights-{n:05}-of-{len(files):05}.gguf" if files[1:] else "weights.gguf")
                 for n in range(1, len(files) + 1)]
        for name, file in zip(names, files):
            name.symlink_to(Path(file).resolve())
        args = [sys.executable, "-I", __file__, *ISOLATE, sys.executable, "-I", __file__, "--relay", self._socket,
                "8080", IK_SERVER, "--model", names[0], "--alias", s["model"], "--host", "127.0.0.1",
                "--port", "8080", "--jinja", "--metrics", "--cache-ram", "0", "--ctx-checkpoints", "8",
                "--threads", str(s["threads"]), "--parallel", str(s["slots"]),
                "--ctx-size", str(s["context"] * s["slots"])]
        if s.get("draft") == "mtp":
            args.extend(["--spec-type", "mtp"])
        if not s.get("shards"):
            # Repack single-file weights into AVX2/AVX-512 interleaved layouts;
            # keep mmap for split models whose lookup shard stays on disk.
            args.append("-rtr")
        kv = s.get("kvCacheDtype")
        if kv in ("q8_0", "q4_0"):
            args.extend(["--cache-type-k", kv, "--cache-type-v", kv])
        if s.get("prefixCaching") is not False and (
                s.get("slotPromptSimilarity") is not None or s["slots"] > 1):
            similarity = float(s.get("slotPromptSimilarity", 0.35))
            args.extend(["--slot-prompt-similarity", f"{similarity:g}"])
        # Its default of 2048 kept a slot for half a minute after the client left.
        batch = str(s.get("batch", 256))
        args.extend(["--batch-size", batch, "--ubatch-size", batch])
        return args

    def _cuda(self, name):
        import cuda_engine
        port = 18000
        inner = cuda_engine.build_args(name, self.spec, self.path, port=port)
        violations = cuda_engine.verify_command_residency(inner)
        if violations:
            raise ValueError("; ".join(violations))
        return [sys.executable, "-I", __file__, "--cuda-relay", self._socket, str(port), *inner]

    def _command(self):
        s = self.spec
        name = s.get("engine", "llama.cpp")
        if name == "llama.cpp":
            args = self._llama()
        elif name == IK:
            args = self._ik()
        elif name in ("vllm", "sglang", "tensorrt-llm"):
            args = self._cuda(name)
        else:
            if name not in ("mlx", "onnx") or s["slots"] != 1 or s["tools"]:
                raise ValueError("invalid native placement")
            root = Path(__file__).parent
            nice = [] if s["device"] == "cpu" else ["--no-nice"]
            args = [sys.executable, "-I", __file__, *nice, root / ("env-" + name) / "bin/python",
                    "-I", root / "native.py", self._socket, self.path, json.dumps(s)]
        if LINUX:
            # Keep CPU inference low-weight, but never starve GPU dispatch threads.
            weight = 10 if s["device"] == "cpu" else 100
            # The worker's run-.scope drop-in overrides MemoryMax on unnamed scopes.
            args = ["/usr/bin/systemd-run", "--user", "--scope", "--quiet", "--collect",
                    "--expand-environment=no", "--unit=homelab-inference-" + os.urandom(12).hex() + ".scope",
                    f"--property=CPUWeight={weight}", "--property=IOWeight=10",
                    f'--property=CPUQuota={100 * s["threads"]}%',
                    f'--property=MemoryMax={s["memoryMiB"]}M', "--property=MemorySwapMax=0", "--", *args]
        return args

    def _drain(self, stream, offloaded):
        with stream:
            selected = False
            for line in iter(lambda: stream.readline(8192), b""):
                if self.spec.get("engine") == "mlx":
                    if line.strip() == b"native-ready mlx MTL0" and self.spec["device"] == "MTL0":
                        offloaded.set()
                    continue
                if b"using device " + self.spec["device"].encode() + b" (" in line:
                    selected = True
                match = re.search(rb"offloaded (\d+)/(\d+) layers to GPU", line)
                if match and selected and match[1] == match[2] and int(match[1]):
                    offloaded.set()

    def start(self):
        # The first vLLM launch can download the checkpoint and compile CUDA graphs.
        deadline = time.monotonic() + (VLLM_START_SECONDS if self.spec.get("engine") == "vllm" else 143)
        offloaded = threading.Event()
        with self._lock:
            if self._process:
                raise RuntimeError("engine already started")
            self._directory = tempfile.TemporaryDirectory(dir="/tmp")
            self._socket = self._directory.name + "/server.sock"
            try:
                self._router = self.spec.get("engine", "llama.cpp") == "llama.cpp" and _can_isolate()
                env = _environment()
                if self.spec.get("engine") in ("vllm", "sglang", "tensorrt-llm"):
                    import cuda_engine
                    env["HF_HOME"] = str(cuda_engine.CACHE)
                    env["CUDA_VISIBLE_DEVICES"] = cuda_engine.gpu_index(self.spec["device"])
                if self._router:
                    env["LLAMA_CACHE"] = self._directory.name
                process = self._process = subprocess.Popen(
                    self._command(), stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT, env=env, start_new_session=True)
                threading.Thread(target=self._drain, args=(process.stdout, offloaded), daemon=True).start()
                atexit.register(self.close)
            except BaseException:
                self._cleanup()
                raise
        try:
            requested = False
            while time.monotonic() < deadline and process.poll() is None:
                state = self._state()
                if state == "unloaded":
                    if requested:
                        break
                    self._manage("load")
                    requested = True
                if state == "loaded" and self._process is process:
                    if self.spec.get("engine") in ("vllm", "sglang", "tensorrt-llm"):
                        import cuda_engine
                        expected_mib = int(self.path.get("weightsBytes", 0)) // MIB
                        check = cuda_engine.verify_live_residency(process.pid, self.spec["device"], expected_mib)
                        if self.spec.get("strictGpuResidency", True) and not check["verified"]:
                            raise RuntimeError("GPU residency unconfirmed: " + "; ".join(check["reasons"]))
                        if self.spec["engine"] == "vllm":
                            dflash = (self.path.get("assistant") or {}).get("method") == "dflash"
                            self._metrics = _VllmMetrics(self._socket, dflash)
                            try:
                                threading.Thread(target=self._metrics.run, daemon=True).start()
                            except RuntimeError:
                                self._metrics = None  # Optional telemetry cannot prevent a load.
                        return
                    if self.spec["device"] == "cpu" or offloaded.wait(0.5):
                        if self.spec.get("engine", "llama.cpp") in ("llama.cpp", IK):
                            self._metrics = _LlamaMetrics(self._socket, self.spec["model"] if self._router else None)
                            try:
                                threading.Thread(target=self._metrics.run, daemon=True).start()
                            except RuntimeError:
                                self._metrics = None  # Optional telemetry cannot prevent a load.
                        return
                    raise RuntimeError("full GPU offload unconfirmed")
                time.sleep(0.1)
            raise RuntimeError("engine failed to start")
        except BaseException:
            with self._lock:
                if self._process is process:
                    self._cleanup()
            raise

    def _cleanup(self):
        atexit.unregister(self.close)
        if self._metrics:
            self._metrics.stop.set()
            self._metrics = None
        process = self._process
        if process:
            process.stdin.close()
            try:
                process.wait(5)
            except subprocess.TimeoutExpired:
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                process.wait()
        if self._directory:
            self._directory.cleanup()
        self._process = self._directory = self._socket = None

    def close(self):
        with self._lock:
            try:
                if self._router and self._process and self._process.poll() is None:
                    self._manage("unload?wait=1")
            except RuntimeError:
                pass  # Closing the supervisor pipe also reaps a wedged router.
            finally:
                self._cleanup()

    def _manage(self, action):
        conn = _Connection(self._socket, 5)
        try:
            payload = json.dumps({"model": self.spec["model"]})
            conn.request("POST", "/models/" + action, payload, {"Content-Type": "application/json"})
            with conn.getresponse() as response:
                if response.status != 200 or json.load(response) != {"success": True}:
                    raise RuntimeError("router rejected model operation")
        except (OSError, http.client.HTTPException, ValueError):
            raise RuntimeError("router operation failed") from None
        finally:
            conn.close()

    def healthy(self):
        process, path = self._process, self._socket
        if not process or not path or process.poll() is not None:
            return False
        # A serialized native server services health probes between generations.
        if self._active and self.spec.get("engine") in ("mlx", "onnx"):
            return True
        state, transient = self._probe_state(timeout=2)
        if state is None and transient and process.poll() is None:
            time.sleep(0.1)
            state, _ = self._probe_state(timeout=2)
        return state == "loaded"

    def _state(self, timeout=1):
        return self._probe_state(timeout=timeout)[0]

    def _probe_state(self, timeout=1):
        conn = _Connection(self._socket, timeout)
        try:
            conn.request("GET", "/models" if self._router else "/health")
            with conn.getresponse() as response:
                if response.status != 200:
                    return None, False
                if not self._router:
                    return "loaded", False
                return next((model["status"]["value"] for model in json.load(response)["data"]
                             if model["id"] == self.spec["model"]), None), False
        except TimeoutError:
            return None, True
        except (OSError, http.client.HTTPException, ValueError, KeyError, TypeError):
            return None, False
        finally:
            conn.close()

    def _record_failure(self, error):
        kind = {"chat failed": "upstream-status",
                "chat interrupted": "transport",
                "engine unavailable": "process"}.get(str(error), "other")
        if isinstance(error.__context__, TimeoutError):
            kind = "socket-timeout"
        with self._lock:
            self._last_failure = kind

    def chat(self, body, started=lambda abort: None):
        """Stream one reply. `started` receives a function that ends it early."""
        images = self.spec.get("engine") == "vllm" or bool(self.spec.get("mmproj"))
        payload = _payload(body, self.spec["model"], images=images)
        try:
            yield from self._generate(payload, started)
        except ChatRejected:
            # A text-only deployment or an image limit must not strand
            # every subsequent turn that replays the same tool result.
            if not images:
                raise
            fallback = _payload(body, self.spec["model"])
            if fallback == payload:
                raise
            try:
                yield from self._generate(fallback, started)
            except RuntimeError as error:
                self._record_failure(error)
                raise
        except RuntimeError as error:
            self._record_failure(error)
            raise

    def _generate(self, payload, started):
        with self._lock:
            if not self._process or self._process.poll() is not None:
                raise RuntimeError("engine unavailable")
            conn = _Connection(self._socket, 600)
            self._active += 1
        try:
            conn.request("POST", "/v1/chat/completions", payload, {"Content-Type": "application/json"})
            # The server stops generating when its client goes away. The socket
            # outlives http.client's own reference to it during the reply.
            started(partial(_hang_up, conn.sock))
            with conn.getresponse() as response:
                if response.status in (400, 422):
                    raise ChatRejected("chat rejected")
                if 400 <= response.status < 500:
                    raise ValueError("chat rejected")
                if response.status != 200:
                    raise RuntimeError("chat failed")
                while chunk := response.read1(65536):
                    yield chunk
            with self._lock:
                self._completed += 1
        except (OSError, http.client.HTTPException):
            raise RuntimeError("chat interrupted") from None
        finally:
            conn.close()
            with self._lock:
                self._active -= 1

    def resize(self, mib):
        """Move the memory limit of the running engine. One that holds more than
        the new limit would be killed by it: that one takes it when it loads again."""
        usage = self.memory_usage()
        process = self._process
        if "heldMiB" not in usage or not process or usage["heldMiB"] * 1.1 > mib:
            return
        try:
            group = Path(f"/proc/{process.pid}/cgroup").read_text().strip().split("::", 1)[1]
            subprocess.run(["/usr/bin/systemctl", "--user", "set-property", "--runtime", group.rsplit("/", 1)[1],
                            f"MemoryMax={mib}M"], check=True, timeout=10, stdin=subprocess.DEVNULL,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except (OSError, IndexError, subprocess.SubprocessError):
            return
        self.spec["memoryMiB"] = mib

    def memory_usage(self):
        process = self._process
        if not process or process.poll() is not None:
            return {}
        try:
            if LINUX:
                group = Path(f"/proc/{process.pid}/cgroup").read_text().strip().split("::", 1)[1]
                path = Path("/sys/fs/cgroup") / group.lstrip("/")
                if path.name.startswith("homelab-inference-"):
                    current = int((path / "memory.current").read_text())
                    usage = {"memoryMiB": current // MIB,
                             "peakMiB": int((path / "memory.peak").read_text()) // MIB}
                    # The cache of the weights fills any limit and is given back
                    # on demand. Only the rest can get the engine killed.
                    stats = dict(line.split() for line in (path / "memory.stat").read_text().splitlines())
                    cache = sum(int(stats[key]) for key in ("active_file", "inactive_file", "slab_reclaimable"))
                    usage["heldMiB"] = max(0, current - cache) // MIB
                    limit = (path / "memory.max").read_text().strip()
                    if limit != "max":
                        usage["limitMiB"] = int(limit) // MIB
                    return usage
            else:
                rows = _read("/bin/ps", "-axo", "ppid=,rss=")
                rss = next((r.split()[1] for r in rows.splitlines()
                            if len(r.split()) == 2 and r.split()[0] == str(process.pid)), "")
                if rss.strip().isdigit():
                    return {"memoryMiB": int(rss) // 1024}
        except (OSError, ValueError, IndexError):
            pass
        return {}

    def stats(self):
        with self._lock:
            native = self._metrics.snapshot() if self._metrics and self._process.poll() is None else {}
            failure = {"lastEngineFailure": self._last_failure} if self._last_failure else {}
            return dict(**self.memory_usage(), active=self._active, completed=self._completed, device=self.spec["device"],
                        slots=self.spec["slots"], **native, **failure)


if __name__ == "__main__":
    if sys.argv[1] in ("--relay", "--cuda-relay"):
        _relay(sys.argv[2], int(sys.argv[3]), sys.argv[4:], watch_owner=sys.argv[1] == "--cuda-relay")
    else:
        _supervise()
