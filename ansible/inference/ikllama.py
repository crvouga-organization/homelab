"""Build ik_llama.cpp, a llama.cpp fork whose CPU kernels read prompts several times faster.

It publishes no binaries. The commit in policy.json is built on the machine
that runs it, for its own processor, while the origin already serves.
"""
import json
import os
from pathlib import Path
import platform
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time

import artifacts

NAME = "ik_llama.cpp"
REPOSITORY = "https://github.com/ikawrakow/ik_llama.cpp"
CORES = 6
_cancel = threading.Event()
_running = None
_running_lock = threading.Lock()


class Cancelled(Exception):
    """The last model that needed this engine was removed while it built."""


def supported():
    return (platform.system(), platform.machine()) == ("Linux", "x86_64")


def server():
    return artifacts.ROOT / "ik" / "llama-server"


def request_cancel():
    """Stop a fetch or compile that no remaining model needs."""
    _cancel.set()
    with _running_lock:
        proc = _running
    if proc is None or proc.poll() is not None:
        return
    try:
        os.killpg(proc.pid, signal.SIGTERM)
    except OSError:
        proc.terminate()


def clear_cancel():
    _cancel.clear()


def cancelled():
    return _cancel.is_set()


def _key():
    # The build uses every instruction of this processor, and none of another.
    try:
        model = re.search(r"^model name\s*:\s*(.+)$", Path("/proc/cpuinfo").read_text(), re.M)[1]
    except (OSError, TypeError):
        model = platform.machine()
    return dict(commit=artifacts.POLICY["ikLlama"], cpu=model)


def _run(*command, cwd, timeout):
    env = {k: os.environ[k] for k in ("PATH", "HOME", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS")
           if k in os.environ}
    env["PATH"] = f"{Path.home()}/.local/share/mise/shims:" + env.get("PATH", "/usr/bin:/bin")
    env["GIT_CONFIG_GLOBAL"] = env["GIT_CONFIG_SYSTEM"] = "/dev/null"
    env["GIT_TERMINAL_PROMPT"] = "0"
    if _cancel.is_set():
        raise Cancelled()
    proc = subprocess.Popen(
        command, cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL, start_new_session=True,
    )
    global _running
    with _running_lock:
        _running = proc
    deadline = time.monotonic() + timeout
    try:
        while proc.poll() is None:
            if _cancel.is_set():
                request_cancel()
                proc.wait(timeout=10)
                raise Cancelled()
            if time.monotonic() >= deadline:
                request_cancel()
                proc.wait(timeout=10)
                raise subprocess.TimeoutExpired(command, timeout)
            time.sleep(0.2)
        if _cancel.is_set():
            raise Cancelled()
        if proc.returncode:
            raise subprocess.CalledProcessError(proc.returncode, command)
    finally:
        with _running_lock:
            if _running is proc:
                _running = None


def _build(source):
    _run("git", "init", "-q", cwd=source, timeout=30)
    # A commit id is the digest of what is fetched, so git verifies it.
    _run("git", "fetch", "-q", "--depth", "1", REPOSITORY, artifacts.POLICY["ikLlama"], cwd=source, timeout=900)
    _run("git", "checkout", "-q", "--detach", artifacts.POLICY["ikLlama"], cwd=source, timeout=120)
    # Builds and agents share the machine: stay behind them.
    scope = ("/usr/bin/systemd-run", "--user", "--scope", "--quiet", "--collect",
             "--unit=homelab-inference-build-" + os.urandom(6).hex() + ".scope",
             "--property=CPUWeight=10", "--property=IOWeight=10", f"--property=CPUQuota={CORES}00%",
             "--property=MemoryMax=8G", "--", "/usr/bin/nice", "-n", "19")
    _run(*scope, "cmake", "-S", ".", "-B", "build", "-DCMAKE_BUILD_TYPE=Release", "-DGGML_NATIVE=ON",
         "-DBUILD_SHARED_LIBS=OFF", "-DLLAMA_CURL=OFF", "-DLLAMA_BUILD_TESTS=OFF", cwd=source, timeout=600)
    _run(*scope, "cmake", "--build", "build", f"-j{CORES}", "--target", "llama-server", cwd=source, timeout=5400)
    return source / "build/bin/llama-server"


def install():
    """Have the pinned commit built. An earlier build serves until then."""
    if not supported():
        raise ValueError("unsupported platform")
    destination = server().parent
    # Not the lock of the runtime: a converge must not wait for a build.
    with artifacts._locked(artifacts.ROOT / "ik-build"):
        if _cancel.is_set():
            raise Cancelled()
        key = _key()
        receipt = destination / "receipt.json"
        try:
            if json.loads(receipt.read_text()) == dict(key, sha256=artifacts._digest(server())):
                return False
        except (OSError, ValueError):
            pass
        artifacts._reserve(artifacts.ROOT, 2 * artifacts.GIB)
        for stage in (artifacts.ROOT / "ik-build").iterdir():
            shutil.rmtree(stage, ignore_errors=True)  # Of a build that was killed.
        with tempfile.TemporaryDirectory(dir=artifacts.ROOT / "ik-build") as source:
            built = _build(Path(source))
            _run(str(built), "--version", cwd=source, timeout=30)
            destination.mkdir(mode=0o700, exist_ok=True)
            candidate = destination / "candidate"
            shutil.copyfile(built, candidate)
            candidate.chmod(0o700)
            digest = artifacts._digest(candidate)
            candidate.replace(server())
            receipt.write_text(json.dumps(dict(key, sha256=digest)))
    return True


if __name__ == "__main__":
    try:
        print("changed" if install() else "ok")
    except Cancelled:
        sys.exit("ik_llama.cpp build stopped")
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        sys.exit(f"ik_llama.cpp build failed ({type(error).__name__})")
