"""Ansible helper. Stage the same private, self-contained runtime over fleet SSH."""
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parent
FILES = ("engine.py", "cuda_engine.py", "node.py", "artifacts.py", "policy.json", "variants.py", "selection.py",
         "native.py", "ikllama.py", "mlx_adapter.py", "onnx_adapter.py", "mlx.lock", "onnx.lock")


# The gateway refreshes admission fields while generations run. They do
# not change an engine, its artifacts or its deployment acknowledgement.
ADMISSION = ("draining", "rented", "hourlyRate", "currency")


def runtime(node):
    return {k: v for k, v in node.items() if k not in ADMISSION}


def runtime_config(config):
    if "nodes" in config:
        return {**config, "nodes": {key: runtime(value) for key, value in config["nodes"].items()}}
    return {**config, "node": runtime(config["node"])}


def restart_required(path, desired):
    try:
        return runtime_config(json.loads(Path(path).read_text())) != runtime_config(desired)
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        return True


def version(node, catalog):
    # A disconnected worker can miss a backend change even if the code is
    # unchanged. Bind its acknowledgement to the desired placement as well.
    spec = {**runtime(node), "ssh": None}
    pins = {s["model"]: catalog[s["model"]] for s in node["models"]}
    key = hashlib.sha256(json.dumps([spec, pins], sort_keys=True).encode())
    for name in FILES:
        key.update(hashlib.sha256((ROOT / name).read_bytes()).digest())
    return key.hexdigest()


# The remote Python interpreter comes with Ubuntu. All input travels on stdin.
INSTALL = """
import os, sys, tempfile
from pathlib import Path
os.umask(0o077)
root = Path.home() / ".local/share/homelab" / inference_dir
root.mkdir(mode=0o700, parents=True, exist_ok=True)
if root.is_symlink() or root.stat().st_uid != os.getuid():
    raise ValueError()
root.chmod(0o700)
changed = False
for name, body in files.items():
    path = root / name
    if path.is_symlink():
        raise ValueError()
    if not path.exists() or path.read_bytes() != body:
        with tempfile.NamedTemporaryFile(dir=root, delete=False) as tmp:
            tmp.write(body)
        os.replace(tmp.name, path)
        changed = True
sys.path.insert(0, str(root))
import artifacts, variants
changed = artifacts.install(node["backend"]) or changed
needed = set()
for spec in node["models"]:
    if spec["state"] != "absent":
        names = list(variants.candidates(spec, catalog[spec["model"]], node["backend"]))
        if not names:
            raise RuntimeError("no compatible runtime")
        needed.update(names)
for name in sorted(needed - {"llama.cpp", "ik_llama.cpp", "vllm", "sglang", "tensorrt-llm"}):
    changed = variants.install(name) or changed
receipt = root / "version"
if not receipt.exists() or receipt.read_text() != signature:
    with tempfile.NamedTemporaryFile(dir=root, delete=False, mode="w") as tmp:
        tmp.write(signature)
    os.replace(tmp.name, receipt)
    changed = True
print("changed" if changed else "ok")
"""


def deploy(node, catalog, *, inference_dir="inference"):
    files = {name: (ROOT / name).read_bytes() for name in FILES}
    prefix = node["ssh"]
    command = [*prefix, "/usr/bin/python3 -I -"] if prefix else [sys.executable, "-I", "-"]
    policy = {**node, "ssh": None}
    source = (f"node={policy!r}\ncatalog={catalog!r}\nfiles={files!r}\n"
              f"signature={version(node, catalog)!r}\ninference_dir={inference_dir!r}\n") + INSTALL
    result = subprocess.run(command, input=source.encode(), stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, timeout=210)
    if prefix and result.returncode == 255:
        return None  # Retry on the next scheduled converge.
    if result.returncode or result.stdout.strip() not in (b"ok", b"changed"):
        raise RuntimeError("inference deployment failed")
    return result.stdout.strip() == b"changed"


if __name__ == "__main__":
    config = json.loads((ROOT / "config.json").read_text())
    with ThreadPoolExecutor(max_workers=6) as pool:
        changes = list(pool.map(lambda node: deploy(node, config["catalog"]), config["nodes"].values()))
    pending = ROOT / "pending"
    if None in changes:
        pending.touch()
    else:
        pending.unlink(missing_ok=True)
    print("changed" if any(changes) else "ok")
