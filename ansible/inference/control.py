"""Load, unload, add and remove models on a running origin, without a deployment.

The origin listens on a Unix socket in its private directory. Only the worker's
own account can open it, and the tunnel never reaches it. Run as a program this
file sends one JSON request from stdin and prints the reply.
"""
from contextlib import contextmanager
import io
import json
import os
from pathlib import Path
import re
import shutil
import socket
import socketserver
import struct
import sys
import tempfile
import threading
import urllib.error
import urllib.request

import artifacts
import handoff
import ikllama
from session import Failure, VLLM_START_SECONDS

ROOT = Path(__file__).resolve().parent
SOCKET = ROOT / "control.sock"
RUNTIME = ROOT / "runtime.json"
LIMIT = 1 << 16
ALIAS = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}")
DEVICE = re.compile(r"cpu|(?:Vulkan|CUDA|MTL)(?:0|[1-9][0-9]?)")
# Leave the machine room to work: a download is refused rather than fill it.
SPARE = 20 << 30
# Compute buffers, prompt snapshots and the server itself, beside weights and KV cache.
OVERHEAD = 1536
# They grow during the first chats, and an engine at its limit is killed.
MARGIN = 1024
# The ranges fleet.json accepts for the same fields (src/inference.ts).
RANGES = dict(slots=(1, 128), context=(1, 1048576), threads=(1, 1024), memoryMiB=(1, 16777216),
              idleSeconds=(0, 86400), batch=(32, 4096))


ENGINES = ("llama.cpp", ikllama.NAME)
FIELDS = {"model", "engine", "device", "tools", "state", "draft", *RANGES}
OPTIONAL = {"batch", "draft"}


class Refused(Exception):
    def __init__(self, code):
        self.code = code


def place(spec, node):
    """Judge one placement by the rules fleet.json is held to."""
    if (not isinstance(spec, dict) or spec.keys() - OPTIONAL != FIELDS - OPTIONAL
            or not isinstance(spec["model"], str) or not ALIAS.fullmatch(spec["model"])
            or not isinstance(spec["device"], str) or not DEVICE.fullmatch(spec["device"])
            or spec["engine"] not in ENGINES or spec["state"] != "serve"
            or type(spec["tools"]) is not bool or spec.get("draft", "mtp") != "mtp"
            or any(type(spec[k]) is not int or not low <= spec[k] <= high
                   for k, (low, high) in RANGES.items() if k in spec)):
        raise Refused("INVALID_PLACEMENT")
    prefix = {"metal": "mtl"}.get(node["backend"], node["backend"])
    if spec["device"] != "cpu" and not spec["device"].lower().startswith(prefix):
        raise Refused("INVALID_PLACEMENT")
    if spec["engine"] == ikllama.NAME and (spec["device"] != "cpu" or not ikllama.supported()):
        raise Refused("INVALID_PLACEMENT")
    if spec["memoryMiB"] > node["budgetMiB"]:
        raise Refused("MODEL_TOO_LARGE")
    return spec


def header(data):
    """The metadata of a GGUF file up to its tokenizer, and the only tensor of
    a file that has one."""
    stream = io.BytesIO(data)

    def read(form):
        return struct.unpack("<" + form, stream.read(struct.calcsize("<" + form)))[0]

    def text():
        return stream.read(read("Q")).decode()

    def value(kind):
        if kind == 8:
            return text()
        if kind == 9:
            kind, count = read("I"), read("Q")
            if count > 4096 or kind == 9:
                raise ValueError("unexpected array")
            return [value(kind) for _ in range(count)]
        return read("BbHhIif?__Qqd"[kind])

    if stream.read(4) != b"GGUF" or read("I") not in (2, 3):
        raise ValueError("not a GGUF file")
    tensors = read("Q")
    fields = {}
    for _ in range(min(read("Q"), 4096)):
        key = text()
        if key.startswith("tokenizer."):
            return fields, None
        fields[key] = value(read("I"))
    return fields, text() if tensors == 1 else None


def cache_bytes(fields):
    """The most KV cache one token takes. Some layers of some models keep less."""
    fields = {k.removeprefix(fields["general.architecture"] + "."): v for k, v in fields.items()}
    heads = fields["attention.head_count"]
    layers = fields["block_count"]
    if "attention.recurrent_layers" in fields:
        layers = fields["attention.recurrent_layers"].count(False)
    kv = fields.get("attention.head_count_kv", heads)
    size = [fields.get(f"attention.{part}_length") or fields["embedding_length"] // max(
        heads if isinstance(heads, list) else [heads]) for part in ("key", "value")]
    total = 2 * sum(size) * (sum(kv) if isinstance(kv, list) else kv * layers)
    if type(total) is not int or total < 0:
        raise ValueError("implausible header")  # Anybody can publish one.
    return total


def measure(pin, opener=None):
    """The bytes of a remote model that stay in memory, those one token of
    context adds, and whether it has layers to draft with. The last two are
    None and False when the header of the file does not say."""
    opener = opener or urllib.request.build_opener(artifacts._Redirects())
    resident, cache, drafts = 0, None, False
    for index, file in enumerate(artifacts.pieces(pin)):
        try:
            request = urllib.request.Request(file["url"], headers={"Range": "bytes=0-1048575"})
            with opener.open(request, timeout=30) as response:
                fields, only = header(response.read(1 << 20))
        except (OSError, ValueError, IndexError, struct.error):
            fields, only = {}, None
        # The engine reads the rows of this table from disk as it needs them.
        if only != artifacts.LAZY:
            resident += file["bytes"]
        if not index:
            drafts = any(k.endswith(".nextn_predict_layers") and v for k, v in fields.items())
            try:
                cache = cache_bytes(fields)
            except (KeyError, TypeError, ValueError, AttributeError, ZeroDivisionError):
                pass
    return resident, cache, drafts


def resolve(source, opener=None):
    """Pin OWNER/REPOSITORY/FILE.gguf to the commit and digest it has now.

    One shard of a split model stands for all of them.
    """
    if not isinstance(source, str) or len(source) > 1024:
        raise Refused("INVALID_SOURCE")
    match = re.fullmatch(rf"({artifacts.SEGMENT}/{artifacts.SEGMENT})/((?:{artifacts.SEGMENT}/)*"
                         rf"{artifacts.SEGMENT}\.gguf)", source.removeprefix("https://huggingface.co/"))
    if not match:
        raise Refused("INVALID_SOURCE")
    repository, name = match.groups()
    opener = opener or urllib.request.build_opener(artifacts._Redirects())
    try:
        with opener.open(f"https://huggingface.co/api/models/{repository}?blobs=true", timeout=30) as response:
            data = json.loads(response.read(16 << 20))
    except urllib.error.HTTPError as error:
        # A repository that does not exist is answered like a private one.
        raise Refused("SOURCE_NOT_FOUND" if error.code in (401, 403, 404) else "SOURCE_UNREACHABLE") from None
    except (OSError, ValueError):
        raise Refused("SOURCE_UNREACHABLE") from None
    try:
        files = {f["rfilename"]: f for f in data["siblings"]}
        split = re.fullmatch(r"(.+)-[0-9]{5}-of-([0-9]{5})\.gguf", name)
        names = [f"{split[1]}-{n:05}-of-{split[2]}.gguf" for n in range(1, min(int(split[2]), 32) + 1)
                 ] if split else [name]
        first, *shards = [dict(url=f"https://huggingface.co/{repository}/resolve/{data['sha']}/{name}",
                               sha256=files[name]["lfs"]["sha256"], bytes=files[name]["size"])
                          for name in names]
        pin = dict(first, shards=shards) if shards else first
        artifacts.pieces(pin)
    except (KeyError, TypeError, ValueError):
        raise Refused("SOURCE_NOT_FOUND") from None
    return pin


def placement(request, pin, node, hardware, resident, kv=None, drafts=False):
    """Fill in what the request leaves open from the file and the machine."""
    chosen = {k: request[k] for k in ("device", "engine", *RANGES) if request.get(k) is not None}
    devices = hardware.get("devices") or []
    if "device" not in chosen and node["backend"] != "cpu" and not devices:
        raise Refused("NO_DEVICE")
    device = chosen.get("device", "cpu" if node["backend"] == "cpu" else devices[0])
    stem = re.sub(r"(-[0-9]{5}-of-[0-9]{5})?\.gguf$", "", pin["url"].rsplit("/", 1)[1])
    # A small file gains little from a ten-minute CPU build.
    small = pin.get("bytes", 0) < (4 << 30)
    spec = dict(model=request.get("name") or stem[:64].lower(), device=device,
                engine=(ikllama.NAME if device == "cpu" and ikllama.supported() and not small
                        else "llama.cpp"),
                slots=1, context=32768, idleSeconds=900, tools=True, state="serve",
                threads=min(8, max(1, (hardware.get("cpu") or 2) // 2)) if device == "cpu" else 4,
                memoryMiB=1)
    if device != "cpu":
        spec["batch"] = 1024
    if drafts and request.get("draft") is not False:
        spec["draft"] = "mtp"
    spec = place({**spec, **chosen}, node)
    if "memoryMiB" not in chosen:
        least = (resident >> 20) + OVERHEAD
        if least > node["budgetMiB"]:
            raise Refused("MODEL_TOO_LARGE")
        # Without room for all of it the whole budget may still be enough.
        cache = (kv or 1 << 16) * spec["context"] * spec["slots"] >> 20
        spec["memoryMiB"] = min(least + cache + MARGIN, node["budgetMiB"])
    return spec


def restore(node, catalog, path=RUNTIME):
    """Add the models kept from earlier requests to the declared ones.

    A declaration takes the name over. Whatever this version cannot read is
    dropped: the file is a convenience, and fleet.json the record.
    """
    try:
        entries = json.loads(path.read_text())["models"]
        pairs = [(entry["placement"], entry["artifact"]) for entry in entries]
    except (OSError, ValueError, KeyError, TypeError):
        return set()
    names = set()
    for spec, pin in pairs:
        try:
            artifacts.pieces(pin)
            if place(spec, node)["model"] in catalog:
                artifacts.remove(pin, {d for other in catalog.values() for d in artifacts.digests(other)})
                continue
        except (Refused, OSError, ValueError, KeyError, TypeError):
            continue
        names.add(spec["model"])
        catalog[spec["model"]] = pin
        node["models"].append(spec)
    return names


class Control:
    def __init__(self, router, name, runtime, path=RUNTIME):
        self.router = router
        self.name = name
        self.session = router.sessions[name]
        self.runtime = runtime
        self.path = path
        self.lock = threading.Lock()  # One change at a time.

    def answer(self, request):
        try:
            action = request.get("action") if isinstance(request, dict) else None
            if action == "list":
                return dict(ok=True, **self.list())
            if action == "reload":
                with self.lock:
                    if not handoff.replace(self.router):
                        raise Refused("ORIGIN_NOT_REPLACED")
                return dict(ok=True)
            if action not in ("load", "unload", "add", "remove"):
                raise Refused("INVALID_REQUEST")
            with self.lock:
                getattr(self, action)(request)
            listed = dict(ok=True, **self.list())
            if action == "add":
                added = next((entry for entry in listed["models"]
                              if not entry["declared"] and entry.get("placement", {}).get("engine") == ikllama.NAME),
                             None)
                if added and not ikllama.server().is_file():
                    listed["note"] = (
                        "This worker builds ik_llama.cpp once before it can serve this model, "
                        "which takes about ten minutes. Add with --engine llama.cpp to skip that build."
                    )
            return listed
        except Refused as error:
            return dict(ok=False, code=error.code)
        except Exception:  # Always answer: the client waits for minutes.
            return dict(ok=False, code="ORIGIN_UNAVAILABLE")

    def list(self):
        with self.router.lock:
            specs = list(self.session.node["models"])
            status = self.session.status
            hardware = status.get("hardware", {})
            models = []
            for spec in specs:
                name = spec["model"]
                state = status.get("models", {}).get(name, {})
                pin = self.router.catalog[name]
                entry = dict(
                    model=name, declared=name not in self.runtime, state=spec["state"], device=spec["device"],
                    context=spec["context"], slots=spec["slots"], memoryMiB=spec["memoryMiB"],
                    idleSeconds=spec["idleSeconds"], cached=bool(state.get("cached")),
                    loaded=bool(state.get("loaded")), active=state.get("active", 0),
                    building=bool(status.get("building") and spec.get("engine") == ikllama.NAME),
                    failed=bool(state.get("failed") or state.get("startFailed")),
                    bytes=sum(file.get("bytes", 0) for file in [pin, *pin.get("shards", []), pin.get("dflash2", {}), pin.get("mmproj", {})]),
                    downloadedBytes=state.get("downloadedBytes", 0),
                    tokensPerSecond=self.router.speed((self.name, name)))
                if name in self.runtime:
                    # What fleet.json needs to keep this model for good.
                    entry.update(placement=spec, artifact=pin)
                models.append(entry)
        return dict(node=self.name, budgetMiB=self.session.node["budgetMiB"],
                    availableMiB=hardware.get("availableMiB", 0), devices=hardware.get("devices", []),
                    models=models)

    def known(self, request):
        name = request.get("model")
        if not isinstance(name, str) or (self.name, name) not in self.router.routes:
            raise Refused("MODEL_UNKNOWN")
        return name

    def call(self, action, name, refusal, body=None):
        try:
            list(self.session.rpc(action, name, body))
        except Failure as error:
            if error.status != 503:
                refusal = "MODEL_START_FAILED" if action == "load" else "ORIGIN_UNAVAILABLE"
            raise Refused(refusal) from None
        finally:
            try:
                self.session.refresh()
            except Failure:
                pass  # The monitor samples again.
            with self.router.lock:
                self.router.lock.notify_all()

    def load(self, request):
        name = self.known(request)
        self.session.refresh()
        status = self.session.status
        state = status.get("models", {}).get(name, {})
        if status.get("building") and not state.get("cached"):
            raise Refused("ENGINE_BUILDING")
        if not state.get("cached"):
            raise Refused("MODEL_DOWNLOAD_FAILED" if state.get("failed") else "MODEL_DOWNLOADING")
        if state.get("loaded"):
            return
        self.call("load", name, "NO_ROOM")
        with self.router.lock:
            self.router.metrics[self.name, name]["retry"] = 0

    def unload(self, request):
        self.call("unload", self.known(request), "MODEL_BUSY")

    def add(self, request):
        name = request.get("name")
        if name is not None and (not isinstance(name, str) or not ALIAS.fullmatch(name)):
            raise Refused("INVALID_PLACEMENT")
        self.session.refresh()  # The devices are unknown just after a start.
        pin = resolve(request.get("source"))
        spec = placement(request, pin, self.session.node, self.session.status.get("hardware", {}),
                         *measure(pin))
        name = spec["model"]
        if name in self.router.catalog:
            raise Refused("MODEL_EXISTS")
        known = {digest for other in self.router.catalog.values() for digest in artifacts.digests(other)}
        size = sum(file["bytes"] for file in artifacts.pieces(pin) if file["sha256"] not in known)
        if size and shutil.disk_usage(artifacts.ROOT).free < size + SPARE:
            raise Refused("DISK_FULL")
        with self.changing():
            self.router.catalog[name] = pin
            self.session.node["models"].append(spec)
            self.router.routes[self.name, name] = spec
            self.runtime.add(name)
        try:
            self.save()
            self.call("add", name, "ORIGIN_UNAVAILABLE", dict(placement=spec, artifact=pin))
        except OSError:
            self.forget(name)
            raise Refused("DISK_FULL") from None
        except Refused:
            # Leave nothing behind, so that the same request can be made again.
            self.forget(name)
            self.save()
            raise

    @contextmanager
    def changing(self):
        # A session sends its models to a node it starts, and requests look
        # for a route, while this changes both.
        with self.session.writer, self.router.lock:
            yield

    def forget(self, name):
        with self.changing():
            self.router.routes.pop((self.name, name), None)
            self.router.metrics.pop((self.name, name), None)
            self.router.catalog.pop(name)
            self.session.node["models"][:] = [s for s in self.session.node["models"] if s["model"] != name]
            self.runtime.discard(name)

    def remove(self, request):
        name = self.known(request)
        if name not in self.runtime:
            raise Refused("MODEL_DECLARED")
        key = self.name, name
        with self.router.lock:
            if self.router.metrics[key]["active"]:
                raise Refused("MODEL_BUSY")
            route = self.router.routes.pop(key)  # No new request may choose it.
        try:
            self.call("remove", name, "MODEL_BUSY")
        except Refused:
            with self.router.lock:
                self.router.routes[key] = route
            raise
        self.forget(name)
        self.save()

    def save(self):
        kept = [dict(placement=s, artifact=self.router.catalog[s["model"]])
                for s in self.session.node["models"] if s["model"] in self.runtime]
        with tempfile.TemporaryDirectory(dir=self.path.parent) as stage:
            candidate = Path(stage) / self.path.name
            with candidate.open("w") as out:
                json.dump(dict(version=1, models=kept), out)
                out.flush()
                os.fsync(out.fileno())  # Losing it would strand the files it names.
            candidate.replace(self.path)


class Handler(socketserver.StreamRequestHandler):
    timeout = 15

    def handle(self):
        try:
            request = json.loads(self.rfile.readline(LIMIT))
        except (OSError, ValueError):
            request = None
        try:
            self.wfile.write(json.dumps(self.server.control.answer(request)).encode() + b"\n")
        except OSError:
            pass  # The client left; the change stands.
        finally:
            if handoff.retired.is_set():
                handoff.retire()  # After the answer, which an idle origin would not live to give.


class Server(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True

    def handle_error(self, *args):
        pass  # Never log requests or engine diagnostics.


def serve(control, path=SOCKET):
    path.unlink(missing_ok=True)
    server = Server(str(path), Handler)
    path.chmod(0o600)
    server.control = control
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def main():
    request = sys.stdin.buffer.read(LIMIT)
    try:
        with socket.socket(socket.AF_UNIX) as client:
            try:
                loading = json.loads(request).get("action") == "load"
            except (ValueError, AttributeError):
                loading = False
            client.settimeout(660 + (VLLM_START_SECONDS if loading else 0))
            client.connect(str(SOCKET))
            client.sendall(request.replace(b"\n", b" ") + b"\n")
            with client.makefile("rb") as stream:
                reply = json.loads(stream.readline())
    except (OSError, ValueError):
        reply = dict(ok=False, code="ORIGIN_UNAVAILABLE")
    print(json.dumps(reply))


if __name__ == "__main__":
    main()
