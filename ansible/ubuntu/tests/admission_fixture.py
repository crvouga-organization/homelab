"""Measure the installed policy twice in the disposable baseline guest."""
import gzip
import json
import os
from pathlib import Path
import subprocess
import tarfile
from tempfile import TemporaryDirectory


def verify():
    # The marker is root's (mode 0400); the guest user may use sudo.
    marker = subprocess.check_output(['sudo', '-n', 'cat', '/etc/homelab-disposable-vm'], text=True, timeout=20)
    assert marker.strip() == 'homelab-disposable-vm'
    root = Path('/usr/local/lib/personal-fleet-agent-tool')
    policy = json.loads((root / 'agent-tool-policy.json').read_text())
    command = 'cd /sys/fs/cgroup"$(cut -c4- /proc/self/cgroup)" && cat memory.max ../memory.max cpu.max cpu.weight memory.events'
    result = subprocess.check_output(['systemd-run', '--user', '--scope', '--quiet', '--collect',
                                      '--slice=app-t3code-agents.slice', '--', 'env', 'BASH_ENV=' + str(root / 'agent-tool.bash'),
                                      '/bin/bash', '-lc', command], text=True, timeout=20)
    memory, parent, cpu, weight, *events = result.splitlines()
    assert memory == 'max' and int(parent) > 0, (memory, parent)
    assert not {'heavy', 'agentCpu', 'memoryMiB'}.intersection(policy)
    assert not (root / 'heavy.py').exists()
    assert cpu.split()[0] == 'max', cpu
    assert weight == '100', weight
    assert 'oom_kill 0' in events
    for options in ([], ['--memory', 'large']):
        result = subprocess.run(['/usr/local/bin/homelab-heavy', *options, '/bin/sh', '-c',
                                 'printf "%s" "$1"; exit 23', 'fixture', 'a b'], capture_output=True)
        assert (result.returncode, result.stdout, result.stderr) == (23, b'a b', b''), result
    with TemporaryDirectory() as temporary:
        home = Path(temporary)
        entry = home / '.gradle/caches/build-cache-1' / ('a' * 32)
        # The guest's umask (002 for a user with its own group) would make these
        # group-writable, which maintenance rightly refuses as shared.
        for directory in (home / '.gradle', home / '.gradle/caches', entry.parent):
            directory.mkdir(mode=0o700)
            directory.chmod(0o700)
        entry.write_bytes(gzip.compress(tarfile.TarInfo('METADATA').tobuf()))
        for path in [entry, entry.parent]:
            os.utime(path, (1, 1))
        def maintenance(*args):
            return json.loads(subprocess.check_output(['/usr/local/bin/homelab-maintenance', '--gradle-key', entry.name,
                                                       *args], env=dict(os.environ, HOME=temporary)))
        preview = maintenance()
        assert preview['status'] == 'preview' and entry.exists(), preview
        applied = maintenance('--apply')
        assert applied['status'] == 'removed' and not entry.exists(), applied
        assert maintenance('--apply')['status'] == 'skipped'
        print(json.dumps(dict(memoryMax=memory, cpuMax=cpu, memoryEvents=events,
                              preview=preview, applied=applied)))


if __name__ == '__main__':
    verify()
