"""Short worker-only pass. Inspect host /proc, then permanently drop root."""
import argparse
import json
import os
from pathlib import Path
import pwd
import random
import re
import shutil
import socket
import runpy
import sqlite3
import stat
import subprocess
import time


def inventory(proc, roots):
    """Keep only referenced paths, never emit process arguments or file names."""
    paths = set()
    prefixes = tuple(os.fsencode(root) for root in roots)

    def record(path):
        path = path.removesuffix(' (deleted)')
        if path.startswith(roots):
            paths.add(path)

    # Bind mounts can have the same device as their parent.
    for line in (proc / 'self/mountinfo').read_bytes().splitlines():
        mount = re.sub(rb'\\([0-7]{3})', lambda m: bytes([int(m[1], 8)]), line.split()[4])
        record(os.fsdecode(mount))
    for process in proc.iterdir():
        if not process.name.isdecimal():
            continue
        try:
            for link in (process / 'cwd', process / 'exe'):
                try:
                    record(os.readlink(link))
                except FileNotFoundError:
                    pass  # kernel threads and zombies
            for fd in (process / 'fd').iterdir():
                try:
                    record(os.readlink(fd))
                except FileNotFoundError:
                    continue
            # Most mappings are anonymous or system libraries. Avoid parsing
            # every line when none can reference a protected root.
            maps = (process / 'maps').read_bytes()
            if any(prefix in maps for prefix in prefixes):
                for line in maps.splitlines():
                    fields = line.split(None, 5)
                    if len(fields) == 6:
                        record(os.fsdecode(fields[5]))
            args = iter((process / 'cmdline').read_bytes().split(b'\0'))
            for arg in args:
                if arg == b'--user-data-dir':
                    record(os.fsdecode(next(args, b'')))
                elif arg.startswith(b'--user-data-dir='):
                    record(os.fsdecode(arg.split(b'=', 1)[1]))
        except (FileNotFoundError, ProcessLookupError):
            if process.exists():
                raise
    return paths


def physical(path):
    return (path.resolve(strict=True) == path and path.stat().st_uid == os.getuid()
            and path.is_dir() and not path.is_mount())


def git(tree, *args):
    return subprocess.run(['git', '--no-optional-locks', '-c', 'core.fsmonitor=false',
                           '-c', 'core.hooksPath=/dev/null', '-c', 'core.untrackedCache=false',
                           '-C', tree, *args], timeout=10, check=True,
                          stderr=subprocess.DEVNULL, stdout=subprocess.PIPE).stdout


def clean_tree(tree, admin, cutoff, eligible, dry, locked):
    # Require a durable remote ref, a full index and no ignored data (e.g. .env).
    if (locked(admin) or not eligible() or tree.stat().st_mtime >= cutoff
            or git(tree, 'rev-list', '-1', 'HEAD', '--not', '--remotes')
            or git(tree, 'status', '--porcelain', '-z', '--ignored', '--untracked-files=all',
                   '--ignore-submodules=none')):
        return 0
    index = git(tree, 'ls-files', '-v', '-z').split(b'\0')[:-1]
    if not index or any(not entry.startswith(b'H ') for entry in index):
        return 0
    size = 0
    for entry in index:
        info = (tree / os.fsdecode(entry[2:])).lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_mtime >= cutoff:
            return 0
        size += info.st_blocks * 512
    if not eligible() or locked(admin):
        return 0
    if not dry:
        git(tree, 'worktree', 'remove', str(tree))
    return size


def disposable_profile(fd):
    """Bun leaves full profiles and partially cleared cache directories."""
    entries = set(os.listdir(fd))
    if not entries:
        return True
    if 'SingletonLock' in entries:
        target = os.readlink('SingletonLock', dir_fd=fd)
        host, _, pid = target.rpartition('-')
        if host != socket.gethostname() or not re.fullmatch(r'[1-9][0-9]{0,9}', pid) or Path('/proc', pid).exists():
            return False
    default = os.open('Default', os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
    try:
        if {'Bookmarks', 'Bookmarks.bak', 'Downloads'}.intersection(entries | set(os.listdir(default))):
            return False
        if 'Local State' in entries:
            return stat.S_ISREG(os.stat('Local State', dir_fd=fd, follow_symlinks=False).st_mode)
        return entries == {'Default'} and all(
            stat.S_ISDIR(os.stat(name, dir_fd=default, follow_symlinks=False).st_mode)
            for name in ('Code Cache', 'GPUCache'))
    finally:
        os.close(default)


def sweep(home, temps, opened, policy, pressure, dry, gc, evidence, report):
    locked = gc['git_operation']
    now = time.time()
    limit = policy['maxEntries']
    pack_age = policy['pressurePackMinutes'] * 60 if pressure else policy['packHours'] * 3600
    scratch_age = policy['pressureScratchHours' if pressure else 'scratchHours']
    cache_age = policy['pressureCacheHours' if pressure else 'cacheHours']
    tree_age = policy['pressureTreeHours' if pressure else 'treeHours']
    repos = [Path(path) for path in gc['find_checkouts'](str(home), 4)]
    # Check each common store once, even when many linked trees share it.
    stores = {repo / '.git' for repo in repos if (repo / '.git').is_dir()}
    trees = set()
    t3 = home / '.t3/worktrees'
    for root in [t3, home / '.claude/worktrees', *(repo / '.claude/worktrees' for repo in repos)]:
        if root.is_dir() and root.resolve() == root:
            trees.update(Path(path) for path in gc['linked_worktrees'](str(root)))
    admins = {}
    for tree in trees:
        if not (tree / '.git').is_file() or (tree / '.git').is_symlink():
            continue
        admin = gc['git_dir'](str(tree))
        if admin and Path(admin).is_relative_to(home) and Path(admin).parent.name == 'worktrees':
            admins[tree] = admin
            stores.add(Path(admin).parent.parent)
    for common in stores:
        try:
            if (not common.is_relative_to(home) or common.name != '.git'
                    or not (common / 'HEAD').is_file() or not (common / 'config').is_file()):
                continue
            count, size = gc['expire_packs'](common, opened, now - pack_age, dry,
                                             limit - report['packs'], os.getuid())
            report['packs'] += count
            report['packBytes'] += size
            if report['packs'] >= limit:
                break
        except OSError:
            report['skipped'] += 1

    for root in temps:
        busy = [path[len(str(root)) + 1:] for path in opened if path.startswith(str(root) + '/')]
        candidates = gc['scratch_candidates'](str(root), policy['patterns'] + ['bun-chrome-*', '.*.bun-chrome'], os.getuid())
        random.shuffle(candidates)
        for name in candidates[:limit]:
            browser = re.fullmatch(r'bun-chrome-([0-9]+)-[0-9]+', name)
            hidden = re.fullmatch(r'[.][a-f0-9]{16}-[a-f0-9]{8}[.]bun-chrome', name)
            if name.endswith('.bun-chrome') and not hidden:
                continue
            if name.startswith('bun-chrome-') and (not browser or Path('/proc', browser[1]).exists()):
                continue
            if browser and not (root / name / 'Default').is_dir():
                continue
            size = gc['collect_scratch'](str(root), busy, now - scratch_age * 3600,
                                         policy['patterns'], dry, entries=[name],
                                         validate=disposable_profile if hidden else None)
            report['profileBytes' if browser or hidden else 'scratchBytes'] += size

    # Rotate the sample so a long list of protected trees cannot starve later ones.
    for tree in random.sample(sorted(trees), min(limit, len(trees))):
        try:
            managed = tree.is_relative_to(t3)

            def eligible():
                return not managed or (evidence and tree in evidence.eligible())

            if (not eligible() or not physical(tree) or gc['in_use'](str(tree), opened)
                    or not (tree / '.git').is_file() or (tree / '.git').is_symlink()):
                continue
            # Discovery can rule out a recently used tree without starting
            # Git. Never use that earlier lookup to authorize cleanup.
            if tree in admins and gc['git_activity'](str(tree), admins[tree]) >= now - cache_age * 3600:
                continue
            admin = Path(git(tree, 'rev-parse', '--absolute-git-dir').decode().strip())
            if (not admin.is_relative_to(home) or not physical(admin) or admin.parent.name != 'worktrees' or locked(admin)
                    or locked(admin.parent.parent) or gc['in_use'](str(admin), opened)
                    or (admin / 'gitdir').read_text().rstrip('\n') != str(tree / '.git')
                    or gc['git_activity'](str(tree), str(admin)) >= now - cache_age * 3600):
                continue
            for name in ('node_modules', '.turbo', '.next', '.vite', '.parcel-cache'):
                path = tree / name
                if (not path.is_dir() or not physical(path) or path.stat().st_mtime >= now - cache_age * 3600
                        or git(tree, 'ls-files', '-z', '--', name)
                        or not git(tree, 'check-ignore', '--', name)):
                    continue
                fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
                try:
                    size = gc['stale_bytes'](fd, now - cache_age * 3600)
                    if (size is not None and eligible() and not locked(admin)
                            and os.path.samestat(os.fstat(fd), path.lstat())):
                        if not dry:
                            shutil.rmtree(path)
                        report['cacheBytes'] += size
                finally:
                    os.close(fd)
            if managed and gc['git_activity'](str(tree), str(admin)) < now - tree_age * 3600:
                report['treeBytes'] += clean_tree(tree, admin, now - tree_age * 3600, eligible, dry, locked)
        except (OSError, ValueError, subprocess.SubprocessError, sqlite3.Error):
            report['skipped'] += 1


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--user', required=True)
    parser.add_argument('--home', required=True, type=Path)
    parser.add_argument('--policy', required=True, type=Path)
    parser.add_argument('--dry-run', action='store_true')
    args = parser.parse_args()
    policy = json.loads(args.policy.read_text())
    user = pwd.getpwnam(args.user)
    home = args.home
    temps = [Path('/tmp'), Path('/var/tmp')]
    report = dict(packs=0, packBytes=0, profileBytes=0, scratchBytes=0, cacheBytes=0,
                  treeBytes=0, skipped=0, dryRun=args.dry_run)
    try:
        opened = inventory(Path('/proc'), tuple(str(path) + '/' for path in [home, *temps]))
    except OSError:
        print(json.dumps(dict(report, inventoryUnavailable=True)))
        return 1
    os.initgroups(args.user, user.pw_gid)
    os.setgid(user.pw_gid)
    os.setuid(user.pw_uid)
    if not os.getuid():
        raise ValueError('worker account required')
    os.environ.clear()
    os.environ.update(HOME=str(home), PATH='/usr/bin:/bin', GIT_NO_LAZY_FETCH='1',
                      GIT_NO_REPLACE_OBJECTS='1', GIT_TERMINAL_PROMPT='0')
    gc = runpy.run_path('/usr/local/lib/personal-fleet-disk-gc.py')
    pressure = (Path('/run/personal-fleet-pressure-guard/active').is_file()
                or gc['under_pressure']([home, Path('/var/tmp')], policy['floorMiB'] * 1024**2, policy['inodePercent']))
    report['pressure'] = pressure
    state = home / '.t3/userdata/statev2.sqlite'
    evidence = db = None
    try:
        identity = state.stat()
        db = sqlite3.connect(state.as_uri() + '?mode=ro', uri=True)
        evidence = runpy.run_path('/usr/local/lib/personal-fleet-worktree-reaper.py')['Evidence'](
            db, home / '.t3/worktrees', policy['graceMinutes'], state, identity)
    except (OSError, sqlite3.Error):
        report['stateUnavailable'] = True
    try:
        sweep(home, temps, opened, policy, pressure, args.dry_run, gc, evidence, report)
    finally:
        if db:
            db.close()
        print(json.dumps(report))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
