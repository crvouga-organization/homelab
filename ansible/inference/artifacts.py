"""Ansible installs the runtime. The service owns the content-addressed GGUF cache."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import shutil
import sys
import tarfile
import tempfile
import time
import urllib.parse
import urllib.request
from contextlib import contextmanager

ROOT = Path(__file__).parent
POLICY = json.loads((ROOT / "policy.json").read_text())
GIB = 1 << 30
BLOCK = 1 << 20
RESERVE = 2 * GIB
# A table of n-gram embeddings, looked up one row at a time.
LAZY = "per_layer_token_embd.weight"
SEGMENT = r"[A-Za-z0-9_][A-Za-z0-9_.-]*"
MODEL_URL = re.compile(
    rf"https://huggingface\.co/{SEGMENT}/{SEGMENT}/resolve/[0-9a-f]{{40}}/"
    rf"(?:{SEGMENT}/)*{SEGMENT}\.gguf"
)


@contextmanager
def _locked(directory):
    directory.mkdir(exist_ok=True)
    fd = os.open(directory, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)


def _reserve(directory, size):
    if shutil.disk_usage(directory).free < size + RESERVE:
        raise OSError("insufficient disk space for inference artifact")


class _Redirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        host = urllib.parse.urlsplit(newurl).netloc
        if not newurl.startswith("https://") or not (
                host in {"huggingface.co", "release-assets.githubusercontent.com"}
                or re.fullmatch(r"[a-z0-9.-]+\.hf\.co", host)):
            raise ValueError("unexpected artifact redirect")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _download(url, spec, path, progress=lambda done: None):
    remaining = spec["bytes"]
    _reserve(path.parent, remaining)
    digest = hashlib.sha256()
    deadline = time.monotonic() + 3600
    opener = urllib.request.build_opener(_Redirects())
    with opener.open(url, timeout=60) as response, path.open("xb") as output:
        if response.status != 200 or not response.url.startswith("https://"):
            raise ValueError("unexpected artifact response")
        while data := response.read1(min(BLOCK, remaining + 1)):
            remaining -= len(data)
            if remaining < 0 or time.monotonic() > deadline:
                raise ValueError("artifact download exceeded limit")
            digest.update(data)
            output.write(data)
            progress(spec["bytes"] - remaining)
    if remaining or digest.hexdigest() != spec["sha256"]:
        raise ValueError("artifact size or checksum mismatch")


def _model(spec):
    if not (isinstance(spec, dict) and spec.keys() == {"url", "sha256", "bytes"}
            and isinstance(spec["url"], str) and len(spec["url"]) <= 2048
            and MODEL_URL.fullmatch(spec["url"])
            and isinstance(spec["sha256"], str)
            and re.fullmatch("[0-9a-f]{64}", spec["sha256"])
            and type(spec["bytes"]) is int and 4 <= spec["bytes"] <= 128 * GIB):
        raise ValueError("invalid GGUF specification")
    return ROOT / "models" / spec["sha256"]


def _digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def _gguf(path):
    with path.open("rb") as stream:
        return stream.read(4) == b"GGUF"


def pieces(spec):
    """The files of a GGUF pin: one, or the shards of a split model in order."""
    shards = spec.get("shards", []) if isinstance(spec, dict) else None
    if not isinstance(shards, list) or ("shards" in spec and not 1 <= len(shards) <= 31):
        raise ValueError("invalid GGUF shards")
    files = [{k: v for k, v in spec.items() if k not in ("shards", "dflash2", "mmproj")}, *shards]
    for extra in ("dflash2", "mmproj"):
        if extra in spec:
            files.append(spec[extra])
    for file in files:
        _model(file)
    if len({f["sha256"] for f in files}) != len(files) or len({f["url"].split("/")[6] for f in files}) != 1:
        raise ValueError("expected distinct shards of one revision")
    return files


def digests(spec):
    return {f["sha256"] for f in [spec, *spec.get("shards", []), spec.get("dflash2", {}), spec.get("mmproj", {})]
            if "sha256" in f}


def locations(spec):
    return [_model(file) for file in pieces(spec)]


def fetch(spec: dict, progress=lambda done: None) -> Path:
    """The first file of a pin, once all are here. `progress` is told the bytes
    so far, and ends the download by raising."""
    files = pieces(spec)
    done = 0
    for file in files:
        _fetch(file, lambda size, before=done: progress(before + size))
        done += file["bytes"]
    return _model(files[0])


def _fetch(spec, progress):
    path = _model(spec)
    with _locked(path.parent):
        # Only the holder of the lock stages files here, so what is left is of
        # a download that was killed. It can be many GiB.
        for stage in path.parent.glob("tmp*"):
            if stage.is_dir() and not stage.is_symlink():
                shutil.rmtree(stage, ignore_errors=True)
        if (not path.is_symlink() and path.is_file() and path.stat().st_size == spec["bytes"]
                and _gguf(path) and _digest(path) == spec["sha256"]):
            return
        with tempfile.TemporaryDirectory(dir=path.parent) as stage:
            candidate = Path(stage) / "download"
            _download(spec["url"], spec, candidate, progress)
            if not _gguf(candidate):
                raise ValueError("missing GGUF header")
            candidate.replace(path)


def remove(spec: dict, keep=frozenset()):
    """Delete the files of a pin, but for those whose digest another one uses.

    It takes no lock: a download holds that until it ends, up to an hour. Who
    removes a pin while it is fetched removes it again when the fetch is over.
    """
    for file in pieces(spec):
        if file["sha256"] not in keep:
            _model(file).unlink(missing_ok=True)


def _archives(backend):
    arch = {"x86_64": "x64", "aarch64": "arm64"}.get(platform.machine(), platform.machine())
    system = {"Darwin": "macos", "Linux": "ubuntu"}.get(platform.system())
    # The Apple Silicon build includes both CPU and Metal.
    if system == "macos" and backend == "cpu":
        backend = "metal"
    key = f"{system}-{arch}-{backend}"
    if key not in POLICY["archives"]:
        raise ValueError("unsupported inference platform or backend")
    return POLICY["archives"][key]


LIBRARY = re.compile(r"lib[\w.+-]+(?:\.so(?:\.\d+)*|\.dylib)")


def _unpack(archive, directory):
    # Never extract archive paths. Copy only flat runtime files and preserve
    # versioned library aliases whose targets are also flat library names.
    remaining = 3 * GIB
    with tarfile.open(archive, "r|gz") as tar:
        for index, member in enumerate(tar):
            remaining -= member.size
            if index >= 1024 or member.size < 0 or remaining < 0:
                raise ValueError("runtime archive exceeds limits")
            if not re.fullmatch(r"[\w.+-]+(?:/[\w.+-]+)?", member.name) or any(
                    part in (".", "..") for part in member.name.split("/")):
                raise ValueError("unsafe runtime archive path")
            if member.isdir():
                continue
            name = Path(member.name).name
            path = directory / name
            if member.issym() and LIBRARY.fullmatch(name) and LIBRARY.fullmatch(member.linkname):
                path.symlink_to(member.linkname)
            elif not member.isfile():
                raise ValueError("unexpected runtime archive entry")
            elif name == "llama-server" or LIBRARY.fullmatch(name):
                _reserve(directory, member.size)
                with tar.extractfile(member) as source, path.open("xb") as target:
                    shutil.copyfileobj(source, target, BLOCK)
                path.chmod(0o755)


def _manifest(directory, archives):
    files = {}
    for path in directory.iterdir():
        if path.name == "manifest.json":
            continue
        if path.is_symlink():
            target = str(path.readlink())
            if not LIBRARY.fullmatch(target) or not path.is_file():
                raise ValueError("invalid runtime library link")
            files[path.name] = target
        elif path.is_file() and os.access(path, os.X_OK):
            files[path.name] = _digest(path)
        else:
            raise ValueError("invalid runtime file")
    if "llama-server" not in files or len(files) < 2:
        raise ValueError("incomplete runtime")
    return {"archives": archives, "files": files}


def install(backend: str) -> bool:
    archives = _archives(backend)
    link = ROOT / "bin"
    with _locked(ROOT), tempfile.TemporaryDirectory(dir=ROOT) as stage:
        previous = None
        if link.is_symlink():
            target = str(link.readlink())
            if not re.fullmatch(r"\.runtime-[a-z0-9_]+", target):
                raise ValueError("unexpected runtime location")
            previous = ROOT / target
            if previous.is_symlink():
                raise ValueError("unexpected runtime link")
            try:
                saved = json.loads((previous / "manifest.json").read_text())
                if saved == _manifest(previous, archives):
                    return False
            except (OSError, ValueError):
                pass  # Repair a partial or corrupt installation.
        elif link.exists():
            raise ValueError("unmanaged runtime directory")

        stage = Path(stage)
        directory = stage / "runtime"
        directory.mkdir()
        for spec in archives:
            archive = stage / "archive"
            url = ("https://github.com/ggml-org/llama.cpp/releases/download/"
                   + POLICY["release"] + "/" + spec["file"])
            _download(url, spec, archive)
            _unpack(archive, directory)
            archive.unlink()
        manifest = _manifest(directory, archives)
        (directory / "manifest.json").write_text(json.dumps(manifest))
        # Switch the server and its libraries in one rename.
        destination = Path(tempfile.mkdtemp(prefix=".runtime-", dir=ROOT))
        try:
            directory.replace(destination)
            candidate = stage / "bin"
            candidate.symlink_to(destination.name)
            candidate.replace(link)
        except OSError:
            shutil.rmtree(destination, ignore_errors=True)
            raise
        if previous:
            shutil.rmtree(previous, ignore_errors=True)
        return True


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit("usage: artifacts.py cpu|metal|vulkan|cuda")
    try:
        print("changed" if install(sys.argv[1]) else "ok")
    except (OSError, ValueError, tarfile.TarError) as error:
        sys.exit(f"runtime installation failed ({type(error).__name__})")
