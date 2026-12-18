#!/usr/bin/env python3
"""Probe and apply homelab's ephemeral GitHub Actions runners.

One JSON object on stdin, one on stdout. A jit config is written into the
instance directory and is never printed. Installed by
ansible/ubuntu/tasks/actions-runner.yml.
"""

import json
import os
import pwd
import re
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path('/var/lib/homelab-actions-runner')
ACCOUNT = 'homelab-runner'
NAME = re.compile(r'^hl\.[a-z][a-z0-9-]{0,56}\.[0-9]{1,4}$')
NAME_LIMIT = 64
WRAPPER = """#!/bin/sh
cd "$(dirname "$0")"
exec ./run.sh --jitconfig "$(cat ./jitconfig)"
"""


def install_dir():
    return ROOT / 'install'


def instances_dir():
    return ROOT / 'instances'


def reply(payload):
    json.dump(payload, sys.stdout)
    sys.stdout.write('\n')


def run_cmd(argv, timeout=None):
    try:
        return subprocess.run(
            argv,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=timeout,
            check=False,
        ).returncode
    except subprocess.TimeoutExpired:
        return 1


def unit_name(name):
    return f'homelab-actions-runner@{name}.service'


def instance_path(name):
    """Reject a name before joining it onto the instance directory."""
    if not isinstance(name, str) or len(name) > NAME_LIMIT or not NAME.fullmatch(name):
        return None
    root = instances_dir().resolve()
    path = (root / name).resolve()
    try:
        path.relative_to(root)
    except ValueError:
        return None
    return path


def active(name):
    return run_cmd(['systemctl', 'is-active', '--quiet', unit_name(name)]) == 0


def list_running():
    completed = subprocess.run(
        [
            'systemctl',
            'list-units',
            'homelab-actions-runner@*',
            '--state=active',
            '--no-legend',
            '--plain',
            '--no-pager',
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        text=True,
        check=False,
    )
    found = []
    for line in completed.stdout.splitlines():
        unit = line.split()[0] if line.split() else ''
        if '@' not in unit or not unit.endswith('.service'):
            continue
        name = unit.split('@', 1)[1][: -len('.service')]
        if instance_path(name) is not None:
            found.append(name)
    return found


def mem_free():
    info = {}
    for line in Path('/proc/meminfo').read_text().splitlines():
        key, _, rest = line.partition(':')
        info[key] = int(rest.strip().split()[0])
    total = info.get('MemTotal', 0)
    if total <= 0:
        return 0.0
    return round(info.get('MemAvailable', 0) / total * 1000) / 10


def loadavg():
    return float(Path('/proc/loadavg').read_text().split()[0])


def probe():
    return {
        'ok': True,
        'arch': os.uname().machine,
        'ncpu': len(os.sched_getaffinity(0)),
        'load': loadavg(),
        'memFreePct': mem_free(),
        'running': list_running(),
    }


def own(path, user):
    for child in [path, *path.rglob('*')]:
        os.chown(child, user.pw_uid, user.pw_gid)


def start_instance(name, jit, user):
    dest = instance_path(name)
    if dest is None:
        return False
    if dest.exists():
        if active(name):
            return False
        shutil.rmtree(dest)
    instances_dir().mkdir(parents=True, exist_ok=True)
    shutil.copytree(install_dir(), dest, symlinks=True)
    jit_path = dest / 'jitconfig'
    jit_path.write_text(jit)
    os.chmod(jit_path, 0o600)
    wrapper = dest / 'run-jit.sh'
    wrapper.write_text(WRAPPER)
    os.chmod(wrapper, 0o755)
    own(dest, user)
    os.chmod(dest, 0o700)
    run_cmd(['systemctl', 'start', unit_name(name)], timeout=130)
    if not active(name):
        shutil.rmtree(dest, ignore_errors=True)
        run_cmd(['systemctl', 'reset-failed', unit_name(name)])
        return False
    return True


def stop_instance(name):
    dest = instance_path(name)
    if dest is None:
        return False
    if run_cmd(['systemctl', 'stop', unit_name(name)], timeout=40) != 0:
        return False
    shutil.rmtree(dest, ignore_errors=True)
    return True


def apply(request):
    starts = request.get('start', [])
    stops = request.get('stop', [])
    if not isinstance(starts, list) or not isinstance(stops, list):
        return {'ok': False, 'error': 'RUNNER_REQUEST'}
    for item in starts:
        if (
            not isinstance(item, dict)
            or not isinstance(item.get('name'), str)
            or not isinstance(item.get('jitconfig'), str)
            or instance_path(item['name']) is None
        ):
            return {'ok': False, 'error': 'RUNNER_REQUEST'}
    for name in stops:
        if not isinstance(name, str) or instance_path(name) is None:
            return {'ok': False, 'error': 'RUNNER_REQUEST'}
    stopped = [name for name in stops if stop_instance(name)]
    if starts and not (install_dir() / 'run.sh').is_file():
        return {
            'ok': False,
            'error': 'RUNNER_INSTALL_MISSING',
            'started': [],
            'stopped': stopped,
            'failed': [],
        }
    try:
        user = pwd.getpwnam(ACCOUNT)
    except KeyError:
        user = None
    started = []
    failed = []
    for item in starts:
        if user is None or not start_instance(item['name'], item['jitconfig'], user):
            failed.append(item['name'])
        else:
            started.append(item['name'])
    if failed:
        return {
            'ok': False,
            'error': 'RUNNER_START_FAILED',
            'started': started,
            'stopped': stopped,
            'failed': failed,
        }
    return {'ok': True, 'started': started, 'stopped': stopped, 'failed': []}


def main():
    try:
        request = json.loads(sys.stdin.read())
    except json.JSONDecodeError:
        reply({'ok': False, 'error': 'RUNNER_REQUEST'})
        return 0
    if not isinstance(request, dict) or request.get('op') not in ('probe', 'apply'):
        reply({'ok': False, 'error': 'RUNNER_REQUEST'})
        return 0
    if os.geteuid() != 0:
        reply({'ok': False, 'error': 'RUNNER_PRIVILEGE'})
        return 0
    reply(probe() if request['op'] == 'probe' else apply(request))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
