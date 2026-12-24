"""Resolve explicitly approved artifacts and install isolated native runtimes."""
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import tempfile

import artifacts
import cuda_engine
import ikllama

ROOT = artifacts.ROOT
NATIVE = {"mlx": ("Darwin", "arm64"), "onnx": ("Linux", "x86_64")}
FILE = artifacts.SEGMENT + r"\.(?:json|safetensors|model|txt|onnx|onnx\.data|data|bin|onnx_data)"
URL = (rf"https://huggingface\.co/{artifacts.SEGMENT}/{artifacts.SEGMENT}/resolve/"
       rf"[0-9a-f]{{40}}/(?:{artifacts.SEGMENT}/)*{FILE}")


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()


def candidates(spec, pin, backend):
    """Hardware compatibility narrows the policy. Never change the device."""
    choice = spec.get("engine", "auto")
    if "sha256" in pin and choice in ("auto", "llama.cpp"):
        yield "llama.cpp"
    # Only by name: it has to be built first.
    if "sha256" in pin and choice == ikllama.NAME and spec["device"] == "cpu" and ikllama.supported():
        yield ikllama.NAME
    if "huggingface" in pin and backend == "cuda" and spec["device"].startswith("CUDA"):
        for name in cuda_engine.ENGINES:
            if choice in ("auto", name) and cuda_engine.available(name):
                yield name
    if spec["slots"] != 1 or spec["tools"]:
        return
    for name, target in NATIVE.items():
        if (name in pin.get("variants", {}) and choice in ("auto", name)
                and (platform.system(), platform.machine()) == target
                and (backend, spec["device"]) == (("metal", "MTL0") if name == "mlx" else ("cpu", "cpu"))):
            yield name


def bundle(files):
    if not 1 <= len(files) <= 32:
        raise ValueError("invalid bundle size")
    names = set()
    sources = set()
    for f in files:
        name = f["name"]
        if (not re.fullmatch(FILE, name) or len(name) > 255 or name.lower() in names
                or not re.fullmatch(URL, f["url"]) or len(f["url"]) > 2048
                or not re.fullmatch("[0-9a-f]{64}", f["sha256"])
                or type(f["bytes"]) is not int or not 1 <= f["bytes"] <= 128 * artifacts.GIB):
            raise ValueError("invalid bundle file")
        names.add(name.lower())
        sources.add(tuple(f["url"].split("/")[:7]))
    if len(sources) != 1:
        raise ValueError("mixed model revisions")
    return ROOT / "models" / ("bundle-" + digest(files))


def fetch(files):
    dest = bundle(files)
    with artifacts._locked(dest.parent):
        if dest.is_symlink():
            raise ValueError("invalid bundle location")
        if dest.is_dir():
            if ({p.name for p in dest.iterdir()} == {f["name"] for f in files}
                    and all(not p.is_symlink() and p.is_file()
                            and p.stat().st_size == f["bytes"] and artifacts._digest(p) == f["sha256"]
                            for f in files for p in [dest / f["name"]])):
                return dest
        artifacts._reserve(dest.parent, sum(f["bytes"] for f in files))
        with tempfile.TemporaryDirectory(dir=dest.parent) as stage:
            for f in files:
                artifacts._download(f["url"], f, Path(stage) / f["name"])
            if dest.exists():
                shutil.rmtree(dest)
            Path(stage).rename(dest)
    return dest


def remove(files):
    dest = bundle(files)
    with artifacts._locked(dest.parent):
        if dest.is_dir():
            shutil.rmtree(dest)


def interpreter(name):
    return ROOT / ("env-" + name) / "bin/python"


def install(name):
    """Only a verified wheel set may be activated. Keep the last good env on failure."""
    if name not in NATIVE:
        raise ValueError("invalid engine")
    lock = ROOT / (name + ".lock")
    version = artifacts.POLICY["python"]
    key = digest([version, artifacts._digest(lock), platform.machine()])
    link = ROOT / ("env-" + name)
    uv = str(Path.home() / ".local/share/mise/shims/uv")
    env = {k: os.environ[k] for k in ("PATH", "HOME") if k in os.environ}
    env["UV_NO_PROGRESS"] = "1"

    def run(*args):
        subprocess.run(args, env=env, cwd=Path.home(), stdin=subprocess.DEVNULL,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True, timeout=100)

    def check(python):
        module = "mlx_lm" if name == "mlx" else "onnxruntime_genai"
        run(str(python), "-I", "-c", f"import {module}")

    with artifacts._locked(ROOT):
        previous = None
        if link.is_symlink():
            target = str(link.readlink())
            if not re.fullmatch(r"\.env-" + name + r"-[a-z0-9_]+", target):
                raise ValueError("unexpected environment path")
            previous = ROOT / target
            if previous.is_symlink():
                raise ValueError("unexpected environment link")
            try:
                if (previous / ".verified").read_text() == key:
                    check(interpreter(name))
                    return False
            except (OSError, subprocess.SubprocessError):
                pass
        elif link.exists():
            raise ValueError("unmanaged environment")
        artifacts._reserve(ROOT, artifacts.GIB)
        dest = Path(tempfile.mkdtemp(prefix=".env-" + name + "-", dir=ROOT))
        try:
            python = dest / "bin/python"
            run(uv, "--no-config", "venv", "--managed-python", "--python", version, str(dest))
            run(uv, "--no-config", "pip", "install", "--python", str(python), "--require-hashes",
                "--only-binary", ":all:", "--no-deps", "-r", str(lock))
            run(uv, "--no-config", "pip", "check", "--python", str(python))
            check(python)
            (dest / ".verified").write_text(key)
            with tempfile.TemporaryDirectory(dir=ROOT) as stage:
                candidate = Path(stage) / "link"
                candidate.symlink_to(dest.name)
                candidate.replace(link)
        except BaseException:
            shutil.rmtree(dest, ignore_errors=True)
            raise
        if previous:
            shutil.rmtree(previous, ignore_errors=True)
        return True
