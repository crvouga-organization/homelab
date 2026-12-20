"""Manual, user-only maintenance. Inspect again before each native removal."""
import argparse
from contextlib import closing, contextmanager
import gzip
import json
import os
from pathlib import Path
import re
import runpy
import sqlite3
import stat
import subprocess
import tarfile
import time
import zlib


class Skip(Exception):
    pass


def require(condition, reason):
    if not condition:
        raise Skip(reason)


def physical(path):
    require(path.is_absolute() and path.resolve(strict=True) == path, 'linked or ambiguous path')
    info = path.lstat()
    require(info.st_uid == os.getuid(), 'different owner')
    return info


def idle(proc, paths, builds=False):
    require(proc.is_dir(), 'process evidence unavailable')
    for process in proc.iterdir():
        if not process.name.isdecimal():
            continue
        try:
            if process.stat().st_uid != os.getuid() or int(process.name) == os.getpid():
                continue
            if builds:
                name = (process / 'comm').read_text().strip().lower()
                require(not name.startswith(('java', 'gradle', 'kotlin', 'android-studio')), 'build running')
            for link in [process / 'cwd', *list((process / 'fd').iterdir())]:
                try:
                    target = Path(os.readlink(link).removesuffix(' (deleted)'))
                except FileNotFoundError:
                    continue
                require(not any(target.is_relative_to(path) for path in paths), 'working directory or open file')
        except FileNotFoundError:
            require(not process.exists(), 'process evidence incomplete')
        except PermissionError:
            # The user's service manager, its PAM helper and the SSH session
            # that asked for this inspection dropped privileges without
            # executing again, so /proc refuses even their own user; they are
            # not a build or a session. Any other process that cannot be read
            # stays unknown, which keeps what it may hold.
            name = (process / 'comm').read_text().strip()
            require(name in ('systemd', '(sd-pam)', 'sshd', 'sshd-session'), 'process evidence incomplete: ' + name)


def git(root, *args):
    result = subprocess.run(['git', '--no-optional-locks', '-c', 'core.fsmonitor=false',
                             '-c', 'core.hooksPath=/dev/null', '-c', 'core.untrackedCache=false',
                             '-C', str(root), *args], capture_output=True, timeout=60,
                            env={'HOME': str(Path.home()), 'PATH': '/usr/bin:/bin', 'GIT_NO_LAZY_FETCH': '1',
                                 'GIT_NO_REPLACE_OBJECTS': '1', 'GIT_TERMINAL_PROMPT': '0'})
    require(result.returncode == 0, 'Git refused or incomplete checkout')
    return result.stdout.decode().removesuffix('\n')


def settled(home, tree, days):
    state = home / '.t3/userdata/statev2.sqlite'
    identity = physical(state)
    evidence = runpy.run_path('/usr/local/lib/personal-fleet-worktree-reaper.py')['Evidence']
    with closing(sqlite3.connect(state.as_uri() + '?mode=ro', uri=True)) as reader:
        return tree in evidence(reader, home / '.t3/worktrees', days * 1440, state, identity).eligible()


def tree_candidate(home, repo, tree, policy, proc):
    root = home / '.t3/worktrees'
    require(tree.is_relative_to(root) and len(tree.relative_to(root).parts) == 2 and
            re.fullmatch('t3-[a-zA-Z0-9-]+', tree.name), 'not a managed agent checkout')
    physical(repo)
    require(git(repo, 'rev-parse', '--show-toplevel') == str(repo), 'not a repository root')
    records = git(repo, 'worktree', 'list', '--porcelain', '-z').split('\0\0')
    matches = [record.split('\0') for record in records[1:] if record.startswith(f'worktree {tree}\0')]
    require(len(matches) == 1, 'not a linked registration')
    require(os.path.lexists(tree), 'missing checkout; preserve registration and index')
    identity = physical(tree)
    current = (home / '.local/share/personal/fleet/current').resolve()
    require(not current.is_relative_to(tree) and not tree.is_relative_to(current), 'deployment checkout')
    require(not tree.is_mount(), 'mount point')
    record = matches[0]
    require(len(record) == 3 and record[2] == 'detached', 'locked, attached or ambiguous registration')
    common = Path(git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'))
    physical(common)
    require((tree / '.git').is_file() and not (tree / '.git').is_symlink(), 'incomplete checkout')
    admin = Path(git(tree, 'rev-parse', '--absolute-git-dir'))
    physical(admin)
    require(admin.parent == common / 'worktrees' and (admin / 'gitdir').read_text().rstrip('\n') == str(tree / '.git'), 'registration mismatch')
    require((admin / 'index').is_file() and not any(admin.glob('*.lock')) and
            not any((admin / name).exists() for name in ('locked', 'MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD',
                                                         'rebase-apply', 'rebase-merge', 'sequencer', 'BISECT_START')),
            'locked or incomplete checkout')
    head = git(tree, 'rev-parse', '--verify', 'HEAD^{commit}')
    require(record[1] == 'HEAD ' + head and git(repo, 'for-each-ref', '--count=1', '--contains', head,
                                             'refs/heads/', 'refs/remotes/', 'refs/tags/'), 'unreachable detached commit')
    require(not git(tree, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored', '--ignore-submodules=none'),
            'staged, modified, untracked or ignored data')
    tracked = git(tree, 'ls-files', '-v', '-z').split('\0')[:-1]
    require(tracked and all(entry.startswith('H ') for entry in tracked), 'incomplete or hidden index entries')
    files = {tree / entry[2:] for entry in tracked} | {tree / '.git'}
    cutoff = time.time() - policy['treeDays'] * 86400
    size = 0
    pending = [tree]
    while pending:
        path = pending.pop()
        info = physical(path)
        require(info.st_dev == identity.st_dev and info.st_mtime <= cutoff, 'recent or mounted checkout')
        if stat.S_ISDIR(info.st_mode):
            require(not path.is_mount(), 'mount point')
            pending.extend(path.iterdir())
        else:
            require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and path in files, 'linked or unexpected file')
            files.remove(path)
            size += info.st_blocks * 512
    require(not files, 'incomplete checkout')
    require(settled(home, tree, policy['treeDays']), 'active or unknown session')
    idle(proc, (tree, admin))
    return size, identity.st_ino, head


@contextmanager
def cache_directory(home):
    flags = os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW
    descriptor = os.open(home, flags)
    try:
        for part in ('.gradle', 'caches', 'build-cache-1'):
            child = os.open(part, flags, dir_fd=descriptor)
            os.close(descriptor)
            descriptor = child
            info = os.fstat(descriptor)
            require(info.st_uid == os.getuid() and not info.st_mode & 0o022, 'shared cache directory')
        yield descriptor
    finally:
        os.close(descriptor)


def cache_candidate(directory, descriptor, name, policy, proc):
    require(re.fullmatch('[a-f0-9]{32}', name), 'not a build cache key')
    parent = os.fstat(descriptor)
    require(os.path.samestat(parent, physical(directory)), 'cache directory replaced')
    info = os.stat(name, dir_fd=descriptor, follow_symlinks=False)
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid == os.getuid()
            and info.st_dev == parent.st_dev, 'linked, shared or nonregular entry')
    now = time.time()
    require(info.st_mtime <= now - policy['cacheDays'] * 86400 and
            max(info.st_atime, parent.st_mtime) <= now - policy['idleHours'] * 3600,
            'recent cache activity')
    with os.fdopen(os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NOATIME | os.O_NONBLOCK, dir_fd=descriptor), 'rb') as stream:
        require(os.path.samestat(info, os.fstat(stream.fileno())), 'cache entry replaced')
        with gzip.GzipFile(fileobj=stream) as archive:
            header = tarfile.TarInfo.frombuf(archive.read(512), 'utf-8', 'strict')
            require(header.name == 'METADATA' and header.isreg(), 'unknown cache format')
    idle(proc, (directory,), builds=True)
    require(info == os.stat(name, dir_fd=descriptor, follow_symlinks=False), 'cache entry changed')
    return info.st_blocks * 512, info.st_ino, info.st_mtime_ns


def maintain_cache(home, name, policy, proc, apply):
    directory = home / '.gradle/caches/build-cache-1'
    try:
        with cache_directory(home) as descriptor:
            return inspect_candidate(lambda: cache_candidate(directory, descriptor, name, policy, proc),
                                     lambda: os.unlink(name, dir_fd=descriptor), apply, directory)
    except (OSError, Skip):
        return {'status': 'skipped', 'reason': 'unsafe or missing cache directory', 'estimatedBytes': 0, 'freedBytes': 0}


def inspect_candidate(check, remove, apply, filesystem):
    try:
        snapshot = check()
        report = {'estimatedBytes': snapshot[0], 'freedBytes': 0, 'status': 'preview'}
        if apply:
            before = os.statvfs(filesystem)
            require(check() == snapshot, 'changed since preview')
            remove()
            after = os.statvfs(filesystem)
            report.update(status='removed', freedBytes=max(0, after.f_bfree - before.f_bfree) * before.f_frsize)
        return report
    except (Skip, OSError, RuntimeError, ValueError, EOFError, zlib.error, tarfile.TarError, sqlite3.Error, subprocess.TimeoutExpired) as error:
        return {'status': 'skipped', 'reason': str(error) if isinstance(error, Skip) else 'incomplete evidence',
                'estimatedBytes': 0, 'freedBytes': 0}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    target = parser.add_mutually_exclusive_group(required=True)
    target.add_argument('--tree', type=Path)
    target.add_argument('--gradle-key')
    parser.add_argument('--repo', type=Path)
    parser.add_argument('--apply', action='store_true')
    parser.add_argument('--cache-days', type=int)
    parser.add_argument('--idle-hours', type=int)
    args = parser.parse_args()
    if bool(args.tree) != bool(args.repo) or os.getuid() == 0:
        parser.error('run as the development user; --tree requires --repo')
    policy = json.loads(Path(__file__).with_name('agent-tool-policy.json').read_text())['maintenance']
    for key, value in [('cacheDays', args.cache_days), ('idleHours', args.idle_hours)]:
        if value is not None:
            if value < 1:
                parser.error('positive thresholds required')
            policy[key] = value
    home, proc = Path.home(), Path('/proc')
    if args.tree:
        report = inspect_candidate(lambda: tree_candidate(home, args.repo, args.tree, policy, proc),
                                   lambda: git(args.repo, 'worktree', 'remove', '--', str(args.tree)),
                                   args.apply, home)
    else:
        report = maintain_cache(home, args.gradle_key, policy, proc, args.apply)
    print(json.dumps(report))


if __name__ == '__main__':
    main()
