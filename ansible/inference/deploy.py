"""Ansible helper. Stage the same private, self-contained runtime over fleet SSH."""
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parent
FILES = ("engine.py", "node.py", "artifacts.py", "policy.json")
# The remote Python interpreter comes with Ubuntu. All input travels on stdin.
INSTALL = """
import os, sys, tempfile
from pathlib import Path
os.umask(0o077)
root = Path.home() / ".local/share/homelab/inference"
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
import artifacts
print("changed" if artifacts.install(backend) or changed else "ok")
"""


def deploy(node):
    files = {name: (ROOT / name).read_bytes() for name in FILES}
    prefix = node["ssh"]
    command = [*prefix, "/usr/bin/python3 -I -"] if prefix else [sys.executable, "-I", "-"]
    source = f'backend = {node["backend"]!r}\nfiles = {files!r}\n' + INSTALL
    result = subprocess.run(command, input=source.encode(), stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, timeout=210)
    if prefix and result.returncode == 255:
        return False  # Unreachable workers retry on the next policy apply.
    if result.returncode or result.stdout.strip() not in (b"ok", b"changed"):
        raise RuntimeError("inference deployment failed")
    return result.stdout.strip() == b"changed"


if __name__ == "__main__":
    config = json.loads((ROOT / "config.json").read_text())
    with ThreadPoolExecutor(max_workers=6) as pool:
        changes = list(pool.map(deploy, config["nodes"].values()))
    print("changed" if any(changes) else "ok")
