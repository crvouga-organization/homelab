#!/usr/bin/python3
"""Push work in progress of every agent worktree to a recovery ref.

Managed by personal converge (tasks/recovery.yml) as
personal-worker-wip-guard.service, started by personal-worker-wip-guard.timer.

Workers are disposable: a worker lost mid-task must lose at most one interval
of uncommitted work. For each Git worktree under --root, the files as they are
now (tracked changes and untracked files that are not ignored) are written as
one commit on top of HEAD, built in a private index so the worktree, its index
and its branches are never touched, and pushed to

    refs/recovery/<node>/<branch>

of the worktree's own remote. A clean worktree whose HEAD is already on a
remote branch has nothing to recover and pushes nothing. Once the remote
holds the ref, the same ref is set in the repository itself, so the disk GC
can tell that the work is saved without asking the remote. Recover with
`git fetch origin 'refs/recovery/*:refs/recovery/*'`.

Each run checks metadata before building a snapshot:

- The snapshot is built in a copy of the worktree's own index, so Git's stat
  cache is valid and only files that changed are read and hashed. An empty
  index would make `git add --all` read every tracked file of every worktree.
- Git lists tracked and non-ignored untracked names. A fingerprint of their
  metadata and the recovery destination lets us skip unchanged worktrees
  without asking Git to hash files with stale index timestamps. The cache
  expires after a day. Losing it only costs another snapshot.
- A run has a time budget. Worktrees are taken in a stable order and the next
  run resumes after the last one that finished, so a busy worker spends a
  bounded amount of work per tick and no worktree starves.

Every decision is one JSON line on stdout, and so is the run: its duration,
the worktrees seen, visited and left for the next run, and its peak memory.

Usage: wip-guard.py --root DIR [--root DIR ...] [--node ID] [--remote NAME]
                    [--max-depth N] [--budget SECONDS] [--state DIR]
                    [--dry-run]
"""
import argparse
import hashlib
import json
import os
import re
import resource
import shutil
import socket
import stat
import subprocess
import tempfile
import time
from pathlib import Path

GIT = ['git', '-c', 'safe.directory=*']
AUTHOR = {
    'GIT_AUTHOR_NAME': 'homelab work-in-progress guard',
    'GIT_AUTHOR_EMAIL': 'wip-guard@example.invalid',
    'GIT_COMMITTER_NAME': 'homelab work-in-progress guard',
    'GIT_COMMITTER_EMAIL': 'wip-guard@example.invalid',
}


def log(**event):
    print(json.dumps(event, sort_keys=True), flush=True)


def git(path, *args, env=None, text=True):
    return subprocess.run(
        [*GIT, '-C', str(path), *args], capture_output=True, text=text,
        env={**os.environ, **(env or {})}, timeout=120)


def worktrees(root, depth):
    if depth < 0 or not root.is_dir() or root.is_symlink():
        return
    if (root / '.git').exists():
        yield root
        return
    for child in sorted(root.iterdir()):
        if child.is_dir() and not child.is_symlink():
            yield from worktrees(child, depth - 1)


def ref_part(value):
    part = re.sub(r'[^A-Za-z0-9._/-]+', '-', value).strip('./-')
    part = re.sub(r'/+', '/', part).replace('..', '.')
    return part or 'unnamed'


def fingerprint(path, head, remote, ref):
    """Check file metadata without refreshing or trusting the real index's
    stat cache. Even read-only status can rehash every touched file each tick."""
    listing = git(path, 'ls-files', '-z', '--cached', '--others',
                  '--exclude-standard', text=False)
    if listing.returncode != 0:
        return None
    digest = hashlib.sha256(json.dumps([head, remote, ref]).encode())
    root = os.fsencode(path)
    for match in re.finditer(rb'[^\0]+', listing.stdout):
        name = match.group()
        digest.update(name + b'\0')
        try:
            seen = os.lstat(os.path.join(root, name))
        except (FileNotFoundError, NotADirectoryError):
            digest.update(b'absent\0')
            continue
        except OSError:
            return None
        # A directory's timestamps cannot tell us if a submodule moved.
        if stat.S_ISDIR(seen.st_mode):
            return None
        # ctime also catches same-size edits with a restored mtime.
        digest.update(b'%d:%d:%d:%d:%d:%d\0' % (
            seen.st_dev, seen.st_ino, seen.st_mode, seen.st_size,
            seen.st_mtime_ns, seen.st_ctime_ns))
    return digest.hexdigest()


def snapshot(path):
    """The worktree's files as one commit on HEAD, or HEAD when clean."""
    head = git(path, 'rev-parse', '--verify', 'HEAD').stdout.strip()
    if not head:
        return None, None
    with tempfile.TemporaryDirectory() as private:
        copy = os.path.join(private, 'index')
        env = {'GIT_INDEX_FILE': copy}
        # The worktree's own index knows each file's size and mtime, so `add`
        # hashes only what changed. Without one, start from HEAD.
        real = git(path, 'rev-parse', '--path-format=absolute', '--git-path', 'index').stdout.strip()
        try:
            shutil.copyfile(real, copy)
        except OSError:
            if git(path, 'read-tree', 'HEAD', env=env).returncode != 0:
                return head, None
        if git(path, 'add', '--all', '--', '.', env=env).returncode != 0:
            return head, None
        tree = git(path, 'write-tree', env=env).stdout.strip()
    if tree == git(path, 'rev-parse', 'HEAD^{tree}').stdout.strip():
        return head, head
    commit = git(path, 'commit-tree', tree, '-p', head, '-m',
                 'Work in progress saved by the homelab guard', env=AUTHOR)
    return head, commit.stdout.strip() or None


class Stamps:
    """Fingerprints of saved work, one small file per worktree. A cache: losing
    it only costs a full run."""

    def __init__(self, directory):
        self.directory = Path(directory) if directory else None
        if self.directory:
            try:
                self.directory.mkdir(parents=True, exist_ok=True)
            except OSError:
                self.directory = None

    def _file(self, name):
        return self.directory / hashlib.sha256(name.encode()).hexdigest()[:32]

    def get(self, name, max_age=None):
        if not self.directory:
            return None
        try:
            file = self._file(name)
            if max_age is not None and time.time() - file.stat().st_mtime > max_age:
                return None
            return file.read_text().strip()
        except OSError:
            return None

    def keep(self, names):
        """Removes the fingerprint of every worktree that is gone."""
        if not self.directory:
            return
        kept = {self._file(name).name for name in names}
        try:
            for file in self.directory.iterdir():
                if re.fullmatch('[0-9a-f]{32}', file.name) and file.name not in kept:
                    file.unlink(missing_ok=True)
        except OSError:
            pass

    def set(self, name, value):
        if not self.directory:
            return
        try:
            self._file(name).write_text(value + '\n')
        except OSError:
            pass


# A saved worktree is saved again after this long even when unchanged, so a
# recovery ref lost on the remote comes back.
STAMP_MAX_AGE = 24 * 3600


def guard(path, node, remote, dry_run, stamps):
    destination = git(path, 'remote', 'get-url', '--push', remote)
    if destination.returncode != 0:
        return log(worktree=str(path), action='skip', reason='no-remote')
    head = git(path, 'rev-parse', '--verify', 'HEAD').stdout.strip()
    branch = git(path, 'symbolic-ref', '--quiet', '--short', 'HEAD').stdout.strip()
    ref = 'refs/recovery/%s/%s' % (ref_part(node), ref_part(branch or 'detached-' + head[:12]))
    seen = fingerprint(path, head, destination.stdout, ref) if head and stamps.directory else None
    if seen and stamps.get(str(path), STAMP_MAX_AGE) == seen:
        return log(worktree=str(path), action='skip', reason='unchanged')
    snapshot_head, commit = snapshot(path)
    if not commit:
        return log(worktree=str(path), action='skip', reason='no-commit')
    if snapshot_head != head:
        return log(worktree=str(path), action='skip', reason='head-changed')
    if commit == head and git(path, 'branch', '--remotes', '--contains', head).stdout.strip():
        if seen and not dry_run:
            stamps.set(str(path), seen)
        return log(worktree=str(path), action='skip', reason='clean')
    if dry_run:
        return log(worktree=str(path), action='would-push', ref=ref)
    pushed = git(path, 'push', '--force', '--no-verify', '--quiet', remote, '%s:%s' % (commit, ref))
    if pushed.returncode == 0:
        # The same ref, kept locally once the remote holds it: the disk GC of
        # a disposable fleet removes a worktree whose work it holds
        # (disk-gc.py, saved_in_recovery_ref).
        git(path, 'update-ref', ref, commit)
        if seen:
            stamps.set(str(path), seen)
    log(worktree=str(path), action='pushed' if pushed.returncode == 0 else 'failed', ref=ref)


def resume(paths, stamps):
    """The worktrees in a stable order, starting after the last one a run
    finished, so a run cut short by its budget never starves the others."""
    last = stamps.get('cursor')
    if last in paths:
        at = paths.index(last) + 1
        return paths[at:] + paths[:at]
    return paths


def peak_mib():
    # ru_maxrss is KiB on Linux; the git processes are the children.
    return max(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss,
               resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss) // 1024


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--root', action='append', required=True)
    parser.add_argument('--node', default=socket.gethostname().split('.')[0])
    parser.add_argument('--remote', default='origin')
    parser.add_argument('--max-depth', type=int, default=3)
    parser.add_argument('--budget', type=float, default=0,
                        help='seconds of work per run; 0 means no limit')
    parser.add_argument('--state', default=None,
                        help='where fingerprints of saved work are kept')
    parser.add_argument('--dry-run', action='store_true')
    options = parser.parse_args()
    started = time.monotonic()
    stamps = Stamps(None if options.dry_run else options.state)
    paths = [str(path) for root in options.root
             for path in worktrees(Path(root).expanduser(), options.max_depth)]
    stamps.keep([*paths, 'cursor'])
    visited = 0
    for path in resume(paths, stamps):
        # Every run makes progress: the first worktree is always taken.
        if visited and options.budget and time.monotonic() - started > options.budget:
            break
        try:
            guard(Path(path), options.node, options.remote, options.dry_run, stamps)
        except (OSError, subprocess.SubprocessError):
            log(worktree=path, action='failed', reason='git')
        visited += 1
        if not options.dry_run:
            stamps.set('cursor', path)
    log(event='run', worktrees=len(paths), visited=visited, deferred=len(paths) - visited,
        seconds=round(time.monotonic() - started, 1), peak_mib=peak_mib())


if __name__ == '__main__':
    main()
