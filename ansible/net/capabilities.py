"""Read-only Ubuntu worker inventory. Sent over SSH to python3 -I -."""
from importlib.util import find_spec
from itertools import islice
import json
import os
from pathlib import Path
import re
import select
import shutil
import signal
import subprocess
import sys
import time

MIB = 1 << 20
ROOT = Path.home() / ".local/share/homelab"
EDGE = ROOT / "inference-edge"
INSTALLS = (EDGE, ROOT / "inference")
PCI = Path("/sys/bus/pci/devices")
VENDORS = {"10de": "NVIDIA", "1002": "AMD", "8086": "Intel"}
DEVICE = re.compile(r"(?:Vulkan|CUDA)(?:0|[1-9][0-9]?)")
ENGINES = ("llama.cpp", "ik_llama.cpp", "onnx", "vllm", "sglang", "tensorrt-llm")
HEALTH = ("healthy", "busy", "degraded", "draining", "recovering", "unavailable")
VLLM_FIELDS = (
    "sampledAt requestsRunning requestsWaiting kvCacheUtilization preemptionsTotal "
    "promptTokensTotal generatedTokensTotal ttftSecondsSum ttftSamples ttftMeanMs "
    "prefixCacheQueriesTotal prefixCacheHitsTotal prefixCacheHitRate requestsFailedTotal requestsAbortedTotal "
    "dflashDraftsTotal dflashDraftTokensTotal dflashAcceptedTokensTotal dflashAcceptanceRate "
    "dflashMeanAcceptanceLength windowSeconds promptTokens generatedTokens promptTokensPerSecond "
    "generatedTokensPerSecond"
)


def read(path, limit=4096):
    try:
        with path.open("rb") as stream:
            data = stream.read(limit + 1)
        return data.decode("utf-8", "replace").strip() if len(data) <= limit else ""
    except OSError:
        return ""


def command(*args):
    """Bound both output and elapsed time, including engine.hardware's children.
    One that is stuck in a GPU driver outlives SIGKILL, so nothing waits for it."""
    env = {k: os.environ[k] for k in ("HOME", "PATH", "XDG_RUNTIME_DIR") if k in os.environ}
    try:
        proc = subprocess.Popen(args, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, start_new_session=True)
        end = time.monotonic() + 3
        output = bytearray()
        try:
            while len(output) <= 65536:
                if not select.select([proc.stdout], [], [], max(0, end - time.monotonic()))[0]:
                    break
                chunk = os.read(proc.stdout.fileno(), 8192)
                if not chunk:
                    if proc.wait(timeout=max(0, end - time.monotonic())) == 0:
                        return output.decode()
                    break
                output.extend(chunk)
        finally:
            if proc.returncode is None:
                os.killpg(proc.pid, signal.SIGKILL)
    except (OSError, subprocess.SubprocessError, UnicodeError):
        pass
    return ""


def obj(value):
    return value if isinstance(value, dict) else {}


def array(value):
    return value if isinstance(value, list) else []


def parse(text):
    try:
        return obj(json.loads(text))
    except (ValueError, RecursionError):
        return {}


def number(value):
    return type(value) in (int, float) and 0 <= value <= 2**53 - 1


def numbers(data, fields):
    return {key: data[key] for key in fields.split() if number(data.get(key))}


def model_stats(model):
    out = numbers(model, "active slots effectiveSlots recoveries downloadedBytes requests errors latencyMs tokensPerSecond")
    if model.get("health") in HEALTH:
        out["health"] = model["health"]
    for key in ("cached", "failed", "startFailed", "loaded", "degraded"):
        if type(model.get(key)) is bool:
            out[key] = model[key]
    if model.get("state") in ("cached", "serve", "absent"):
        out["state"] = model["state"]
    if model.get("engine") in ENGINES:
        out["engine"] = model["engine"]
    device = model.get("device")
    if isinstance(device, str) and (device == "cpu" or DEVICE.fullmatch(device)):
        out["device"] = device
    out["candidates"] = [name for name in array(model.get("candidates"))[:8] if name in ENGINES]
    out["benchmark"] = numbers(obj(model.get("benchmark")), " ".join(ENGINES))
    stats = obj(model.get("stats"))
    out["stats"] = numbers(stats, "memoryMiB peakMiB active completed slots")
    if vllm := numbers(obj(stats.get("vllm")), VLLM_FIELDS):
        out["stats"]["vllm"] = vllm
    return out


def hardware_stats(hw, vendors):
    out = numbers(hw, "cpu load1 ramMiB availableMiB admissionMiB vramMiB vramFreeMiB "
                      "gpuUtilization gpuPowerWatts gpuTemperatureC")
    out["devices"] = list(vendors)
    if hw.get("architecture") in ("aarch64", "x86_64"):
        out["architecture"] = hw["architecture"]
    if hw.get("os") == "linux":
        out["os"] = "linux"
    if not number(hw.get("gpuUtilization")) or hw["gpuUtilization"] > 100:
        out["gpuUtilization"] = None
    if out.get("gpuTemperatureC", 0) > 150:
        del out["gpuTemperatureC"]
    if type(out.get("vramMiB")) is not int:
        out.pop("vramMiB", None)
    free = obj(hw.get("deviceFreeMiB"))
    out["deviceFreeMiB"] = {d: free[d] for d in vendors if type(free.get(d)) is int and number(free[d])}
    return out


def edge_node(now):
    # An edge origin has exactly one local node. Never forward its ID or raw strings.
    path = EDGE / "metrics.json"
    if not path.is_file() or path.is_symlink():
        return None
    snapshot = parse(read(path, MIB))
    sampled = snapshot.get("sampledAt")
    nodes = obj(snapshot.get("nodes"))
    if not number(sampled) or not 0 <= now - sampled <= 45 or len(nodes) != 1:
        return None
    node = obj(next(iter(nodes.values())))
    sampled = node.get("sampledAt")
    if not number(sampled) or not 0 <= now - sampled <= 45:
        return None
    if node.get("health") not in HEALTH or not isinstance(node.get("models"), dict) or not isinstance(node.get("hardware"), dict):
        return None
    return node


def inference(node, hardware):
    models = {name: model_stats(model) for name, model in islice(node["models"].items(), 128)
              if re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}", name) and isinstance(model, dict)}
    result = dict(sampledAt=node["sampledAt"], models=models, hardware=hardware)
    for key in ("building", "draining", "rented"):
        if type(node.get(key)) is bool:
            result[key] = node[key]
    result["health"] = node["health"]
    return result


def installed_hardware():
    for root in INSTALLS:
        engine = root / "engine.py"
        if engine.is_file() and not engine.is_symlink():
            data = command(sys.executable, "-I", "-B", "-c",
                           'import json,runpy,sys; print(json.dumps(runpy.run_path(sys.argv[1])["hardware"]()))',
                           str(engine))
            if hw := parse(data):
                return hw
    return {}


def runtimes(models):
    commands = {"llama.cpp": "llama-server", "vllm": "vllm", "sglang": "sglang",
                "tensorrt-llm": "trtllm-serve"}
    found = {name for name, executable in commands.items() if shutil.which(executable)}
    found.update(m["engine"] for m in models.values() if m.get("loaded") and "engine" in m)
    if shutil.which(str(ROOT / "vllm/bin/vllm")):
        found.add("vllm")
    if find_spec("sglang") is not None:
        found.add("sglang")
    for root in INSTALLS:
        for name, relative in (("llama.cpp", "bin/llama-server"), ("ik_llama.cpp", "ik/llama-server"),
                               ("onnx", "env-onnx/bin/python")):
            if shutil.which(str(root / relative)):
                found.add(name)
    return sorted(found)


def pci_names(ids):
    # Ubuntu's optional pci.ids gives human-readable names even for unbound devices.
    names = {}
    vendor = ""
    for line in read(Path("/usr/share/misc/pci.ids"), 4 * MIB).splitlines():
        if line[:1] not in ("", "#", "\t"):
            vendor = line[:4]
        elif line.startswith("\t") and (vendor, line[1:5]) in ids:
            name = line[5:].strip()
            if name.isascii() and name.isprintable() and len(name) <= 120:
                names[vendor, line[1:5]] = name
    return names


def accelerator(name, driver, total=None):
    return dict(name=name, driver=driver, backend=None, device=None, vramMiB=total, nvfp4=False)


def pci_devices():
    slots = {}
    for path in islice(PCI.glob("*"), 4096):
        if not read(path / "class").startswith(("0x03", "0x1200")):
            continue
        ids = (read(path / "vendor")[2:], read(path / "device")[2:])
        if all(re.fullmatch("[0-9a-f]{4}", part) for part in ids):
            slots[path] = ids
        if len(slots) == 100:
            break
    names = pci_names(set(slots.values())) if slots else {}
    cards = {}
    for path, ids in sorted(slots.items()):
        try:
            driver = (path / "driver").readlink().name
        except OSError:
            driver = "unbound"
        if not re.fullmatch(r"[A-Za-z0-9_.-]{1,64}", driver):
            driver = "unknown"
        name = VENDORS.get(ids[0], "PCI") + " " + names.get(ids, ":".join(ids))
        total = integer(read(path / "mem_info_vram_total"))
        cards[path.name] = accelerator(name, driver, total // MIB if total else None)
    return cards


def integer(value, maximum=2**53 - 1):
    return int(value) if re.fullmatch("[0-9]{1,16}", value) and int(value) <= maximum else None


def nvidia(cards, devices):
    raw = command("nvidia-smi", "--query-gpu=index,pci.bus_id,name,compute_cap,memory.total,"
                  "memory.free,temperature.gpu,utilization.gpu", "--format=csv,noheader,nounits")
    for line in raw.splitlines()[:100]:
        fields = [f.strip() for f in line.split(",")]
        if len(fields) != 8:
            continue
        index, bus, name, capability, total, free, temp, busy = fields
        bus = bus.lower().removeprefix("0000") if len(bus) == 16 else bus.lower()
        device = "CUDA" + index
        if (not DEVICE.fullmatch(device) or not re.fullmatch(r"[a-f0-9]{4}:[a-f0-9]{2}:[a-f0-9]{2}\.[0-7]", bus)
                or not re.fullmatch(r"(?:NVIDIA|Tesla|Quadro|GeForce) [A-Za-z0-9 ()_.+-]{1,100}", name)
                or not re.fullmatch(r"\d{1,2}\.\d", capability)):
            continue
        if device in devices or (bus not in cards and len(cards) >= 100):
            continue
        if bus in cards and (cards[bus]["driver"] != "nvidia" or cards[bus]["device"]):
            continue
        card = cards[bus] = accelerator(name, "nvidia", integer(total))
        card.update(backend="cuda", device=device, computeCapability=capability, nvfp4=int(capability.split(".")[0]) >= 10)
        devices[device] = dict(device=device, freeMiB=integer(free), temperatureC=integer(temp, 150),
                               utilization=integer(busy, 100))


def device_vendors(hw):
    # Use engine labels to match mixed-vendor systems, but do not export them.
    vendors = {}
    labels = array(hw.get("gpu"))
    for i, device in enumerate(array(hw.get("devices"))[:100]):
        if not isinstance(device, str) or not DEVICE.fullmatch(device):
            continue
        label = labels[i] if i < len(labels) and isinstance(labels[i], str) else ""
        if re.search("llvmpipe|lavapipe|swiftshader|software rasterizer", label, re.I):
            continue
        if device.startswith("CUDA") or re.search("NVIDIA|GeForce|NVK", label, re.I):
            vendors[device] = "NVIDIA"
        elif re.search("AMD|Radeon|RADV", label, re.I):
            vendors[device] = "AMD"
        elif re.search("Intel", label, re.I):
            vendors[device] = "Intel"
        else:
            vendors[device] = ""
    return vendors


def accelerators(hw, vendors):
    cards, devices = pci_devices(), {}
    nvidia(cards, devices)
    # The engine enumerates actual backends and filters software renderers. A PCI
    # function alone cannot establish CUDA or Vulkan support.
    for device, vendor in vendors.items():
        if device in devices:
            continue
        cuda = device.startswith("CUDA")
        matches = [c for c in cards.values() if c["name"].startswith(vendor)]
        candidates = [c for c in matches if not c["device"] and c["driver"] != "unbound"
                      and (not cuda or c["driver"] == "nvidia")]
        if candidates:
            card = candidates[0]
        elif (vendor and matches) or len(cards) >= 100:
            continue
        else:
            card = cards[device] = accelerator(device, "nvidia" if cuda else "unknown")
        card.update(backend="cuda" if cuda else "vulkan", device=device)
        sample = dict(device=device, freeMiB=hw["deviceFreeMiB"].get(device),
                      temperatureC=None, utilization=None)
        # The engine reports aggregate VRAM and the busiest GPU.
        if len(hw["devices"]) == 1:
            card["vramMiB"] = card["vramMiB"] or hw.get("vramMiB") or None
            sample.update(temperatureC=hw.get("gpuTemperatureC"), utilization=hw.get("gpuUtilization"))
        devices[device] = sample
    return list(cards.values()), list(devices.values())


def probe():
    now = time.time()
    node = edge_node(now)
    raw = node["hardware"] if node else installed_hardware()
    vendors = device_vendors(raw)
    hardware = hardware_stats(raw, vendors)
    metrics = inference(node, hardware) if node else {}
    cards, devices = accelerators(hardware, vendors)
    memory = dict(re.findall(r"^(MemTotal|MemAvailable):\s+(\d+)", read(Path("/proc/meminfo"), 65536), re.M))
    capabilities = dict(architecture=os.uname().machine, cores=os.cpu_count() or 1, ramMiB=int(memory["MemTotal"]) // 1024,
                        accelerators=cards, runtimes=runtimes(metrics.get("models", {})))
    availability = dict(availableMiB=int(memory["MemAvailable"]) // 1024, load1=os.getloadavg()[0],
                        freeDiskMiB=shutil.disk_usage(Path.home()).free // MIB, devices=devices)
    if metrics:
        availability["inference"] = metrics
    return dict(sampledAt=int(now), capabilities=capabilities, availability=availability)


if __name__ == "__main__":
    try:
        print(json.dumps(probe(), allow_nan=False, separators=(",", ":")))
    except (OSError, KeyError, ValueError):
        # A missing required host measurement invalidates the sample.
        sys.exit(1)
