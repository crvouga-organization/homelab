#!/usr/bin/python3
"""Recover disk space by deleting only what a build or install can recreate.

Managed by personal converge: on an Ubuntu worker (tasks/resources.yml) as
personal-fleet-disk-gc.service, started by personal-fleet-disk-gc.timer; on
the macOS manager (ansible/macos/manager.yml) as the launchd job
dev.homelab.disk-gc. Both run it hourly, or every 15 minutes when fleet.json
says storage is disposable.

What it deletes:
  * dependency and build directories (node_modules, .turbo, dist, Rust target,
    ...) inside git checkouts under the home directory, only when git says the
    directory is ignored, the checkout has been idle for --idle-days and no
    process is running inside it;
  * Docker images and build cache that no container uses and that are older
    than --docker-age-hours, plus unused anonymous volumes under pressure;
  * the apt package cache (where there is apt);
  * agent worktrees under each --worktree-root that nobody has used for
    --worktree-idle-days, only when Git says they hold no uncommitted,
    untracked or unpushed work and no process runs in them (the branch is
    kept);
  * the oldest files of each --cache-cap DIR=MIB cache beyond its size;
  * all but the newest N files of each --keep-newest DIR=N directory
    (downloaded packages: the current one and the previous one);
  * all but the N most recently installed T3 releases of each
    --keep-releases DIR=N directory, with the archives they came from, never
    one a --release-named-in file names or a running program comes from;
  * all but N homelab checkouts of each --keep-checkouts DIR=N directory
    (fleet-owned checkouts named by their commit): the one each --current
    link points at and the most recently used others, never one a process
    runs in;
  * entries of each --expire DIR=HOURS directory nothing was written in for
    that long, never one a process runs in (agents' scratch space);
  * whole directories of the host /var/tmp matching a --scratch pattern
    (verification runs, agent session scratchpads) that
    the worker owns, nothing changed for --scratch-hours and no process uses;
  * Git's own lock files from before the machine started (Linux): a power cut
    leaves them, and what needs the lock fails until they are gone;
  * whole children of each --cache-root directory (~/.cache, and
    ~/Library/Caches on macOS) beyond --home-cache-mib, oldest first;
  * tool versions no mise configuration uses (--mise, run as --user).
When a watched filesystem has less than --pressure-mib free, less than
--pressure-percent of its size free, or less than --pressure-inode-percent of
its inodes free, idle checkouts qualify after --pressure-idle-hours, Docker
leftovers after --pressure-docker-age-hours, and aged entries of each
--pressure-cache directory are removed too.

--disposable is the policy of a fleet whose node disks are a cache
(storage.disposable in fleet.json). Work in a worktree that is not on a remote
no longer keeps it once the WIP guard (wip-guard.py) has saved that work to a
recovery ref after the worktree last changed; a worktree whose branch was
deleted on its remote, or merged into the remote's default branch after work
on it, goes whatever its age, unless its repository could not be fetched just
before; and Docker images and build cache no container uses are pruned on every
run, whatever their age.

Running processes are found in --proc (Linux), or with lsof (--lsof, macOS,
which has no /proc). When they cannot be listed, nothing that a process could
be using is removed.

It never deletes a main checkout, a tracked file, uncommitted or unpushed
work that is not saved elsewhere, a container or a named volume. Every
decision is one JSON line on stdout, and the last one says how many MiB were
reclaimed. --report FILE (under --home when relative) also keeps that summary,
with what the worktrees, package stores and tool installs hold, counted once a
day, for check.

Usage: disk-gc.py --home H [--path P ...] [--idle-days N] [--pressure-mib N]
                  [--pressure-percent N] [--pressure-inode-percent N]
                  [--pressure-idle-hours N] [--docker-age-hours N]
                  [--pressure-docker-age-hours N] [--no-docker] [--pressure-cache DIR ...]
                  [--worktree-root DIR ...] [--worktree-idle-days N] [--disposable]
                  [--recovery-node NAME] [--cache-cap DIR=MIB ...] [--keep-newest DIR=N ...]
                  [--keep-checkouts DIR=N ...] [--current LINK ...] [--expire DIR=HOURS ...]
                  [--scratch PATTERN ...] [--scratch-hours N]
                  [--cache-root DIR ...] [--mise PATH] [--user NAME] [--report FILE]
                  [--max-depth N] [--proc DIR | --lsof] [--home-only] [--dry-run]

--home-only skips the machine-wide Docker and apt steps.
"""
import argparse
import fnmatch
import json
import os
import re
import resource
import shutil
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import time
from pathlib import Path

MIB = 1024 * 1024
HOUR = 3600
# Directory names that hold only installed dependencies or build output.
REGENERABLE = frozenset({
    'node_modules', '.cache', '.turbo', '.next', '.nuxt', '.svelte-kit', '.astro',
    '.vite', '.parcel-cache', '.expo', '.gradle', 'dist', 'build', 'coverage',
    '.pytest_cache', '.mypy_cache', '.ruff_cache', '__pycache__', '.venv',
})
# Directory names that are regenerable only beside the manifest that builds them.
REGENERABLE_BESIDE = {'target': 'Cargo.toml'}
# Hidden directories under the home directory that still hold checkouts.
HIDDEN_ROOTS = frozenset({'.t3'})
# Command-scoped settings survive runuser and do not depend on either user's
# global Git config. A collector owns its maintenance until it completes.
GIT = ['git', '-c', 'safe.directory=*',
       '-c', 'maintenance.autoDetach=false', '-c', 'gc.autoDetach=false',
       '-c', 'pack.threads=1', '-c', 'pack.windowMemory=64m']


# What Git locks by making a file, in a repository and in each of its
# worktrees. Other tools keep .lock files there too, open and however old.
GIT_LOCKS = (
    '*HEAD.lock', '*MERGE*.lock', 'config*.lock', 'gc.*.lock', 'index*.lock',
    'packed-refs.lock', 'shallow.lock', 't3-checkpoint-index-*.lock',
    'info/*.lock', 'logs/**/*.lock', 'refs/**/*.lock', 'reftable/*.lock',
    'rebase-*/*.lock', 'sequencer/*.lock', 'objects/*.lock',
    'objects/info/**/*.lock', 'objects/pack/multi-pack-index*.lock',
)

OPERATION_FAILURES = 0


def log(**event):
    global OPERATION_FAILURES
    if event.get('ok') is False or event.get('event') in ('fetch_failed', 'fetch_reserve_refused', 'git_temp_unobserved'):
        OPERATION_FAILURES += 1
    print(json.dumps(event, sort_keys=True), flush=True)


def free_bytes(path):
    st = os.statvfs(path)
    return st.f_bavail * st.f_frsize


def used_percent(path):
    disk = os.statvfs(path)
    used = disk.f_blocks - disk.f_bfree
    return 100 * used / max(1, used + disk.f_bavail)


def free_inodes_percent(path):
    """Free inodes as a percentage; None on a filesystem without a fixed count."""
    st = os.statvfs(path)
    if st.f_files <= 0:
        return None
    return st.f_favail * 100 / st.f_files


def under_pressure(paths, pressure_bytes, inode_percent, free_percent=0):
    """Any watched filesystem short of free bytes, of a free share of its
    size, or of free inodes."""
    for path in paths:
        if free_bytes(path) < pressure_bytes:
            return True
        st = os.statvfs(path)
        if st.f_blocks > 0 and st.f_bavail * 100 / st.f_blocks < free_percent:
            return True
        inodes = free_inodes_percent(path)
        if inodes is not None and inodes < inode_percent:
            return True
    return False


def mtime(path):
    try:
        return os.lstat(path).st_mtime
    except OSError:
        return 0.0


def is_real_dir(path):
    try:
        return stat.S_ISDIR(os.lstat(path).st_mode)
    except OSError:
        return False


def find_checkouts(home, max_depth):
    """Git checkouts (repositories and worktrees) under home, outermost only."""
    found = []

    def walk(directory, depth):
        if os.path.lexists(os.path.join(directory, '.git')):
            found.append(directory)
            return
        if depth >= max_depth:
            return
        try:
            entries = list(os.scandir(directory))
        except OSError:
            return
        for entry in entries:
            if not entry.is_dir(follow_symlinks=False):
                continue
            name = entry.name
            if name in REGENERABLE or name in REGENERABLE_BESIDE:
                continue
            if name.startswith('.') and not (depth == 0 and name in HIDDEN_ROOTS):
                continue
            walk(entry.path, depth + 1)

    walk(home, 0)
    return sorted(found)


def git_dir(checkout):
    """The checkout's git directory, following a worktree's .git file."""
    dot_git = os.path.join(checkout, '.git')
    if is_real_dir(dot_git):
        return dot_git
    try:
        if not stat.S_ISREG(os.lstat(dot_git).st_mode):
            return None
        text = Path(dot_git).read_text()
    except (OSError, UnicodeError):
        return None
    if not text.startswith('gitdir:'):
        return None
    target = text[len('gitdir:'):].strip()
    target = os.path.normpath(os.path.join(checkout, target))
    return target if is_real_dir(target) else None


def managed_git(argv, timeout, input=None, **kwargs):
    """Keep Git and its helpers together, including when a fetch times out."""
    with subprocess.Popen(argv, stdin=subprocess.PIPE if input is not None else None,
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                          start_new_session=True, **kwargs) as process:
        try:
            stdout, stderr = process.communicate(input=input, timeout=timeout)
            return subprocess.CompletedProcess(argv, process.returncode, stdout, stderr)
        finally:
            # communicate() only kills the immediate process on timeout in
            # subprocess.run; runuser, transports and pack writers can survive.
            try:
                os.killpg(process.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
            try:
                process.communicate(timeout=5)
            except subprocess.TimeoutExpired:
                pass
            finally:
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                process.wait()


def run_git(checkout, args, data=None, env=None):
    try:
        out = managed_git(GIT + ['-C', checkout] + args, input=data, timeout=600, env=env)
    except (OSError, subprocess.TimeoutExpired):
        return None
    return out


def candidates(checkout):
    """Regenerable directories in a checkout, outermost only, never through a link."""
    found = []
    for current, dirs, files in os.walk(checkout):
        keep = []
        for name in dirs:
            path = os.path.join(current, name)
            if name == '.git' or os.path.islink(path):
                continue
            if os.path.lexists(os.path.join(path, '.git')):
                continue  # a nested repository answers for itself
            beside = REGENERABLE_BESIDE.get(name)
            if name in REGENERABLE or (beside and beside in files):
                found.append(path)
                continue
            keep.append(name)
        dirs[:] = keep
    return found


def ignored(checkout, paths):
    """The subset of paths git ignores; tracked or unignored paths are kept."""
    if not paths:
        return []
    rel = [os.path.relpath(p, checkout) for p in paths]
    out = run_git(checkout, ['check-ignore', '--stdin', '-z'],
                  data=('\0'.join(rel) + '\0').encode())
    if out is None or out.returncode not in (0, 1):
        return []
    hits = {item for item in out.stdout.decode(errors='replace').split('\0') if item}
    return [p for p, r in zip(paths, rel) if r in hits or r.rstrip('/') in hits]


def git_activity(checkout, gdir):
    """The latest commit, checkout or index refresh: cheap, read first."""
    marks = [checkout, os.path.join(gdir, 'index'), os.path.join(gdir, 'HEAD'),
             os.path.join(gdir, 'logs', 'HEAD')]
    return max(mtime(p) for p in marks)


def last_activity(checkout, gdir, dirs):
    """The latest sign of work: git activity, changed files, build output writes."""
    latest = max([git_activity(checkout, gdir)] + [mtime(p) for p in dirs])
    out = run_git(checkout, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
    if out is None or out.returncode != 0:
        return None
    entries = out.stdout.decode(errors='replace').split('\0')
    for entry in entries:
        if len(entry) > 3:
            latest = max(latest, mtime(os.path.join(checkout, entry[3:])))
    return latest


def busy_roots(proc, lsof=False):
    """Working directories of every running process, or None when they cannot
    be listed: then nothing a process could be using may go."""
    if lsof:
        return lsof_names('cwd')
    roots = set()
    try:
        pids = [p for p in os.listdir(proc) if p.isdigit()]
    except OSError:
        return None
    for pid in pids:
        try:
            roots.add(os.readlink(os.path.join(proc, pid, 'cwd')))
        except OSError:
            continue
    return roots


def running_programs(proc, lsof=False):
    """The file each process was started from, or None when they cannot be listed."""
    if lsof:
        return lsof_names('txt')
    programs = set()
    try:
        for pid in os.listdir(proc):
            if not pid.isdigit():
                continue
            try:
                programs.add(os.readlink(os.path.join(proc, pid, 'exe')))
            except (FileNotFoundError, ProcessLookupError):
                continue  # A kernel thread, or a process that has just ended.
    except OSError:
        return None
    # This process comes from a file too: an empty list is a failure.
    return programs or None


def lsof_names(descriptor):
    """macOS has no /proc: lsof names each process's working directory (cwd),
    or its program and libraries (txt)."""
    try:
        out = subprocess.run(['lsof', '-n', '-w', '-a', '-d', descriptor, '-F', 'n'],
                             capture_output=True, timeout=300)
    except (OSError, subprocess.TimeoutExpired):
        return None
    if out.returncode not in (0, 1):
        return None
    roots = {line[1:] for line in out.stdout.decode(errors='replace').splitlines()
             if line.startswith('n/')}
    # This process has a working directory too: an empty list is a failure.
    return roots or None


def in_use(checkout, roots):
    prefix = checkout.rstrip('/') + '/'
    return any(r == checkout or r.startswith(prefix) for r in roots)


def size_of(path):
    total = 0
    for current, dirs, files in os.walk(path):
        for name in dirs + files:
            try:
                total += os.lstat(os.path.join(current, name)).st_blocks * 512
            except OSError:
                continue
    return total


def remove(path, dry_run):
    """Deletes one directory without following links; returns bytes freed."""
    if not is_real_dir(path):
        return 0
    size = size_of(path)
    if not dry_run:
        shutil.rmtree(path, ignore_errors=True)
        if os.path.lexists(path):
            return 0
    return size


def git_operation(gdir, *, pack_inventory=None):
    admin = Path(gdir)
    if any((admin / name).exists() for name in (
            'locked', 'MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD',
            'rebase-apply', 'rebase-merge', 'sequencer', 'BISECT_START')):
        return True
    markers = [*admin.glob('*.lock')]
    pidfile = admin / 'gc.pid'
    if os.path.lexists(pidfile):
        markers.append(pidfile)
    if pack_inventory is None:
        return bool(markers)
    return any(pack_marker_busy(path, pack_inventory) for path in markers)


def pack_marker_busy(path, opened):
    # Only the worker's pack pass has a full host inventory. Never remove a
    # marker or relax the lock checks for checkout, cache or worktree removal.
    if path.name != 'gc.pid' and not re.fullmatch(
            r'(?:tgrep-daemon-v1|copilot-tgrep-start-v1|superconductor-mutation|'
            r't3-checkpoint-index-[0-9a-f-]{36}|index[.]t3-refresh-[0-9]+-[0-9]+)[.]lock', path.name):
        return True
    info = path.lstat()
    if (str(path) in opened or not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
            or info.st_nlink != 1 or info.st_mtime >= time.time() - 12 * HOUR):
        return True
    if path.name != 'gc.pid':
        return False
    # Git's gc.pid expires after 12 hours. Also require a dead PID and a
    # local block device if the hostname changed since the last collection.
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as handle:
        if not os.path.samestat(info, os.fstat(handle.fileno())):
            return True
        match = re.fullmatch(rb'([1-9][0-9]{0,9}) ([^\s]+)\n?', handle.read(512))
    if not match or info.st_size >= 512 or Path('/proc', match[1].decode()).exists():
        return True
    device = f'{os.major(info.st_dev)}:{os.minor(info.st_dev)}'
    return match[2] != os.fsencode(socket.gethostname()) and not Path('/sys/dev/block', device).exists()


def collect_checkouts(home, idle_seconds, max_depth, busy, now, dry_run):
    roots = busy()
    if roots is None:
        log(event='checkouts_skipped', reason='processes_unlisted')
        return 0
    freed = 0
    for checkout in find_checkouts(home, max_depth):
        gdir = git_dir(checkout)
        if gdir is None:
            log(event='checkout_skipped', checkout=checkout, reason='no_git_dir')
            continue
        if in_use(checkout, roots) or git_operation(gdir) or now - git_activity(checkout, gdir) < idle_seconds:
            continue
        dirs = ignored(checkout, candidates(checkout))
        if not dirs:
            continue
        latest = last_activity(checkout, gdir, dirs)
        if latest is None:
            log(event='checkout_skipped', checkout=checkout, reason='git_status_failed')
            continue
        if now - latest < idle_seconds:
            continue
        for path in dirs:
            got = remove(path, dry_run)
            freed += got
            log(event='removed', path=path, mib=got // MIB, dry_run=dry_run)
    return freed


def collect_cache(directory, age_seconds, now, dry_run):
    """Removes top-level cache entries not written for age_seconds."""
    freed = 0
    try:
        entries = list(os.scandir(directory))
    except OSError:
        return 0
    for entry in entries:
        if now - mtime(entry.path) < age_seconds:
            continue
        if entry.is_dir(follow_symlinks=False):
            got = remove(entry.path, dry_run)
        elif entry.is_file(follow_symlinks=False):
            got = entry.stat(follow_symlinks=False).st_blocks * 512
            if not dry_run:
                try:
                    os.unlink(entry.path)
                except OSError:
                    got = 0
        else:
            continue
        freed += got
    if freed:
        log(event='cache_pruned', cache=directory, mib=freed // MIB, dry_run=dry_run)
    return freed


def linked_worktrees(root, max_depth=3):
    """Linked worktrees (a .git file, never a repository) under root."""
    found = []

    def walk(directory, depth):
        dot_git = os.path.join(directory, '.git')
        if os.path.lexists(dot_git):
            if not is_real_dir(dot_git) and not os.path.islink(dot_git):
                found.append(directory)
            return
        if depth >= max_depth:
            return
        try:
            entries = list(os.scandir(directory))
        except OSError:
            return
        for entry in entries:
            if entry.is_dir(follow_symlinks=False) and entry.name not in REGENERABLE:
                walk(entry.path, depth + 1)

    walk(root, 0)
    return sorted(found)


def unsaved_work(worktree):
    """Why Git cannot vouch for a worktree, or None when everything in it is
    committed and every commit is on a remote."""
    status = run_git(worktree, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
    if status is None or status.returncode != 0:
        return 'git_status_failed'
    if status.stdout.strip(b'\0'):
        return 'uncommitted'
    unpushed = run_git(worktree, ['rev-list', '-n', '1', 'HEAD', '--not', '--remotes'])
    if unpushed is None or unpushed.returncode != 0:
        return 'git_rev_list_failed'
    if unpushed.stdout.strip():
        return 'unpushed'
    return None


def ref_part(value):
    """A branch or node name as wip-guard.py writes it into a recovery ref."""
    part = re.sub(r'[^A-Za-z0-9._/-]+', '-', value).strip('./-')
    part = re.sub(r'/+', '/', part).replace('..', '.')
    return part or 'unnamed'


def git_line(worktree, args):
    out = run_git(worktree, args)
    if out is None or out.returncode != 0:
        return ''
    return out.stdout.decode(errors='replace').strip()


def files_tree(worktree):
    """The tree of the worktree's files as they are now, as wip-guard.py builds
    it, or '' when Git cannot tell. Its index and new objects are temporary:
    this runs as root and must leave nothing in the user's repository."""
    index = git_line(worktree, ['rev-parse', '--path-format=absolute', '--git-path', 'index'])
    objects = git_line(worktree, ['rev-parse', '--path-format=absolute', '--git-path', 'objects'])
    if not index or not objects:
        return ''
    try:
        with tempfile.TemporaryDirectory(prefix='disk-gc-') as private:
            env = {**os.environ,
                   'GIT_INDEX_FILE': os.path.join(private, 'index'),
                   'GIT_OBJECT_DIRECTORY': os.path.join(private, 'objects'),
                   'GIT_ALTERNATE_OBJECT_DIRECTORIES': objects}
            os.mkdir(env['GIT_OBJECT_DIRECTORY'])
            shutil.copyfile(index, env['GIT_INDEX_FILE'])
            added = run_git(worktree, ['add', '--all', '--', '.'], env=env)
            if added is None or added.returncode != 0:
                return ''
            tree = run_git(worktree, ['write-tree'], env=env)
    except OSError:
        return ''
    if tree is None or tree.returncode != 0:
        return ''
    return tree.stdout.decode().strip()


def saved_in_recovery_ref(worktree, node, latest, uncommitted):
    """Whether the WIP guard saved this worktree's work after it last changed.

    wip-guard.py pushes the worktree's files as one commit on HEAD (or HEAD
    itself when only commits are unpushed) to refs/recovery/<node>/<branch>
    of the remote, and keeps the same ref locally once the push succeeded.
    The save counts when it is of this HEAD and no older than the worktree's
    last change, and for uncommitted work only when it holds the very files the
    worktree has: a copied or unpacked file keeps an older time than the save.
    """
    head = git_line(worktree, ['rev-parse', '--verify', '--quiet', 'HEAD'])
    if not head:
        return False
    branch = git_line(worktree, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
    ref = 'refs/recovery/%s/%s' % (ref_part(node), ref_part(branch or 'detached-' + head[:12]))
    saved = git_line(worktree, ['rev-parse', '--verify', '--quiet', ref + '^{commit}'])
    if not saved:
        return False
    if saved != head and git_line(worktree, ['rev-parse', '--verify', '--quiet', saved + '^']) != head:
        return False
    when = git_line(worktree, ['show', '-s', '--format=%ct', saved])
    if not when.isdigit() or int(when) < int(latest):
        return False
    if not uncommitted:
        return True
    tree = git_line(worktree, ['rev-parse', '--verify', '--quiet', saved + '^{tree}'])
    return saved != head and bool(tree) and tree == files_tree(worktree)


def as_user(argv, user, home):
    if user:
        return ['runuser', '-u', user, '--', 'env', f'HOME={home}'] + argv
    return argv


def refresh_remotes(worktrees, user, home, reserve=0, max_fetch_mib=None):
    """Fetches each repository's remotes once, pruning deleted branches.

    Run as the development user: the objects it writes belong to that user,
    and so do the credentials of a private remote. A failed fetch leaves the
    remote-tracking refs as they were, or updates only some of them.

    Returns the worktrees whose repository could not be refreshed: what is
    known of their remotes is old.
    """
    refreshed = {}
    stale = set()
    for worktree in worktrees:
        common = git_line(worktree, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
        if not common:
            stale.add(worktree)
            continue
        if common not in refreshed:
            refreshed[common] = refresh_repository(common, user, home, reserve, max_fetch_mib)
        if not refreshed[common]:
            stale.add(worktree)
    return stale


def refresh_repository(common, user, home, reserve, max_fetch_mib):
    """Whether every remote of one repository was fetched, and it was maintained."""
    if free_bytes(common) < reserve:
        log(event='fetch_reserve_refused')
        return False
    stage = 'fetch'
    try:
        out = managed_git(
            as_user(GIT + ['--git-dir', common, 'fetch', '--all', '--prune',
                           '--quiet', '--no-auto-maintenance'], user, home),
            timeout=300,
            preexec_fn=(lambda: resource.setrlimit(resource.RLIMIT_FSIZE,
                (max_fetch_mib * MIB, max_fetch_mib * MIB))) if max_fetch_mib else None,
            env={**os.environ, 'GIT_TERMINAL_PROMPT': '0'})
        if out.returncode == 0:
            # The fetch's per-file write bound must not also cap a repack
            # of existing history. Maintenance retains the service's
            # memory budget and the disk guard, and is supervised here.
            stage = 'maintenance'
            out = managed_git(
                as_user(GIT + ['--git-dir', common, 'maintenance', 'run',
                               '--auto', '--quiet', '--no-detach'], user, home),
                timeout=600, env={**os.environ, 'GIT_TERMINAL_PROMPT': '0'})
        ok = out.returncode == 0
        failure = {'reason': 'signal' if out.returncode < 0 else 'exit',
                   'exit_code': out.returncode}
    except subprocess.TimeoutExpired:
        ok = False
        failure = {'reason': 'timeout'}
    except OSError as exc:
        ok = False
        failure = {'reason': 'os_error', 'errno': exc.errno}
    if not ok:
        # Do not serialize stderr: remotes can include credentials and
        # arbitrary server output. Status fields are actionable and safe.
        log(event='fetch_failed', stage=stage, **failure)
        return False
    return True


def retired(worktree):
    """Why the worktree's branch is done with on its remote, or None.

    deleted: the branch was pushed and its remote branch is gone (a merged
    pull request whose branch was deleted, or one closed with its branch
    deleted). merged: commits were made on the branch and its HEAD is in the
    remote's default branch. A branch that was never pushed and never had a
    commit of its own is neither: that is a task that has just started.
    """
    branch = git_line(worktree, ['symbolic-ref', '--quiet', 'HEAD'])
    if not branch:
        return None
    upstream = git_line(worktree, ['for-each-ref', '--format=%(upstream:track)', branch])
    if upstream == '[gone]':
        return 'deleted'
    remote = git_line(worktree, ['config', '--get', 'branch.%s.remote' % branch[len('refs/heads/'):]]) or 'origin'
    default = git_line(worktree, ['symbolic-ref', '--quiet', 'refs/remotes/%s/HEAD' % remote])
    candidates = [default] if default else ['refs/remotes/%s/main' % remote, 'refs/remotes/%s/master' % remote]
    target = next((ref for ref in candidates
                   if git_line(worktree, ['rev-parse', '--verify', '--quiet', ref])), None)
    if not target:
        return None
    merged = run_git(worktree, ['merge-base', '--is-ancestor', 'HEAD', target])
    if merged is None or merged.returncode != 0:
        return None
    reflog = git_line(worktree, ['reflog', 'show', '--format=%gs', branch])
    worked = any(not entry.startswith('branch: Created from')
                 for entry in reflog.splitlines() if entry)
    return 'merged' if worked else None


def collect_worktrees(root, idle_seconds, busy, now, dry_run, disposable=False,
                      node=None, user=None, home=None, reserve=0, max_fetch_mib=None):
    worktrees = linked_worktrees(root)
    # What each branch's remote branch held before the fetch: once it is
    # deleted, that is the only proof every commit of the worktree was pushed.
    pushed = {}
    # Worktrees whose remotes could not be asked. Whether their branch is done
    # with is unknown, so they are judged as if it is not: idle, and everything
    # in them pushed or in a recovery ref.
    stale = set()
    if disposable and worktrees:
        pushed = {w: git_line(w, ['rev-parse', '--verify', '--quiet', '@{upstream}'])
                  for w in worktrees}
        stale = refresh_remotes(worktrees, user, home, reserve, max_fetch_mib)
    roots = busy()
    if roots is None:
        if worktrees:
            log(event='worktrees_skipped', root=root, reason='processes_unlisted')
        return 0
    freed = 0
    for worktree in worktrees:
        gdir = git_dir(worktree)
        if gdir is None or in_use(worktree, roots) or in_use(gdir, roots):
            continue
        if os.path.lexists(os.path.join(gdir, 'locked')):
            # `git worktree lock`: someone keeps it, and Git refuses to
            # remove it. Asking again every run only costs the work below.
            log(event='worktree_kept', worktree=worktree, reason='locked')
            continue
        if git_operation(gdir):
            continue
        done = retired(worktree) if disposable and worktree not in stale else None
        if not done:
            if now - git_activity(worktree, gdir) < idle_seconds:
                continue
        latest = last_activity(worktree, gdir, [])
        if latest is None or (not done and now - latest < idle_seconds):
            continue
        recovered = False
        reason = unsaved_work(worktree)
        if reason == 'unpushed' and done == 'deleted' and pushed.get(worktree) and \
                pushed[worktree] == git_line(worktree, ['rev-parse', 'HEAD']):
            # Its commits were on the remote branch until it was deleted.
            reason = None
        if reason in ('uncommitted', 'unpushed') and disposable:
            if saved_in_recovery_ref(worktree, node, latest, reason == 'uncommitted'):
                recovered = True
                log(event='worktree_saved', worktree=worktree, reason=reason)
                reason = None
            else:
                reason += '_not_in_recovery_ref'
        if reason:
            log(event='worktree_kept', worktree=worktree, reason=reason)
            continue
        # Ignored local data such as an environment file isn't in a WIP ref.
        ignored_files = run_git(worktree, ['ls-files', '--others', '--ignored', '--exclude-standard', '-z'])
        if ignored_files is None or ignored_files.returncode or ignored_files.stdout:
            log(event='worktree_kept', worktree=worktree, reason='ignored_files')
            continue
        size = size_of(worktree)
        if not dry_run:
            common = run_git(worktree, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
            if common is None or common.returncode != 0:
                continue
            current = busy()
            if (current is None or in_use(worktree, current) or in_use(gdir, current)
                    or git_operation(gdir) or git_operation(common.stdout.decode().strip())):
                continue
            try:
                out = managed_git(
                    GIT + ['--git-dir', common.stdout.decode().strip(), 'worktree', 'remove',
                           *(['--force'] if recovered else []), worktree],
                    timeout=600)
            except (OSError, subprocess.TimeoutExpired):
                # One worktree that cannot be removed never ends the run.
                out = None
            if out is None or out.returncode != 0 or os.path.lexists(worktree):
                log(event='worktree_kept', worktree=worktree, reason='git_worktree_remove_failed')
                continue
        freed += size
        log(event='worktree_removed', worktree=worktree, mib=size // MIB, dry_run=dry_run,
            **({'branch': done} if done else {}))
    return freed


def files_under(directory):
    """Every regular file under directory, never through a link."""
    found = []
    for current, dirs, files in os.walk(directory):
        dirs[:] = [d for d in dirs if not os.path.islink(os.path.join(current, d))]
        for name in files:
            path = os.path.join(current, name)
            try:
                st = os.lstat(path)
            except OSError:
                continue
            if stat.S_ISREG(st.st_mode):
                found.append((st.st_mtime, st.st_blocks * 512, path))
    return found


def unlink(path, dry_run):
    if dry_run:
        return True
    try:
        os.unlink(path)
        return True
    except OSError:
        return False


def discard(path, dry_run):
    """Deletes one directory or one file; returns bytes freed."""
    if is_real_dir(path):
        return remove(path, dry_run)
    try:
        size = os.lstat(path).st_blocks * 512
    except OSError:
        return 0
    return size if unlink(path, dry_run) else 0


def cap_cache(directory, cap_bytes, dry_run):
    """Removes the oldest files of a cache until it fits its cap."""
    entries = sorted(files_under(directory))
    total = sum(size for _, size, _ in entries)
    freed = 0
    for _, size, path in entries:
        if total - freed <= cap_bytes:
            break
        if unlink(path, dry_run):
            freed += size
    if not dry_run:
        for current, dirs, files in os.walk(directory, topdown=False):
            if current != directory and not dirs and not files:
                try:
                    os.rmdir(current)
                except OSError:
                    pass
    if freed:
        log(event='cache_capped', cache=directory, mib=freed // MIB,
            cap_mib=cap_bytes // MIB, dry_run=dry_run)
    return freed


def keep_newest(directory, count, dry_run):
    """Removes all but the newest count files directly in directory."""
    try:
        entries = [e for e in os.scandir(directory) if e.is_file(follow_symlinks=False)]
    except OSError:
        return 0
    entries.sort(key=lambda e: e.stat(follow_symlinks=False).st_mtime, reverse=True)
    freed = 0
    for entry in entries[count:]:
        size = entry.stat(follow_symlinks=False).st_blocks * 512
        if unlink(entry.path, dry_run):
            freed += size
            log(event='superseded_removed', path=entry.path, mib=size // MIB, dry_run=dry_run)
    return freed


COMMIT = re.compile(r'^[0-9a-f]{40}$')


def keep_checkouts(directory, count, protected, busy, dry_run):
    """Keeps count fleet-owned checkouts of homelab in directory.

    Each is named by its commit. The ones a --current link points at are kept
    first, then the most recently used others; a checkout a process runs in
    is never removed. A checkout made with `git worktree add` leaves an entry
    its repository prunes (`git worktree prune`) on the next sync.
    """
    try:
        entries = [e.path for e in os.scandir(directory)
                   if COMMIT.match(e.name) and e.is_dir(follow_symlinks=False)]
    except OSError:
        return 0
    if len(entries) <= count:
        return 0
    roots = busy()
    if roots is None:
        log(event='checkouts_kept', directory=directory, reason='processes_unlisted')
        return 0
    entries.sort(key=mtime, reverse=True)
    kept = [e for e in entries if os.path.realpath(e) in protected]
    freed = 0
    for path in entries:
        if path in kept:
            continue
        if len(kept) < count or in_use(path, roots):
            kept.append(path)
            continue
        got = remove(path, dry_run)
        log_file = path + '.setup.log'
        if os.path.isfile(log_file) and not os.path.islink(log_file):
            got += os.lstat(log_file).st_blocks * 512
            unlink(log_file, dry_run)
        freed += got
        log(event='checkout_removed', path=path, mib=got // MIB, dry_run=dry_run)
    return freed


# The versions bootstrap/native-t3.ts accepts, such as 0.1.19-nightly.20261228.6952
RELEASE = re.compile(r'(?<![\d.])\d+\.\d+\.\d+(?:-nightly\.\d{8}\.\d+)?(?!\d)')


def releases_in_use(records, proc, lsof=False):
    """Versions these files name, which start next, and those running programs
    come from. None when that cannot be told: then no release may go."""
    programs = running_programs(proc, lsof)
    if programs is None:
        return None
    texts = list(programs)
    for path in records:
        try:
            with open(path, encoding='utf-8', errors='replace') as file:
                texts.append(file.read())
        except FileNotFoundError:
            continue
        except OSError:
            return None
    return {version for text in texts for version in RELEASE.findall(text)}


def keep_releases(directory, count, needed, dry_run):
    """Keeps the count most recently installed T3 releases in directory, and
    every one in needed. All that is named after a version is one release: its
    folder, the archive it came from and what an interrupted installation left."""
    releases = {}
    try:
        for entry in os.scandir(directory):
            version = RELEASE.match(entry.name, len('t3-'))
            if entry.name.startswith('t3-') and version:
                releases.setdefault(version.group(), []).append(entry.path)
    except OSError:
        return 0
    newest = sorted(releases, key=lambda version: max(map(mtime, releases[version])), reverse=True)
    freed = 0
    for version in newest[count:]:
        if version in needed:
            continue
        got = sum(discard(path, dry_run) for path in releases[version])
        freed += got
        log(event='release_removed', directory=directory, version=version, mib=got // MIB, dry_run=dry_run)
    return freed


def latest_write(path):
    """The newest modification time of path and of everything under it."""
    if not is_real_dir(path):
        return mtime(path)
    return max([mtime(path)] + [stamp for stamp, _, _ in files_under(path)]
               + [mtime(current) for current, _, _ in os.walk(path)])


def expire_entries(directory, hours, busy, now, dry_run):
    """Removes entries of directory nothing was written in for hours."""
    try:
        entries = list(os.scandir(directory))
    except OSError:
        return 0
    if not entries:
        return 0
    roots = busy()
    if roots is None:
        log(event='expiry_skipped', directory=directory, reason='processes_unlisted')
        return 0
    freed = 0
    for entry in entries:
        if now - latest_write(entry.path) < hours * HOUR or in_use(entry.path, roots):
            continue
        if entry.is_dir(follow_symlinks=False):
            got = remove(entry.path, dry_run)
        else:
            got = entry.stat(follow_symlinks=False).st_blocks * 512
            if not unlink(entry.path, dry_run):
                got = 0
        freed += got
    if freed:
        log(event='expired', directory=directory, mib=freed // MIB, dry_run=dry_run)
    return freed


# Inventory is optional. It reads the size of every file of the agents, over a
# minute's work for millions of them, so it runs once a day. Keep the deadline
# well below the service timeout. src/disk-gc-report.ts has the same one.
INVENTORY_SECONDS = 900
INVENTORY_EVERY_SECONDS = 22 * 3600
INVENTORY_IO_FULL_PERCENT = 20


class InventoryDeferred(Exception):
    pass


def inventory_checkpoint(proc):
    deadline = time.monotonic() + INVENTORY_SECONDS
    next_sample = 0

    def check():
        nonlocal next_sample
        now = time.monotonic()
        if now >= deadline:
            raise InventoryDeferred('deadline')
        if proc is None or now < next_sample:
            return
        next_sample = now + 1
        try:
            for line in (Path(proc) / 'pressure/io').read_text().splitlines():
                if line.startswith('full '):
                    fields = dict(field.split('=', 1) for field in line.split()[1:])
                    if float(fields['avg10']) >= INVENTORY_IO_FULL_PERCENT:
                        raise InventoryDeferred('io-pressure')
                    break
        except (OSError, ValueError, KeyError):
            pass  # The monotonic budget also applies without PSI.

    return check


def footprint(paths, check, depth=None):
    """Measure allocated blocks, charging each hardlink its share, and find the
    largest of the directories `depth` levels below."""
    total = linked = charged = 0
    largest = (0, None)

    def visit(path, level):
        nonlocal total, linked, charged, largest
        before = charged
        check()
        try:
            with os.scandir(path) as entries:
                for entry in entries:
                    check()
                    try:
                        metadata = entry.stat(follow_symlinks=False)
                    except FileNotFoundError:
                        continue
                    if stat.S_ISDIR(metadata.st_mode):
                        visit(entry.path, level + 1)
                    elif stat.S_ISREG(metadata.st_mode):
                        size = metadata.st_blocks * 512
                        total += size
                        charged += size / max(1, metadata.st_nlink)
                        if metadata.st_nlink > 1:
                            linked += size
        except FileNotFoundError:
            pass  # A build may remove a path during inventory.
        if level == depth and charged - before > largest[0]:
            largest = charged - before, path

    for top in paths:
        check()
        if is_real_dir(top):
            visit(top, 0)
    return total, linked, int(charged), largest


# Package stores installs link from instead of copying (mise.toml [env]).
LINKED_STORES = ('pnpm', 'bun')


def measure(home, worktree_roots, check):
    """What the worktrees, the package stores and the tool installs take on
    disk, the largest worktree and its share of its disk, the share of the
    worktrees' and stores' bytes that is hardlinked, and whether every store
    is on the filesystem of every worktree root: hardlinks cannot cross
    filesystems. A worktree's name says what somebody works on, so it stays
    out of the report."""
    worktrees = [os.path.join(home, root) for root in worktree_roots]
    stores = [path for name in LINKED_STORES for path in store_paths(home, name)]
    tools = [os.path.join(home, '.local', 'share', 'mise', 'installs')]
    # A worktree is <root>/<project>/<worktree>.
    worktree_total, worktree_linked, worktree_bytes, (largest, name) = footprint(worktrees, check, depth=2)
    store_total, store_linked, store_bytes, _ = footprint(stores, check)
    _, _, tool_bytes, _ = footprint(tools, check)
    share = 0
    if name:
        disk = os.statvfs(Path(name).parents[1])
        share = round(100 * largest / max(1, disk.f_blocks * disk.f_frsize))
    total = worktree_total + store_total
    devices = {}
    for path in worktrees + stores:
        check()
        try:
            devices[path] = os.stat(path).st_dev
        except OSError:
            continue
    present_roots = [devices[p] for p in worktrees if p in devices]
    present_stores = [devices[p] for p in stores if p in devices]
    same = None
    if present_roots and present_stores:
        same = len(set(present_roots + present_stores)) == 1
    return {
        'worktreesMiB': worktree_bytes // MIB,
        'largestWorktreeMiB': int(largest) // MIB,
        'largestWorktreePercent': share,
        'storesMiB': store_bytes // MIB,
        'toolsMiB': tool_bytes // MIB,
        'hardlinkedPercent': round((worktree_linked + store_linked) * 100 / total) if total else 0,
        'sameFilesystem': same,
    }


def write_report(path, report):
    """Replaces the report in one step: a reader never sees half of it."""
    directory = os.path.dirname(path) or '.'
    os.makedirs(directory, exist_ok=True)
    temporary = path + '.tmp'
    with open(temporary, 'w') as out:
        json.dump(report, out, sort_keys=True)
    os.chmod(temporary, 0o644)
    os.replace(temporary, path)


def last_inventory(path):
    """What an earlier run measured, from the report it left, and when."""
    try:
        last = json.loads(Path(path).read_text())
        if last['inventory']['status'] == 'complete':
            return {key: last[key] for key in (
                'worktreesMiB', 'largestWorktreeMiB', 'largestWorktreePercent', 'storesMiB', 'toolsMiB',
                'hardlinkedPercent', 'sameFilesystem', 'inventory')}, int(last['inventory']['finished'])
    except (OSError, ValueError, KeyError, TypeError):
        pass  # No report yet, or one of an earlier release.
    return None, 0


def report_collection(path, outcome, home, roots, proc):
    started = int(time.time())
    last, counted = last_inventory(path)
    if last and 0 <= started - counted < INVENTORY_EVERY_SECONDS:
        write_report(path, {**outcome, **last})
        return
    inventory = {'status': 'pending', 'started': started}
    write_report(path, {**outcome, 'inventory': inventory})
    check = inventory_checkpoint(proc)
    measured = {}
    try:
        check()
        measured = measure(home, roots, check)
        check()
    except InventoryDeferred as error:
        inventory.update(status='deferred', reason=str(error))
        measured = {}
    except OSError:
        inventory.update(status='deferred', reason='unavailable')
        measured = {}
    else:
        inventory.update(status='complete')
    inventory['finished'] = int(time.time())
    # The next run tries again. Until one succeeds, the old numbers say more.
    write_report(path, {**outcome, **(last if last and not measured else {**measured, 'inventory': inventory})})


def pair(text, kind):
    name, _, value = text.rpartition('=')
    if not name:
        raise argparse.ArgumentTypeError(f'expected DIR={kind}')
    return name, int(value)


def command(argv, dry_run, name, **detail):
    if shutil.which(argv[0]) is None:
        return
    if dry_run:
        log(event='would_run', step=name, **detail)
        return
    try:
        out = subprocess.run(argv, capture_output=True, timeout=1800)
        log(event='ran', step=name, ok=out.returncode == 0, **detail)
    except (OSError, subprocess.TimeoutExpired) as exc:
        log(event='ran', step=name, ok=False, error=type(exc).__name__, **detail)


def cache_children(directory, cap, excluded, pressure, idle, now, dry_run):
    """Remove whole cache entries; keep protected stores for their own managers."""
    if not is_real_dir(directory):
        return 0
    entries = []
    for entry in os.scandir(directory):
        if entry.name in excluded or not entry.is_dir(follow_symlinks=False):
            continue
        files = files_under(entry.path)
        latest = max([mtime(entry.path)] + [stamp for stamp, _, _ in files])
        entries.append((latest, sum(size for _, size, _ in files), entry.path))
    total = sum(size for _, size, _ in entries)
    freed = 0
    for latest, size, path in sorted(entries):
        if total - freed <= cap and not (pressure and now - latest >= idle):
            break
        freed += remove(path, dry_run)
    return freed


# Each store with the tool that empties it and how. Without the tool's name,
# `mise exec` would install every tool of the configuration first.
STORES = {
    'pnpm': ('.local/share/pnpm/store', 'pnpm', ['pnpm', 'store', 'prune']),
    'npm': ('.npm/_cacache', 'node', ['npm', 'cache', 'clean', '--force']),
    'bun': ('.bun/install/cache', 'bun', ['bun', 'pm', 'cache', 'rm']),
    'uv': ('.cache/uv', 'uv', ['uv', 'cache', 'prune']),
}


def store_paths(home, name):
    yield os.path.join(home, STORES[name][0])
    if name == 'pnpm' and sys.platform == 'darwin':
        legacy = os.path.join(home, 'Library', 'pnpm', 'store')
        if os.path.realpath(legacy) == os.path.join(os.path.realpath(home), 'Library', 'pnpm', 'store'):
            yield legacy


def package_operation_active():
    """Skip collection while a package manager is installing, linking or pruning."""
    try:
        rows = subprocess.run(['ps', '-A', '-o', 'args='], capture_output=True,
                              text=True, timeout=10, check=True).stdout.splitlines()
    except (OSError, subprocess.SubprocessError, UnicodeError):
        return True
    return any(re.search(r'^\s*(?:\S*/)?(?:(?:node(?:-MainThread)?|bun)\s+(?:\S*/)?)?(?:pnpm|npm(?:-cli)?|yarn|bun)(?:\.c?js)?(?:\s+(?:install|add|i|ci|update|upgrade|remove|prune|store)(?:\s|$)|\s*$)', row)
               for row in rows)


def pnpm_stores(args, home, root, prune):
    """Ask each installed CLI which store it manages. Never remove store files ourselves."""
    generations = {entry.name: 'below-cap' for entry in os.scandir(root)
                   if re.fullmatch(r'v[0-9]+', entry.name) and entry.is_dir(follow_symlinks=False)}
    if not prune or not generations:
        return generations
    if package_operation_active():
        return dict.fromkeys(generations, 'busy')
    generations = dict.fromkeys(generations, 'unsupported')
    candidates = [[args.mise, 'exec', 'pnpm', '--', 'pnpm']] if args.mise else []
    for folder in sorted(Path(home, '.local/share/mise/installs/pnpm').glob('*')):
        if not folder.is_symlink() and re.fullmatch(r'[0-9]+(?:\.[0-9]+){2}', folder.name):
            candidates.extend([[str(exe)] for exe in [folder / 'pnpm', folder / 'bin/pnpm']
                               if exe.is_file()])
    for pattern in ('.local/share/pnpm/.tools/pnpm/*/bin/pnpm',
                    '.local/share/pnpm/.tools/pnpm/*/node_modules/pnpm/bin/pnpm.cjs',
                    '.cache/node/corepack/v1/pnpm/*/bin/pnpm.cjs'):
        candidates.extend([[str(exe)] for exe in sorted(Path(home).glob(pattern))
                           if exe.is_file() and os.access(exe, os.X_OK)])
    env = {**os.environ, 'npm_config_store_dir': root, 'pnpm_config_store_dir': root,
           'npm_config_manage_package_manager_versions': 'false'}
    for cli in candidates:
        try:
            cmd = cli + ['--store-dir', root, 'store']
            reply = subprocess.run(cmd + ['path'], env=env, cwd=home, capture_output=True,
                                   text=True, timeout=30, check=True).stdout.strip()
            generation = os.path.basename(reply)
            if (generation not in generations or generations[generation] != 'unsupported'
                    or reply != os.path.join(root, generation)):
                continue
            if args.dry_run:
                generations[generation] = 'would-prune'
            else:
                result = subprocess.run(cmd + ['prune'], env=env, cwd=home,
                                        capture_output=True, timeout=1800)
                generations[generation] = 'pruned' if result.returncode == 0 else 'failed'
        except (OSError, subprocess.SubprocessError, UnicodeError):
            continue
    return generations


def collect_staging(root, busy, cutoff, dry_run):
    """Bun names extracted tarballs .<nonce>-<counter>.<unscoped package basename>.
    Accept only complete matching package layouts with no mounted, linked,
    foreign, active or recent entry. All inspection is descriptor-relative."""
    if busy is None or os.getuid() == 0 or package_operation_active():
        return 0
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    freed = 0
    # A bind mount can point elsewhere on the same device. A nested mount
    # excludes the entire candidate, even when its root is user-owned.
    try:
        with open('/proc/self/mountinfo', encoding='utf-8', errors='surrogateescape') as mounts:
            prefix = os.path.realpath(root) + '/'
            mounted = set()
            for line in mounts:
                mount = re.sub(r'\\([0-7]{3})', lambda m: chr(int(m[1], 8)), line.split()[4])
                if mount.startswith(prefix):
                    mounted.add(mount[len(prefix):].split('/', 1)[0])
    except (OSError, IndexError):
        return 0
    with os.scandir(root) as entries:
        names = [entry.name for entry in entries if entry.is_dir(follow_symlinks=False) and entry.name not in mounted]
    parent = os.open(root, flags)
    try:
        for name in names:
            match = re.fullmatch(r'\.[a-fA-F0-9]{1,16}-[a-fA-F0-9]{1,16}\.([a-zA-Z0-9_.-]{1,32})', name)
            if not match or any(p == name or p.startswith(name + '/') for p in busy):
                continue
            try:
                fd = os.open(name, flags, dir_fd=parent)
                try:
                    size = staging_size(fd, match[1], cutoff)
                    if size is None or not os.path.samestat(os.fstat(fd), os.stat(name, dir_fd=parent, follow_symlinks=False)):
                        continue
                    if not dry_run:
                        shutil.rmtree(name, dir_fd=parent)
                    freed += size
                finally:
                    os.close(fd)
            except (OSError, ValueError, UnicodeError):
                continue
    finally:
        os.close(parent)
    return freed


def staging_size(fd, basename, cutoff):
    top = os.fstat(fd)
    uid = os.getuid()
    if top.st_uid != uid or top.st_mtime >= cutoff:
        return None
    size = 0
    executable = False
    def unreadable(error):
        raise error
    for _, dirs, files, directory in os.fwalk('.', dir_fd=fd, onerror=unreadable):
        for name in dirs + files:
            info = os.stat(name, dir_fd=directory, follow_symlinks=False)
            if (info.st_dev != top.st_dev or info.st_uid != uid or info.st_mtime >= cutoff
                    or name in ('.git', 'node_modules') or stat.S_ISLNK(info.st_mode)):
                return None
            if stat.S_ISREG(info.st_mode):
                if info.st_atime >= cutoff or info.st_nlink != 1:
                    return None
                if info.st_mode & 0o111 and not executable:
                    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_NOATIME
                    binary = os.open(name, flags, dir_fd=directory)
                    with os.fdopen(binary, 'rb') as stream:
                        executable = os.path.samestat(info, os.fstat(binary)) and stream.read(4) == b'\x7fELF'
                size += info.st_blocks * 512
            elif not stat.S_ISDIR(info.st_mode):
                return None
    if not executable:
        return None
    manifest = os.open('package.json', os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
    with os.fdopen(manifest, 'rb') as stream:
        if not stat.S_ISREG(os.fstat(manifest).st_mode):
            return None
        content = stream.read(262145)
    if len(content) > 262144:
        return None
    value = json.loads(content)
    if not isinstance(value, dict) or not isinstance(value.get('version'), str):
        return None
    package = value.get('name')
    if isinstance(package, str) and package.rsplit('/', 1)[-1][:32] == basename:
        return size
    return None


# Their pruning command empties the whole store, so the next install in every
# worktree downloads its packages again.
EMPTIED_STORES = ('bun', 'npm')


def prune_stores(args, home, pressure, short):
    """Prune the stores over their cap, and under pressure the others too. A
    store its command empties goes under its cap only when the disk is short
    of space or inodes, never for being above the target use alone."""
    generations = {}
    freed = 0
    for name, cap in args.store_cap:
        for path in store_paths(home, name):
            if not is_real_dir(path):
                continue
            before = size_of(path)
            if name == 'pnpm':
                states = pnpm_stores(args, home, path, pressure or before > cap * MIB)
                # Keep existing keys for the default store when generations overlap.
                prefix = 'Library/pnpm/store/' if path.endswith('/Library/pnpm/store') else ''
                generations.update({prefix + version: state for version, state in states.items()})
            elif (short if name in EMPTIED_STORES else pressure) or before > cap * MIB:
                _, tool, argv = STORES[name]
                command([args.mise, 'exec', tool, '--'] + argv, args.dry_run, name + '_store')
            else:
                continue
            freed += max(0, before - size_of(path))
    return freed, generations


def open_temp_paths(alias, proc, host_path='/var/tmp'):
    """Inspect host processes before dropping privileges. The private mount
    namespace may give a file a different name in the collector and its user."""
    paths = set()

    def record(path):
        for root in (host_path, alias):
            if path.startswith(root + '/'):
                paths.add(path[len(root) + 1:])

    try:
        for process in os.scandir(proc):
            if not process.name.isdigit():
                continue
            try:
                record(os.readlink(process.path + '/cwd'))
                for fd in os.scandir(process.path + '/fd'):
                    try:
                        record(os.readlink(fd.path))
                    except FileNotFoundError:
                        continue
                with open(process.path + '/maps', 'rb') as maps:
                    for line in maps:
                        fields = line.rstrip(b'\n').split(None, 5)
                        if len(fields) == 6:
                            record(os.fsdecode(fields[5]))
            except (FileNotFoundError, ProcessLookupError):
                continue
    except OSError:
        return None
    return sorted(paths)


def collect_temp_files(root, busy, cutoff, dry_run):
    """Only the worker user unlinks files. Walk relative to directory descriptors
    without following symlinks, including when a directory is replaced mid-walk."""
    if busy is None:
        return 0
    uid = os.getuid()
    if uid == 0:
        raise ValueError('host temporary files must be collected as the worker user')
    names = {f'jest_{base36(uid)}',
             'node-compile-cache', 'metro-cache', f'tsx-{uid}'}
    protected = set(busy)
    freed = 0
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    for name in sorted(names - protected):
        try:
            top = os.open(os.path.join(root, name), flags)
        except OSError:
            continue
        try:
            info = os.fstat(top)
            if info.st_uid != uid:
                continue
            for directory, dirs, files, fd in os.fwalk('.', dir_fd=top):
                prefix = os.path.normpath(os.path.join(name, directory))
                current = os.fstat(fd)
                if current.st_dev != info.st_dev or current.st_uid != uid or prefix in protected:
                    dirs.clear()
                    continue
                for entry in files:
                    if prefix + '/' + entry in protected:
                        continue
                    try:
                        item = os.stat(entry, dir_fd=fd, follow_symlinks=False)
                        if (stat.S_ISREG(item.st_mode) and item.st_uid == uid
                                and max(item.st_atime, item.st_mtime) < cutoff):
                            if not dry_run:
                                os.unlink(entry, dir_fd=fd)
                            if item.st_nlink == 1:
                                freed += item.st_blocks * 512
                    except OSError:
                        continue
        finally:
            os.close(top)
    return freed


def scratch_candidates(root, patterns, uid):
    """Relative paths under root that match a --scratch pattern segment by
    segment ({uid} is the worker's uid). Every level is a real directory the
    worker owns: never a link, never another user's directory."""
    found = []
    for pattern in patterns:
        level = ['']
        for segment in pattern.replace('{uid}', str(uid)).split('/'):
            deeper = []
            for parent in level:
                try:
                    with os.scandir(os.path.join(root, parent) if parent else root) as entries:
                        for entry in entries:
                            if (fnmatch.fnmatchcase(entry.name, segment)
                                    and entry.is_dir(follow_symlinks=False)
                                    and entry.stat(follow_symlinks=False).st_uid == uid):
                                deeper.append(os.path.join(parent, entry.name) if parent else entry.name)
                except OSError:
                    continue
            level = deeper
        found.extend(level)
    return sorted(set(found))


def stale_bytes(fd, cutoff):
    """Refuse incomplete walks, nested checkouts, mounts and foreign entries."""
    top = os.fstat(fd)
    size = 0

    def failed(error):
        raise error

    for _, dirs, files, current in os.fwalk('.', dir_fd=fd, onerror=failed):
        info = os.fstat(current)
        if (info.st_dev != top.st_dev or info.st_uid != top.st_uid or info.st_mtime >= cutoff
                or '.git' in dirs or '.git' in files):
            return None
        for name in dirs + files:
            item = os.stat(name, dir_fd=current, follow_symlinks=False)
            if item.st_uid != top.st_uid or item.st_dev != top.st_dev or item.st_mtime >= cutoff:
                return None
            if item.st_nlink == 1 and not stat.S_ISDIR(item.st_mode):
                size += item.st_blocks * 512
    return size


def collect_scratch(root, busy, cutoff, patterns, dry_run, entries=None, validate=None):
    """Removes whole agent scratch directories (--scratch PATTERN) nothing has
    changed since cutoff and no process uses: a verification run or an agent
    session's scratchpad. Only the worker user removes them."""
    if busy is None or not patterns:
        return 0
    uid = os.getuid()
    if uid == 0:
        raise ValueError('agent scratch must be collected as the worker user')
    freed = 0
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    for relative in scratch_candidates(root, patterns, uid) if entries is None else entries:
        if any(p == relative or p.startswith(relative + "/") for p in busy):
            continue
        parent_path, name = os.path.split(os.path.join(root, relative))
        try:
            parent = os.open(parent_path, flags)
        except OSError:
            continue
        try:
            fd = os.open(name, flags, dir_fd=parent)
            try:
                info = os.fstat(fd)
                if info.st_uid != uid or info.st_dev != os.fstat(parent).st_dev:
                    continue
                if validate and not validate(fd):
                    continue
                size = stale_bytes(fd, cutoff)
                if size is None:
                    continue
                if not os.path.samestat(os.fstat(fd), os.stat(name, dir_fd=parent, follow_symlinks=False)):
                    continue
            finally:
                os.close(fd)
            if not dry_run:
                shutil.rmtree(name, dir_fd=parent)
            freed += size
            if entries is None:
                log(event='scratch_expired', mib=size // MIB, dry_run=dry_run)
        except (OSError, ValueError):
            continue
        finally:
            os.close(parent)
    return freed


def base36(value):
    """Jest names the user's cache with the uid encoded in base 36."""
    digits = '0123456789abcdefghijklmnopqrstuvwxyz'
    result = ''
    while value:
        value, digit = divmod(value, 36)
        result = digits[digit] + result
    return result or '0'


def open_files(proc, lsof=False):
    """Fail closed when the process/open-file inventory is incomplete."""
    if lsof:
        try:
            out = subprocess.run(['lsof', '-n', '-w', '-F', 'n'], capture_output=True, timeout=300)
            if out.returncode != 0:
                return None
            return {os.path.realpath(line[1:]) for line in out.stdout.decode().splitlines() if line.startswith('n/')}
        except (OSError, subprocess.TimeoutExpired, UnicodeError):
            return None
    opened = set()
    try:
        for pid in os.listdir(proc):
            if not pid.isdigit():
                continue
            try:
                for fd in os.scandir(os.path.join(proc, pid, 'fd')):
                    try:
                        opened.add(os.path.realpath(os.readlink(fd.path)))
                    except FileNotFoundError:
                        continue
                with open(os.path.join(proc, pid, 'maps'), 'rb') as maps:
                    for line in maps:
                        fields = line.rstrip(b'\n').split(None, 5)
                        if len(fields) == 6 and b'/tmp_pack_' in fields[5]:
                            opened.add(os.fsdecode(fields[5]))
            except (FileNotFoundError, ProcessLookupError):
                continue
    except OSError:
        return None
    return opened


def expire_packs(common, opened, cutoff, dry, limit=None, uid=None):
    """An ordinary reader of a finished pack needn't pin abandoned downloads."""
    directory = common / 'objects/pack'
    inventory = opened if uid is not None else None
    if (not directory.is_dir() or directory.resolve() != directory
            or git_operation(common, pack_inventory=inventory)):
        return 0, 0
    if any(path.startswith(str(directory / 'tmp_pack_')) for path in opened):
        return 0, 0
    count = size = 0
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        owner = os.fstat(fd).st_uid
        if uid is not None and owner != uid:
            return 0, 0
        with os.scandir(fd) as entries:
            for entry in entries:
                if limit is not None and count >= limit:
                    break
                if not re.fullmatch(r'tmp_pack_[a-zA-Z0-9]+', entry.name):
                    continue
                info = entry.stat(follow_symlinks=False)
                if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != owner
                        or info.st_mtime >= cutoff or git_operation(common, pack_inventory=inventory)):
                    continue
                current = os.stat(entry.name, dir_fd=fd, follow_symlinks=False)
                if not os.path.samestat(info, current) or current.st_mtime_ns != info.st_mtime_ns:
                    continue
                if not dry:
                    os.unlink(entry.name, dir_fd=fd)
                size += info.st_blocks * 512
                count += 1
    finally:
        os.close(fd)
    return count, size


def repositories(checkouts):
    """The Git directory each repository keeps for all its worktrees."""
    found = {git_line(checkout, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
             for checkout in checkouts}
    return [Path(common) for common in sorted(filter(None, found)) if is_real_dir(common)]


def boot_time(proc):
    """When this machine started, or None where /proc does not say."""
    try:
        with open(os.path.join(proc, 'stat')) as lines:
            return next((int(line.split()[1]) for line in lines if line.startswith('btime ')), None)
    except OSError:
        return None


def remove_abandoned_locks(commons, booted, dry_run):
    """Git's locks from before the boot. Git makes the file to take the lock,
    so nothing that runs now can hold one of those."""
    for admin in (admin for common in commons for admin in (common, *common.glob('worktrees/*'))):
        for path in (path for name in GIT_LOCKS for path in admin.glob(name)):
            try:
                info = path.lstat()
            except OSError:
                continue  # A command that runs now has just let go of it.
            if stat.S_ISREG(info.st_mode) and info.st_mtime < booted:
                unlink(path, dry_run)
                log(event='git_lock_removed', lock=str(path), dry_run=dry_run)


def collect_git_temps(commons, opened, cutoff, dry_run):
    """Only stale, unopened regular tmp_pack files in real Git object stores.

    A repository with an open temporary pack or a Git lock is active: keep
    all its packs. Never follow a symlink or touch completed packs/metadata.
    """
    if opened is None:
        log(event='git_temp_unobserved')
        return 0
    freed = 0
    for common in commons:
        try:
            _, size = expire_packs(common, opened, cutoff, dry_run)
            freed += size
        except OSError:
            log(event='git_temp_unobserved')
    return freed


def main(argv):
    parser = argparse.ArgumentParser()
    parser.add_argument('--home', required=True)
    parser.add_argument('--worker-grace-minutes', type=int)
    parser.add_argument('--git-temp-hours', type=float)
    parser.add_argument('--fetch-max-mib', type=int)
    parser.add_argument('--path', action='append', default=[])
    parser.add_argument('--idle-days', type=float, default=7)
    parser.add_argument('--pressure-mib', type=int, default=15360)
    parser.add_argument('--target-used-percent', type=int, choices=range(1, 100))
    parser.add_argument('--pressure-percent', type=float, default=0)
    parser.add_argument('--pressure-inode-percent', type=float, default=0)
    parser.add_argument('--pressure-idle-hours', type=float, default=12)
    parser.add_argument('--docker-age-hours', type=int, default=168)
    parser.add_argument('--pressure-docker-age-hours', type=int, default=24)
    # A worker without containers (fleet.json features.containers) has no
    # Docker to prune.
    parser.add_argument('--docker-cap-percent', type=float)
    parser.add_argument('--home-cache-mib', type=int)
    parser.add_argument('--cache-root', action='append', default=[])
    parser.add_argument('--exclude-cache', action='append', default=[])
    parser.add_argument('--store-cap', action='append', default=[], type=lambda text: pair(text, 'MIB'))
    parser.add_argument('--host-var-tmp')
    parser.add_argument('--host-tmp')
    parser.add_argument('--scratch', action='append', default=[])
    parser.add_argument('--scratch-hours', type=float, default=24)
    parser.add_argument('--mise-cache-mib', type=int)
    parser.add_argument('--user-caches-only', action='store_true')
    parser.add_argument('--no-docker', action='store_true')
    parser.add_argument('--pressure-cache', action='append', default=[])
    parser.add_argument('--worktree-root', action='append', default=[])
    parser.add_argument('--worktree-idle-days', type=float, default=30)
    parser.add_argument('--disposable', action='store_true')
    parser.add_argument('--recovery-node', default=socket.gethostname().split('.')[0])
    parser.add_argument('--cache-cap', action='append', default=[],
                        type=lambda text: pair(text, 'MIB'))
    parser.add_argument('--keep-newest', action='append', default=[],
                        type=lambda text: pair(text, 'N'))
    parser.add_argument('--keep-checkouts', action='append', default=[],
                        type=lambda text: pair(text, 'N'))
    parser.add_argument('--current', action='append', default=[])
    parser.add_argument('--keep-releases', action='append', default=[],
                        type=lambda text: pair(text, 'N'))
    parser.add_argument('--release-named-in', action='append', default=[])
    parser.add_argument('--expire', action='append', default=[],
                        type=lambda text: pair(text, 'HOURS'))
    parser.add_argument('--mise')
    parser.add_argument('--user')
    parser.add_argument('--report')
    parser.add_argument('--max-depth', type=int, default=4)
    parser.add_argument('--proc', default='/proc')
    parser.add_argument('--lsof', action='store_true')
    parser.add_argument('--home-only', action='store_true')
    parser.add_argument('--dry-run', action='store_true')
    args = parser.parse_args(argv)
    home = os.path.realpath(args.home)
    paths = args.path or ['/', home]
    now = time.time()
    before = {p: free_bytes(p) for p in paths}
    short = under_pressure(paths, args.pressure_mib * MIB,
                           args.pressure_inode_percent, args.pressure_percent)
    pressure = short
    target = args.target_used_percent
    initial_used = max(used_percent(p) for p in paths) if target else None
    if target and initial_used > target:
        pressure = True
    # Pressure only ever shortens a limit: a disposable fleet's is shorter
    # than the pressure one already.
    idle = args.idle_days * 24 * HOUR
    if pressure:
        idle = min(idle, args.pressure_idle_hours * HOUR)
    docker_age = args.pressure_docker_age_hours if pressure else args.docker_age_hours
    log(event='started', pressure=pressure, idle_hours=idle / HOUR,
        docker_age_hours=docker_age, dry_run=args.dry_run, disposable=args.disposable,
        free_mib={p: v // MIB for p, v in before.items()})
    cache_roots = args.cache_root or ['.cache']

    def busy():
        if not args.worker_grace_minutes:
            return busy_roots(args.proc, args.lsof)
        references = open_temp_paths(home, args.proc, home)
        if references is None:
            return None
        roots = {os.path.join(home, item) for item in references}
        # Query the user-owned database as the worker user. Unknown protects
        # every managed checkout, even on a disposable worker.
        root = os.path.join(home, '.t3/worktrees')
        try:
            command_line = [sys.executable, '-I', '-B', '/usr/local/lib/personal-fleet-worktree-reaper.py',
                            '--list-settled', '--home', home, '--grace-minutes', str(args.worker_grace_minutes)]
            settled = json.loads(subprocess.check_output(as_user(command_line, args.user, home), timeout=10,
                                                         stderr=subprocess.DEVNULL))
        except (OSError, ValueError, subprocess.SubprocessError):
            settled = []
        roots.update(set(linked_worktrees(root)) - set(settled))
        return roots

    if args.user_caches_only:
        temporary = staging = 0
        inspected = json.load(sys.stdin) if args.host_var_tmp or args.host_tmp else {}
        if args.host_tmp:
            staging = collect_staging(args.host_tmp, inspected.get('tmp'), now - idle, args.dry_run)
        if args.host_var_tmp:
            opened = inspected.get('var_tmp')
            staging += collect_staging(args.host_var_tmp, opened, now - idle, args.dry_run)
            temporary = collect_temp_files(args.host_var_tmp, opened,
                                           now - idle, args.dry_run)
            # At least an hour, whatever the policy says: never a fresh write.
            temporary += collect_scratch(args.host_var_tmp, opened,
                                         now - max(args.scratch_hours, 1) * HOUR,
                                         args.scratch, args.dry_run)
        caches = sum(cache_children(os.path.join(home, root), args.home_cache_mib * MIB,
                                    args.exclude_cache, pressure, idle, now, args.dry_run)
                     for root in cache_roots)
        stores, generations = prune_stores(args, home, pressure, short)
        mise_bytes = 0
        if args.mise_cache_mib is not None:
            directory = os.path.join(home, '.cache', 'mise')
            before_cache = size_of(directory)
            if before_cache > args.mise_cache_mib * MIB or pressure:
                command(['env', f'MISE_CACHE_PRUNE_AGE={int(idle)}s', args.mise,
                         'cache', 'prune'], args.dry_run, 'mise_cache')
                mise_bytes = max(0, before_cache - size_of(directory))
        log(pnpm_generations=generations, staging_bytes=staging, cache_bytes=caches, store_bytes=stores, temporary_bytes=temporary,
            mise_cache_bytes=mise_bytes)
        return
    categories = {}
    if args.git_temp_hours is not None:
        checkouts = find_checkouts(home, args.max_depth)
        for root in args.worktree_root:
            checkouts.extend(linked_worktrees(os.path.join(home, root)))
        for root, _ in args.keep_checkouts:
            checkouts.extend(find_checkouts(os.path.join(home, root), args.max_depth))
        for current in args.current:
            checkouts.extend(find_checkouts(os.path.realpath(os.path.join(home, current)), args.max_depth))
        commons = repositories(checkouts)
        booted = boot_time(args.proc)
        if booted:
            remove_abandoned_locks(commons, booted, args.dry_run)
        categories['git_temps'] = collect_git_temps(commons, open_files(args.proc, args.lsof),
                                                    now - args.git_temp_hours * HOUR, args.dry_run)
    generations = {}
    freed = collect_checkouts(home, idle, args.max_depth, busy, now, args.dry_run)
    categories['checkouts'] = freed
    reclaimed = 0
    if pressure:
        for cache in args.pressure_cache:
            reclaimed += collect_cache(os.path.join(home, cache), idle, now, args.dry_run)
    categories['pressure_caches'] = reclaimed
    reclaimed = 0
    for root in args.worktree_root:
        reclaimed += collect_worktrees(os.path.join(home, root),
                                       min(idle, args.worktree_idle_days * 24 * HOUR)
                                       if pressure else args.worktree_idle_days * 24 * HOUR,
                                       busy, now, args.dry_run, args.disposable,
                                       args.recovery_node, args.user, home, args.pressure_mib * MIB, args.fetch_max_mib)
    categories['worktrees'] = reclaimed
    reclaimed = 0
    protected = {os.path.realpath(os.path.join(home, link)) for link in args.current}
    for directory, count in args.keep_checkouts:
        reclaimed += keep_checkouts(os.path.join(home, directory), count, protected,
                                    busy, args.dry_run)
    categories['fleet_checkouts'] = reclaimed
    reclaimed = 0
    if args.keep_releases:
        needed = releases_in_use([os.path.join(home, name) for name in args.release_named_in],
                                 args.proc, args.lsof)
        if needed is None:
            log(event='releases_kept', reason='use_unknown')
        else:
            for directory, count in args.keep_releases:
                reclaimed += keep_releases(os.path.join(home, directory), count, needed, args.dry_run)
    categories['releases'] = reclaimed
    reclaimed = 0
    for directory, hours in args.expire:
        reclaimed += expire_entries(os.path.join(home, directory), hours, busy, now,
                                    args.dry_run)
    categories['expired'] = reclaimed
    reclaimed = 0
    for cache, cap_mib in args.cache_cap:
        reclaimed += cap_cache(os.path.join(home, cache), cap_mib * MIB, args.dry_run)
    for directory, count in args.keep_newest:
        reclaimed += keep_newest(os.path.join(home, directory), count, args.dry_run)
    categories['limited_caches'] = reclaimed
    if args.home_cache_mib is not None:
        # Only the development user removes cache entries or runs package tools.
        argv = [sys.executable, '-I', '-B', __file__, *sys.argv[1:], '--user-caches-only']
        if args.user:
            argv = ['runuser', '-u', args.user, '--', 'env', f'HOME={home}'] + argv
        opened = open_temp_paths(args.host_var_tmp, args.proc) if args.host_var_tmp else None
        if args.host_var_tmp and opened is None:
            log(event='host_temp_inspection_failed')
        try:
            out = subprocess.run(argv, cwd=home, input=json.dumps({'var_tmp': opened, 'tmp': open_temp_paths(args.host_tmp, args.proc, '/tmp') if args.host_tmp else None}).encode(),
                                 capture_output=True, timeout=3600)
            evidence = json.loads(out.stdout.splitlines()[-1]) if out.returncode == 0 else None
        except (OSError, subprocess.TimeoutExpired, ValueError, IndexError):
            # The caches wait for the next run; what follows still runs.
            evidence = None
        if isinstance(evidence, dict):
            generations = evidence['pnpm_generations']
            categories.update(package_staging=evidence['staging_bytes'], cache=evidence['cache_bytes'], stores=evidence['store_bytes'],
                              host_temp=evidence['temporary_bytes'], mise_cache=evidence['mise_cache_bytes'])
        else:
            log(event='user_cache_cleanup_failed')
    if args.mise:
        # An unused mise version may still be the only copy of a retired harness.
        prune = [args.mise, 'prune', '--configs', '--yes']
        if args.user:
            # The service has a /tmp and /var/tmp of its own. Seen from there every
            # project below the machine's is gone, and mise would stop trusting it.
            prune = ['nsenter', '--target', '1', '--mount', '--',
                     'runuser', '-u', args.user, '--', 'env', f'HOME={home}'] + prune
        command(prune, args.dry_run, 'mise_prune')
    if not args.home_only and not args.no_docker:
        before_docker = free_bytes('/')
        # A disposable node prunes everything no container uses on every run.
        unaged = pressure or args.disposable
        age_filter = [] if unaged else ['--filter', f'until={docker_age}h']
        until = None if unaged else docker_age
        command(['docker', 'image', 'prune', '--all', '--force', *age_filter],
                args.dry_run, 'docker_images', until_hours=until)
        if unaged or args.docker_cap_percent is None:
            build_limit = age_filter
        else:
            disk = os.statvfs('/')
            cap_mib = max(1, int(disk.f_blocks * disk.f_frsize * args.docker_cap_percent / 100 / MIB))
            build_limit = ['--keep-storage', f'{cap_mib}MB']
        command(['docker', 'builder', 'prune', '--all', '--force', *build_limit],
                args.dry_run, 'docker_build_cache',
                until_hours=until if build_limit == age_filter else None)
        if pressure:
            command(['docker', 'volume', 'prune', '--force'], args.dry_run, 'docker_anonymous_volumes')
        categories['docker'] = max(0, free_bytes('/') - before_docker)
    if not args.home_only:
        before_apt = free_bytes('/')
        command(['apt-get', 'clean'], args.dry_run, 'apt_cache')
        categories['apt'] = max(0, free_bytes('/') - before_apt)

    after = {p: free_bytes(p) for p in paths}
    categories_mib = {k: v // MIB for k, v in categories.items()}
    reclaimed_mib = sum(categories.values()) // MIB
    log(event='finished', checkout_mib=freed // MIB, categories_mib=categories_mib,
        reclaimed_mib=reclaimed_mib, dry_run=args.dry_run,
        free_mib={p: v // MIB for p, v in after.items()})
    if args.report and not args.dry_run:
        final_used = max(used_percent(p) for p in paths) if target else None
        report_collection(os.path.join(home, args.report), {
            'version': 1,
            'operationFailures': OPERATION_FAILURES,
            'finished': int(time.time()),
            'pressure': pressure,
            'disposable': args.disposable,
            'reclaimedMiB': reclaimed_mib,
            'categoriesMiB': categories_mib,
            'pnpmStores': generations,
            **({'targetUsedPercent': target, 'usedPercentBefore': initial_used,
                'usedPercentAfter': final_used, 'targetReached': final_used <= target} if target else {}),
        }, home, args.worktree_root, None if args.lsof else args.proc)


if __name__ == '__main__':
    main(sys.argv[1:])
