"""Synthetic host inventory, disposable repositories and foreground stacks."""
import contextlib
import fcntl
import io
import json
import os
from pathlib import Path
import runpy
import shutil
import socket
import subprocess
import tempfile
import time
import unittest
from unittest.mock import Mock, patch

SOURCE = Path(__file__).parents[1]
SWEEP = runpy.run_path(str(SOURCE / 'worker-sweep.py'))
GC = runpy.run_path(str(SOURCE / 'disk-gc.py'))
POLICY = json.loads((SOURCE / 'policy.json').read_text())['resourceSafety']


class Sweep(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name).resolve()
        self.tmp = self.home / 'tmp'
        self.tmp.mkdir()
        self.repo = self.home / 'repo'
        self.tree = self.home / '.t3/worktrees/project/t3-example'
        self.evidence = Mock()
        self.evidence.eligible.return_value = {self.tree}
        self.enterContext(patch.dict(os.environ, {'HOME': str(self.home), 'GIT_CONFIG_NOSYSTEM': '1'}))
        self.policy = dict(POLICY['workerSweep'], patterns=POLICY['diskGcScratch']['patterns'],
                           packHours=POLICY['diskGcGitTempHours'])
        self.now = time.time()
        self.git('init', str(self.repo))

    def git(self, *args):
        return subprocess.run(['git', '-c', 'user.name=Fixture', '-c', 'user.email=test@example.com',
                               *args], cwd=self.home, capture_output=True, check=True, text=True).stdout.strip()

    def checkout(self):
        (self.repo / 'file').write_text('tracked')
        (self.repo / '.gitignore').write_text('.env\nnode_modules/\n')
        self.git('-C', str(self.repo), 'add', '.')
        self.git('-C', str(self.repo), 'commit', '-m', 'fixture')
        self.git('-C', str(self.repo), 'update-ref', 'refs/remotes/origin/main', 'HEAD')
        self.git('-C', str(self.repo), 'worktree', 'add', '--detach', str(self.tree))

    def collect(self, opened=(), hours=100, pressure=False, dry=False):
        report = dict(packs=0, packBytes=0, profileBytes=0, scratchBytes=0,
                      cacheBytes=0, treeBytes=0, skipped=0)
        with patch.object(time, 'time', return_value=self.now + hours * 3600), \
             contextlib.redirect_stdout(io.StringIO()) as output:
            SWEEP['sweep'](self.home, [self.tmp], opened, self.policy, pressure, dry,
                           GC, self.evidence, report)
        self.assertEqual(output.getvalue(), '')
        return report

    def test_pack_readers_locks_links_and_pressure_age(self):
        directory = self.repo / '.git/objects/pack'
        pack = directory / 'tmp_pack_dead01'
        pack.write_text('pack')
        link = directory / 'tmp_pack_link'
        link.symlink_to(pack)
        lock = self.repo / '.git/index.lock'
        lock.touch()
        self.assertEqual(self.collect()['packs'], 0)
        lock.unlink()
        self.assertEqual(self.collect([str(pack)])['packs'], 0)
        self.assertEqual(self.collect(hours=0.5)['packs'], 0)
        self.assertEqual(self.collect(hours=0.5, pressure=True, dry=True)['packs'], 1)
        self.assertTrue(pack.exists())
        self.assertEqual(self.collect([str(directory / 'finished.pack')], hours=0.5, pressure=True)['packs'], 1)
        self.assertFalse(pack.exists())
        self.assertTrue(link.is_symlink())

    def test_only_worker_pack_expiry_can_ignore_abandoned_tool_markers(self):
        common = self.repo / '.git'
        pack = common / 'objects/pack/tmp_pack_dead01'
        pack.write_bytes(b'PACK')
        markers = [common / name for name in (
            'tgrep-daemon-v1.lock', 'copilot-tgrep-start-v1.lock', 'superconductor-mutation.lock',
            't3-checkpoint-index-12345678-1234-1234-1234-123456789abc.lock', 'index.t3-refresh-123-2.lock')]
        for marker in markers:
            marker.touch()
        self.assertEqual(self.collect(hours=2)['packs'], 0)
        self.assertEqual(self.collect([str(markers[0])])['packs'], 0)
        pid = common / 'gc.pid'
        for value in ('broken', f'{os.getpid()} {socket.gethostname()}'):
            pid.write_text(value)
            self.assertEqual(self.collect()['packs'], 0)
        pid.write_text(f'99999999 {socket.gethostname()}')
        self.assertEqual(self.collect([str(pid)])['packs'], 0)
        for name in ('index.lock', 'HEAD.lock', 'unknown.lock', 'MERGE_HEAD'):
            (common / name).touch()
            self.assertEqual(self.collect()['packs'], 0)
            (common / name).unlink()
        self.assertTrue(GC['git_operation'](common))
        self.assertEqual(GC['expire_packs'](common, set(), self.now + 3600, False), (0, 0))
        self.assertEqual(self.collect()['packs'], 1)
        self.assertFalse(pack.exists())
        self.assertTrue(all(path.exists() for path in [pid, *markers]))

    def test_gc_marker_from_before_a_local_worker_rename(self):
        common = self.repo / '.git'
        (common / 'objects/pack/tmp_pack_old').touch()
        (common / 'gc.pid').write_text('99999999 previous-name')
        original = Path.exists
        for local in (False, True):
            with patch.object(Path, 'exists', lambda p: local if str(p).startswith('/sys/dev/block/') else original(p)):
                self.assertEqual(self.collect()['packs'], int(local))

    def test_pack_limit(self):
        self.policy['maxEntries'] = 2
        for index in range(3):
            (self.repo / '.git/objects/pack' / f'tmp_pack_{index}').touch()
        self.assertEqual(self.collect()['packs'], 2)
        self.assertEqual(self.collect()['packs'], 1)

    def test_inventory_protects_mappings_descriptors_and_browser_arguments(self):
        proc = self.home / 'proc'
        (proc / 'self').mkdir(parents=True)
        (proc / 'self/mountinfo').write_text('1 2 8:1 / /tmp/bind rw - ext4 /dev/test rw\n')
        pid = proc / '12'
        (pid / 'fd').mkdir(parents=True)
        (pid / 'fd/3').symlink_to('/tmp/open')
        (pid / 'cwd').symlink_to('/tmp/work')
        (pid / 'maps').write_text('0-1 r-xp 0 00:00 1 /tmp/map\n')
        (pid / 'cmdline').write_bytes(b'chrome\0--user-data-dir=/tmp/profile\0secret\0')
        self.assertEqual(SWEEP['inventory'](proc, ('/tmp/',)),
                         {'/tmp/bind', '/tmp/open', '/tmp/work', '/tmp/map', '/tmp/profile'})
        (pid / 'maps').write_bytes(b'0-1 r-xp 0 00:00 1 /usr/lib/example.so\n' * 512)
        (pid / 'cmdline').write_bytes(b'--user-data-dir=/var/tmp/profile\0')
        roots = (str(self.home) + '/', '/tmp/', '/var/tmp/')
        self.assertIn('/var/tmp/profile', SWEEP['inventory'](proc, roots))
        (pid / 'cmdline').write_bytes(b'chrome\0--user-data-dir\0/var/tmp/second\0')
        self.assertIn('/var/tmp/second', SWEEP['inventory'](proc, roots))
        with (pid / 'maps').open('ab') as maps:
            maps.write(b'1-2 r-xp 0 00:00 2 /var/tmp/a b (deleted)\n')
        self.assertIn('/var/tmp/a b', SWEEP['inventory'](proc, roots))
        (pid / 'maps').unlink()
        with self.assertRaises(OSError):
            SWEEP['inventory'](proc, ('/tmp/',))

    @unittest.skipIf(os.getuid() == 0, 'scratch collection refuses root')
    def test_only_disposable_profiles_and_scratch_are_reclaimed(self):
        scratch = f'claude-{os.getuid()}/-project/session'
        for name in ('tmp.personal', 'bun-chrome-personal', 'bun-chrome-99999999-1',
                     'bun-chrome-99999999-2', 'verify-run-tree', scratch):
            profile = self.tmp / name / 'Default'
            profile.mkdir(parents=True)
            (profile / 'data').write_text('data')
        (self.tmp / 'verify-run-tree/.git').mkdir()
        busy = self.tmp / 'bun-chrome-99999999-2'
        self.assertEqual(self.collect(hours=3)['profileBytes'], 0)
        report = self.collect([str(busy / 'Default/data')], hours=3, pressure=True)
        self.assertGreater(report['profileBytes'], 0)
        self.assertGreater(report['scratchBytes'], 0)
        self.assertEqual({entry.name for entry in self.tmp.iterdir()},
                         {'tmp.personal', 'bun-chrome-personal', busy.name, 'verify-run-tree', f'claude-{os.getuid()}'})
        self.assertFalse((self.tmp / scratch).exists())

    @unittest.skipIf(os.getuid() == 0, 'scratch collection refuses root')
    def test_hidden_bun_profiles_require_exact_names_and_safe_contents(self):
        def profile(index):
            return self.tmp / f'.{index:016x}-00000000.bun-chrome'

        for i in range(10):
            path = profile(i)
            (path / 'Default').mkdir(parents=True)
            (path / 'Local State').write_text('state')
        (profile(1) / 'SingletonLock').symlink_to(f'{socket.gethostname()}-{os.getpid()}')
        (profile(2) / 'SingletonLock').symlink_to('unknown')
        (profile(3) / 'Default/Bookmarks').touch()
        (profile(4) / 'Local State').unlink()
        (profile(5) / 'Default').rmdir()
        (profile(5) / 'Default').symlink_to(profile(0) / 'Default')
        (profile(6) / 'SingletonLock').symlink_to(f'{socket.gethostname()}-99999999')
        (profile(7) / 'Local State').unlink()
        for cache in ('Code Cache', 'GPUCache'):
            (profile(7) / 'Default' / cache).mkdir()
        recent = self.now + 99 * 3600
        os.utime(profile(8) / 'Local State', (recent, recent))
        profile(10).mkdir()
        other = self.tmp / '.personal.bun-chrome'
        other.mkdir()
        (other / 'Default').mkdir()
        (other / 'Local State').touch()
        busy = [str(profile(9))]
        self.assertEqual(self.collect(busy, hours=3)['profileBytes'], 0)
        self.assertGreater(self.collect(busy, hours=3, pressure=True, dry=True)['profileBytes'], 0)
        self.assertTrue(profile(0).exists())
        self.assertGreater(self.collect(busy)['profileBytes'], 0)
        self.assertEqual({i for i in range(11) if not profile(i).exists()}, {0, 6, 7, 10})
        self.assertTrue(other.exists())

    def test_only_settled_idle_caches_and_clean_reachable_worktrees_go(self):
        self.checkout()
        cache = self.tree / 'node_modules'
        cache.mkdir()
        (cache / 'data').write_text('cache')
        self.evidence.eligible.return_value = set()
        self.assertEqual(self.collect()['cacheBytes'], 0)
        self.evidence.eligible.return_value = {self.tree}
        self.assertEqual(self.collect([str(cache / 'data')])['cacheBytes'], 0)
        self.assertEqual(self.collect(hours=6)['cacheBytes'], 0)
        self.assertGreater(self.collect(hours=6, pressure=True)['cacheBytes'], 0)
        self.assertTrue(self.tree.exists())
        self.assertGreater(self.collect()['treeBytes'], 0)
        self.assertFalse(self.tree.exists())
        self.assertTrue(self.repo.exists())

    def test_recent_index_skips_git_until_the_pressure_cutoff(self):
        self.checkout()
        index = Path(GC['git_dir'](str(self.tree))) / 'index'
        recent = self.now + 98 * 3600
        os.utime(index, (recent, recent))
        with patch.object(subprocess, 'run', wraps=subprocess.run) as run:
            self.assertEqual(self.collect(pressure=True)['treeBytes'], 0)
            run.assert_not_called()
            self.assertGreater(self.collect(hours=120, pressure=True, dry=True)['treeBytes'], 0)
            self.assertIn('rev-parse', run.call_args_list[0].args[0])

    def test_old_discovery_cannot_authorize_cleanup_after_activity_or_git_failure(self):
        self.checkout()
        git = SWEEP['git']

        def refreshed(tree, *args):
            result = git(tree, *args)
            if args[0] == 'rev-parse':
                recent = self.now + 99 * 3600
                os.utime(Path(result.decode().strip()) / 'index', (recent, recent))
            return result

        with patch.dict(SWEEP['sweep'].__globals__, git=refreshed):
            self.assertEqual(self.collect()['treeBytes'], 0)
        with patch.object(subprocess, 'run', side_effect=subprocess.CalledProcessError(1, 'git')):
            self.assertEqual(self.collect(hours=200)['skipped'], 1)
        self.assertTrue(self.tree.exists())

    def test_sweep_does_not_run_a_repository_fsmonitor_hook(self):
        self.checkout()
        hook = self.home / 'monitor'
        hook.write_text('#!/bin/sh\ntouch "$HOME/invoked"\n')
        hook.chmod(0o700)
        self.git('-C', str(self.repo), 'config', 'core.fsmonitor', str(hook))
        (self.tree / 'untracked').write_text('private')
        self.assertEqual(self.collect()['treeBytes'], 0)
        self.assertFalse((self.home / 'invoked').exists())
        self.assertTrue(self.tree.exists())

    def test_dirty_ignored_unique_locked_and_resumed_trees_survive(self):
        self.checkout()
        for name in ('untracked', '.env', 'file'):
            (self.tree / name).write_text('private')
            self.assertEqual(self.collect()['treeBytes'], 0)
            (self.tree / name).unlink()
        self.git('-C', str(self.tree), 'restore', 'file')
        self.git('-C', str(self.repo), 'worktree', 'lock', str(self.tree))
        self.assertEqual(self.collect()['treeBytes'], 0)
        self.git('-C', str(self.repo), 'worktree', 'unlock', str(self.tree))
        self.evidence.eligible.side_effect = [{self.tree}, {self.tree}, set()]
        self.assertEqual(self.collect()['treeBytes'], 0)
        self.evidence.eligible.side_effect = None
        self.git('-C', str(self.tree), 'commit', '--allow-empty', '-m', 'unique')
        self.assertEqual(self.collect()['treeBytes'], 0)
        self.assertTrue(self.tree.exists())

    def test_claude_cleanup_only_removes_ignored_caches_from_idle_checkouts(self):
        self.tree = self.repo / '.claude/worktrees/example'
        self.checkout()
        cache = self.tree / 'node_modules'
        cache.mkdir()
        (cache / 'data').write_text('cache')
        self.assertEqual(self.collect([str(self.tree)])['cacheBytes'], 0)
        self.assertGreater(self.collect()['cacheBytes'], 0)
        self.assertFalse(cache.exists())
        self.assertTrue(self.tree.exists())

    @unittest.skipUnless(shutil.which('flock'), 'requires util-linux flock')
    def test_development_stack_lock_is_per_checkout_and_released_on_exit(self):
        self.checkout()
        command = ['sh', str(SOURCE / 'homelab-dev.sh'), 'true']
        with contextlib.ExitStack() as stack:
            fd = os.open(self.repo, os.O_RDONLY)
            stack.callback(os.close, fd)
            fcntl.flock(fd, fcntl.LOCK_EX)
            self.assertEqual(subprocess.run(command, cwd=self.repo, capture_output=True).returncode, 75)
            subprocess.run(command, cwd=self.tree, check=True)
        subprocess.run(command, cwd=self.repo, check=True)
