"""The pull launcher picks one real checkout and refuses a planted symlink."""
import os
import stat
import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / 'worker-pull.sh'


class WorkerPullLauncher(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.home = Path(self.tmp.name) / 'home'
        self.fleet = self.home / '.local/share/personal/fleet'
        self.fleet.mkdir(parents=True)
        config = self.home / '.config/homelab'
        config.mkdir(parents=True)
        (config / 'worker-bucket.json').write_text('{}\n')
        mise_dir = self.home / '.local/bin'
        mise_dir.mkdir(parents=True)
        self.log = self.home / 'mise.log'
        mise = mise_dir / 'mise'
        mise.write_text(
            '#!/bin/sh\npwd > "$HOME/mise.log"\nprintf "%s\\n" "$*" >> "$HOME/mise.log"\n'
        )
        mise.chmod(mise.stat().st_mode | stat.S_IEXEC)

    def checkout(self, path):
        path.mkdir(parents=True, exist_ok=True)
        source = path / 'src'
        source.mkdir(exist_ok=True)
        (source / 'worker-pull.ts').write_text('export {}\n')
        (path / 'node_modules').mkdir(exist_ok=True)
        return path

    def launch(self):
        env = os.environ.copy()
        env['HOME'] = str(self.home)
        return subprocess.run(
            ['sh', str(SCRIPT)],
            capture_output=True, text=True, env=env, check=False,
        )

    def test_current_wins_over_a_newer_revision(self):
        older = self.checkout(self.fleet / 'revisions' / 'aaa')
        newer = self.checkout(self.fleet / 'revisions' / 'newer name')
        os.utime(newer, (2_000_000_000, 2_000_000_000))
        (self.fleet / 'current').symlink_to(older, target_is_directory=True)
        result = self.launch()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('/current', self.log.read_text().splitlines()[0])

    def test_a_spaced_revision_name_is_one_directory(self):
        chosen = self.checkout(self.fleet / 'revisions' / 'old rev')
        result = self.launch()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.log.read_text().splitlines()[0], str(chosen))

    def test_current_pointing_outside_revisions_is_not_executed(self):
        outside = self.checkout(self.home / 'outside')
        (self.fleet / 'current').symlink_to(outside, target_is_directory=True)
        real = self.checkout(self.fleet / 'revisions' / 'real')
        result = self.launch()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.log.read_text().splitlines()[0], str(real))
        self.assertNotIn(str(outside), self.log.read_text())

    def test_a_symlink_revision_is_not_executed(self):
        real = self.checkout(self.home / 'outside')
        (self.fleet / 'revisions').mkdir()
        (self.fleet / 'revisions' / 'link').symlink_to(real, target_is_directory=True)
        result = self.launch()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(self.log.exists())

    def test_a_symlinked_fleet_root_or_lock_is_refused(self):
        env = os.environ.copy()
        env['HOME'] = str(self.home)
        # The script derives the root from HOME, so move the real root aside
        # and leave a symlink in its place.
        parked = self.home / 'parked-fleet'
        self.fleet.rename(parked)
        self.fleet.symlink_to(parked, target_is_directory=True)
        result = subprocess.run(
            ['sh', str(SCRIPT)], capture_output=True, text=True, env=env, check=False,
        )
        self.assertEqual(result.returncode, 1)
        self.fleet.unlink()
        self.fleet.mkdir()
        (self.fleet / 'remote-operation.lock').symlink_to(self.home / 'mise.log')
        locked = subprocess.run(
            ['sh', str(SCRIPT)], capture_output=True, text=True, env=env, check=False,
        )
        self.assertEqual(locked.returncode, 1)


if __name__ == '__main__':
    unittest.main()
