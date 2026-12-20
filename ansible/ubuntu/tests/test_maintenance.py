"""Disposable Git checkouts and cache entries only, with synthetic process evidence."""
import gzip
import importlib.util
import os
from pathlib import Path
import subprocess
import tarfile
import tempfile
import unittest
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location('maintenance', Path(__file__).parents[1] / 'maintenance.py')
MAINT = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MAINT)
POLICY = dict(treeDays=30, cacheDays=30, idleHours=24)


class Maintenance(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name).resolve()
        self.proc = self.home / 'proc'
        self.proc.mkdir()
        self.repo = self.home / 'repo'
        self.tree = self.home / '.t3/worktrees/example/t3-demo'
        self.enterContext(patch.dict(os.environ, {'HOME': str(self.home), 'GIT_CONFIG_NOSYSTEM': '1'}))
        self.settled = self.enterContext(patch.object(MAINT, 'settled', return_value=True))
        self.enterContext(patch.object(MAINT.time, 'time', return_value=4102444800))

    def git(self, *args):
        return subprocess.run(['git', '-c', 'user.name=Fixture', '-c', 'user.email=test@example.com', *args],
                              check=True, capture_output=True, text=True, cwd=self.home).stdout.strip()

    def checkout(self):
        self.git('init', str(self.repo))
        (self.repo / 'file').write_text('tracked' * 2048)
        (self.repo / '.gitignore').write_text('.env\n')
        self.git('-C', str(self.repo), 'add', '.')
        self.git('-C', str(self.repo), 'commit', '-m', 'fixture')
        self.git('-C', str(self.repo), 'worktree', 'add', '--detach', str(self.tree))

    def inspect(self, apply=False):
        return MAINT.inspect_candidate(lambda: MAINT.tree_candidate(self.home, self.repo, self.tree, POLICY, self.proc),
                                       lambda: MAINT.git(self.repo, 'worktree', 'remove', '--', str(self.tree)),
                                       apply, self.home)

    def test_preview_apply_repeat_preserves_main_and_branches(self):
        self.checkout()
        branches = self.git('-C', str(self.repo), 'branch')
        report = self.inspect()
        self.assertEqual(report['status'], 'preview', report)
        self.assertGreater(report['estimatedBytes'], 0)
        self.assertTrue(self.tree.exists())
        self.assertEqual(self.inspect(True)['status'], 'removed')
        self.assertFalse(self.tree.exists())
        self.assertEqual(self.inspect(True)['status'], 'skipped')
        self.assertEqual(self.git('-C', str(self.repo), 'branch'), branches)

    def test_ignored_untracked_dirty_staged_and_missing_data_are_not_disposable(self):
        self.checkout()
        for name in ('.env', 'new'):
            path = self.tree / name
            path.write_text('private')
            self.assertEqual(self.inspect(True)['status'], 'skipped')
            path.unlink()
        (self.tree / 'file').write_text('changed')
        self.assertEqual(self.inspect(True)['status'], 'skipped')
        self.git('-C', str(self.tree), 'add', 'file')
        self.assertEqual(self.inspect(True)['status'], 'skipped')
        index = Path(self.git('-C', str(self.tree), 'rev-parse', '--absolute-git-dir')) / 'index'
        saved = index.read_bytes()
        self.tree.rename(self.home / 'away')
        self.assertIn('missing checkout', self.inspect(True)['reason'])
        self.assertEqual(saved, index.read_bytes())

    def test_open_files_sessions_locks_and_unique_commits_protect_checkout(self):
        self.checkout()
        current = self.home / '.local/share/personal/fleet/current'
        current.parent.mkdir(parents=True)
        current.symlink_to(self.tree)
        self.assertEqual(self.inspect(True)['reason'], 'deployment checkout')
        current.unlink()
        process = self.proc / '222'
        (process / 'fd').mkdir(parents=True)
        for link in [process / 'cwd', process / 'fd/3']:
            link.symlink_to(self.tree / 'file')
            self.assertIn('open file', self.inspect(True)['reason'])
            link.unlink()
        self.settled.side_effect = [True, False]
        self.assertIn('session', self.inspect(True)['reason'])
        self.settled.side_effect = None
        self.git('-C', str(self.repo), 'worktree', 'lock', str(self.tree))
        self.assertIn('locked', self.inspect(True)['reason'])
        self.git('-C', str(self.repo), 'worktree', 'unlock', str(self.tree))
        self.git('-C', str(self.tree), 'commit', '--allow-empty', '-m', 'unique')
        self.assertIn('unreachable', self.inspect(True)['reason'])
        self.assertTrue(self.tree.exists())

    def test_unreadable_processes_block_removal_unless_they_are_the_users_own_session_plumbing(self):
        directory = self.home
        for part in ('.gradle', 'caches', 'build-cache-1'):
            directory /= part
            directory.mkdir(mode=0o700)
        entry = directory / ('a' * 32)
        entry.write_bytes(gzip.compress(tarfile.TarInfo('METADATA').tobuf()))
        self.enterContext(patch.object(os, 'O_NOATIME', getattr(os, 'O_NOATIME', 0), create=True))
        process = self.proc / '333'
        (process / 'fd').mkdir(parents=True)
        (process / 'cwd').symlink_to(self.home)
        real = os.readlink
        def readlink(path, *args, **kwargs):
            if Path(path).parent == process:
                raise PermissionError(13, 'Permission denied')
            return real(path, *args, **kwargs)
        self.enterContext(patch.object(os, 'readlink', readlink))
        for name, status in [('worker', 'skipped'), ('systemd', 'preview'), ('(sd-pam)', 'preview'), ('sshd-session', 'preview')]:
            (process / 'comm').write_text(name)
            self.assertEqual(MAINT.maintain_cache(self.home, entry.name, POLICY, self.proc, False)['status'], status, name)

    def test_only_idle_private_gradle_entries_can_be_removed(self):
        # Every component must be private even on workers with umask 0002.
        directory = self.home
        for part in ('.gradle', 'caches', 'build-cache-1'):
            directory /= part
            directory.mkdir(mode=0o700)
        entry = directory / ('a' * 32)
        self.enterContext(patch.object(os, 'O_NOATIME', getattr(os, 'O_NOATIME', 0), create=True))
        def inspect(apply=True):
            return MAINT.maintain_cache(self.home, entry.name, POLICY, self.proc, apply)
        entry.write_bytes(b'not a cache')
        self.assertEqual(inspect()['status'], 'skipped')
        entry.write_bytes(gzip.compress(tarfile.TarInfo('METADATA').tobuf()))
        self.assertEqual(inspect(False)['status'], 'preview')
        directory.chmod(0o770)
        self.assertIn('unsafe', inspect()['reason'])
        self.assertTrue(entry.exists())
        directory.chmod(0o700)
        other = self.home / 'shared'
        os.link(entry, other)
        self.assertEqual(inspect()['status'], 'skipped')
        entry.unlink()
        entry.symlink_to(other)
        self.assertEqual(inspect()['status'], 'skipped')
        entry.unlink()
        other.rename(entry)
        directory.rename(self.home / 'moved')
        directory.symlink_to(self.home / 'moved')
        self.assertIn('unsafe', inspect()['reason'])
        directory.unlink()
        (self.home / 'moved').rename(directory)
        process = self.proc / '1234'
        process.mkdir()
        (process / 'comm').write_text('java')
        self.assertEqual(inspect()['reason'], 'build running')
        (process / 'comm').unlink()
        process.rmdir()
        self.assertEqual(inspect()['status'], 'removed')
        self.assertEqual(inspect()['status'], 'skipped')
