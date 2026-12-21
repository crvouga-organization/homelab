"""Install and run the manager's outbound Cloudflare Tunnel connector."""
import os
import platform
import shutil
import subprocess
import tarfile
import tempfile
import time
from pathlib import Path

import artifacts

ROOT = artifacts.ROOT
BINARY = ROOT / "cloudflared"


def install():
    if (platform.system(), platform.machine()) != ("Darwin", "arm64"):
        raise ValueError("expected an Apple Silicon manager")
    pin = artifacts.POLICY["cloudflared"]
    if BINARY.is_symlink():
        raise ValueError("unexpected connector symlink")
    if BINARY.is_file() and artifacts._digest(BINARY) == pin["executableSha256"] and os.access(BINARY, os.X_OK):
        return False
    with tempfile.TemporaryDirectory(dir=ROOT) as tmp:
        archive = Path(tmp) / "archive"
        artifacts._download(pin["url"], pin, archive)
        candidate = Path(tmp) / "cloudflared"
        with tarfile.open(archive, "r|gz") as tar:
            member = tar.next()
            if not member or member.name != "cloudflared" or not member.isfile() or member.size > 128 << 20:
                raise ValueError("unexpected connector archive")
            with tar.extractfile(member) as src, candidate.open("xb") as dst:
                shutil.copyfileobj(src, dst)
        if artifacts._digest(candidate) != pin["executableSha256"]:
            raise ValueError("unexpected connector executable")
        candidate.chmod(0o700)
        candidate.replace(BINARY)
    return True


def run():
    # Start only after the dedicated listener owns its loopback port. launchd
    # reaps the job's process group on gateway exit. A network outage should
    # never stop the private API or interrupt local generations.
    while True:
        try:
            subprocess.run([BINARY, "tunnel", "--no-autoupdate", "run", "--token-file", ROOT / "tunnel-token"],
                           cwd=ROOT, env={"HOME": str(ROOT), "PATH": "/usr/bin:/bin"},
                           stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except OSError:
            pass
        time.sleep(15)


if __name__ == "__main__":
    print("changed" if install() else "ok")
