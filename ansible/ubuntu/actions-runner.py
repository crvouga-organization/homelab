#!/usr/bin/env python3
"""Ensure the fleet's static GitHub Actions runners.

One JSON object on stdin, one on stdout. A runner that already matches its
name, credentials and configuration is only enabled and started. With no
token, a missing or drifted runner asks to be configured and config.sh is not
run. A token configures a runner and is never printed.
Installed by ansible/ubuntu/tasks/actions-runner.yml.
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
META_FILE = '.homelab-runner.json'
SAFE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$')
INDEX = re.compile(r'^[1-9][0-9]?$')
GROUP = re.compile(r'^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$')
URL = re.compile(r'^https://github\.com/[A-Za-z0-9-]{1,39}$')
REPLY_KEYS = ('ok', 'error', 'configure', 'started', 'stopped', 'failed')


def install_dir():
    return ROOT / 'install'


def instances_dir():
    return ROOT / 'instances'


def reply(payload):
    json.dump({key: payload[key] for key in REPLY_KEYS if key in payload}, sys.stdout)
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


def run_as(user, argv, cwd):
    try:
        completed = subprocess.run(
            argv,
            cwd=cwd,
            user=user.pw_uid,
            group=user.pw_gid,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=120,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return False
    return completed.returncode == 0


def unit_name(name):
    return f'homelab-actions-runner@{name}.service'


def child_path(name):
    """A direct child of the instance directory, or none."""
    if not isinstance(name, str) or not SAFE.fullmatch(name):
        return None
    root = instances_dir().resolve()
    path = (root / name).resolve()
    try:
        path.relative_to(root)
    except ValueError:
        return None
    if path.parent != root:
        return None
    return path


def instance_index(value):
    if not isinstance(value, str) or not INDEX.fullmatch(value):
        return None
    if not 1 <= int(value) <= 64:
        return None
    return value


def own(path, user):
    for child in [path, *path.rglob('*')]:
        os.lchown(child, user.pw_uid, user.pw_gid)


def read_json(path):
    """Read a JSON object, tolerating the UTF-8 BOM .NET writes in .runner."""
    try:
        data = json.loads(path.read_text(encoding='utf-8-sig'))
    except (OSError, json.JSONDecodeError):
        return None
    return data if isinstance(data, dict) else None


def normalize_url(url):
    return url.rstrip('/').lower()


def write_metadata(dest, name, url, labels, group, user):
    meta_path = dest / META_FILE
    payload = {
        'name': name,
        'url': url,
        'group': group,
        'labels': sorted(labels),
    }
    meta_path.write_text(json.dumps(payload, sort_keys=True) + '\n', encoding='utf-8')
    os.lchown(meta_path, user.pw_uid, user.pw_gid)
    os.chmod(meta_path, 0o600)


def already(index, name, url, labels, group):
    dest = child_path(index)
    if (
        dest is None
        or not (dest / 'run.sh').is_file()
        or not (dest / '.credentials').is_file()
    ):
        return False
    runner_data = read_json(dest / '.runner')
    if runner_data is None or runner_data.get('agentName') != name:
        return False
    github_url = runner_data.get('gitHubUrl')
    if isinstance(github_url, str) and normalize_url(github_url) != normalize_url(url):
        return False
    meta = read_json(dest / META_FILE)
    return (
        meta is not None
        and meta.get('name') == name
        and isinstance(meta.get('url'), str)
        and normalize_url(meta['url']) == normalize_url(url)
        and meta.get('group') == group
        and meta.get('labels') == sorted(labels)
    )


def stop_unit(name):
    unit = unit_name(name)
    run_cmd(['systemctl', 'stop', unit], timeout=130)
    run_cmd(['systemctl', 'disable', unit])
    run_cmd(['systemctl', 'reset-failed', unit])


def start(index):
    unit = unit_name(index)
    run_cmd(['systemctl', 'reset-failed', unit])
    run_cmd(['systemctl', 'enable', '--now', unit], timeout=130)
    return (
        run_cmd(['systemctl', 'is-active', '--quiet', unit]) == 0
        and run_cmd(['systemctl', 'is-enabled', '--quiet', unit]) == 0
    )


def configure(dest, name, url, token, labels, group, user):
    return run_as(
        user,
        [
            './config.sh',
            '--unattended',
            '--url',
            url,
            '--token',
            token,
            '--name',
            name,
            '--labels',
            ','.join(labels),
            '--runnergroup',
            group,
            '--replace',
            '--work',
            '_work',
        ],
        dest,
    )


def stop_extra(name):
    """Remove one instance directory this request does not want. Stop is
    best-effort: a unit that was never loaded still has a directory.
    """
    dest = child_path(name)
    if dest is None:
        return False
    stop_unit(name)
    shutil.rmtree(dest, ignore_errors=True)
    return not dest.exists()


def install_ready():
    install = install_dir()
    return (install / 'run.sh').is_file() and (install / 'config.sh').is_file()


def ensure_one(index, name, url, token, labels, group, user):
    if already(index, name, url, labels, group):
        return start(index)
    if user is None or not token:
        return False
    dest = child_path(index)
    if dest is not None and dest.exists():
        stop_unit(index)
        shutil.rmtree(dest)
    instances_dir().mkdir(parents=True, exist_ok=True)
    dest = instances_dir() / index
    shutil.copytree(install_dir(), dest, symlinks=True)
    own(dest, user)
    os.chmod(dest, 0o700)
    if not configure(dest, name, url, token, labels, group, user):
        shutil.rmtree(dest, ignore_errors=True)
        run_cmd(['systemctl', 'reset-failed', unit_name(index)])
        return False
    # The metadata says this runner is complete, so its files reach the drive
    # first: a power cut leaves either both or a runner to configure again.
    run_cmd(['sync', '--file-system', str(dest)], timeout=60)
    write_metadata(dest, name, url, labels, group, user)
    return start(index)


def parse_request(request):
    url = request.get('url')
    token = request.get('token', '')
    labels = request.get('labels')
    group = request.get('group')
    runners = request.get('runners')
    if (
        not isinstance(url, str)
        or not URL.fullmatch(url)
        or not isinstance(token, str)
        or len(token) > 4096
        or not isinstance(group, str)
        or not GROUP.fullmatch(group)
        or group.strip() != group
        or group.lower() == 'default'
        or not isinstance(labels, list)
        or not 1 <= len(labels) <= 20
        or not isinstance(runners, list)
        or len(runners) > 64
    ):
        return None
    if any(not isinstance(label, str) or not SAFE.fullmatch(label) for label in labels):
        return None
    desired = []
    for item in runners:
        if not isinstance(item, dict):
            return None
        index = instance_index(item.get('index'))
        name = item.get('name')
        if index is None or not isinstance(name, str) or not SAFE.fullmatch(name):
            return None
        desired.append((index, name))
    if len({index for index, _name in desired}) != len(desired):
        return None
    return url, token, labels, group, desired


def ensure(request):
    parsed = parse_request(request)
    if parsed is None:
        return {'ok': False, 'error': 'RUNNER_REQUEST'}
    url, token, labels, group, desired = parsed
    try:
        user = pwd.getpwnam(ACCOUNT)
    except KeyError:
        user = None
    wanted = {index for index, _name in desired}
    stopped = []
    if instances_dir().is_dir():
        for child in sorted(instances_dir().iterdir()):
            if child.name in wanted or not child.is_dir():
                continue
            if stop_extra(child.name):
                stopped.append(child.name)
    needs = [
        pair
        for pair in desired
        if not already(pair[0], pair[1], url, labels, group)
    ]
    if needs and not install_ready():
        return {
            'ok': False,
            'error': 'RUNNER_INSTALL_MISSING',
            'started': [],
            'stopped': stopped,
            'failed': [],
        }
    if needs and not token:
        return {
            'ok': False,
            'configure': True,
            'started': [],
            'stopped': stopped,
            'failed': [],
        }
    started = []
    failed = []
    for index, name in desired:
        if ensure_one(index, name, url, token, labels, group, user):
            started.append(name)
        else:
            failed.append(name)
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
    if not isinstance(request, dict) or request.get('op') != 'ensure':
        reply({'ok': False, 'error': 'RUNNER_REQUEST'})
        return 0
    if os.geteuid() != 0:
        reply({'ok': False, 'error': 'RUNNER_PRIVILEGE'})
        return 0
    reply(ensure(request))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
