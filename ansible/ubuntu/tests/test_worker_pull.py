"""The pull launcher picks one real checkout and refuses a planted symlink."""
import os
import shutil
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
        self.ready = self.fleet / 'toolchain-ready'
        self.mise = mise_dir / 'mise'
        self.bun = self.home / 'bun'
        # mise exec --locked bun -- bun ARGUMENTS
        self.program(self.mise, 'shift 5; exec "$HOME/bun" "$@"')
        self.program(self.bun, 'if [ "$1" = --version ]; then echo 1.4.5; exit; fi\n'
                               'pwd > "$HOME/mise.log"; printf "%s\\n" "$*" >> "$HOME/mise.log"')

    def program(self, path, text):
        path.write_text(f'#!/bin/sh\n{text}\n')
        path.chmod(path.stat().st_mode | stat.S_IEXEC)

    def checkout(self, path):
        path.mkdir(parents=True, exist_ok=True)
        source = path / 'src'
        source.mkdir(exist_ok=True)
        (source / 'worker-pull.ts').write_text('export {}\n')
        (path / 'node_modules').mkdir(exist_ok=True)
        # What the bootstrap leaves: programs that run.
        (path / 'bootstrap').mkdir(exist_ok=True)
        (path / 'bootstrap/bootstrap.sh').write_text(
            'echo "$*" >> "$HOME/bootstrapped"\n'
            f'cp "{self.whole(self.mise)}" "$HOME/.local/bin/mise"\ncp "{self.whole(self.bun)}" "$HOME/bun"\n'
        )
        return path

    def whole(self, program):
        copy = self.home / f'whole-{program.name}'
        if not copy.exists():
            shutil.copy2(program, copy)
        return copy

    def launch(self):
        env = os.environ.copy()
        env['HOME'] = str(self.home)
        env['HOMELAB_NODE'] = 'worker-one'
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

    def bootstraps(self):
        path = self.home / 'bootstrapped'
        return path.read_text().splitlines() if path.exists() else []

    def test_a_bun_or_mise_that_a_power_cut_left_empty_is_installed_again(self):
        # An empty program succeeds without a word. So did every pull.
        self.checkout(self.fleet / 'revisions' / 'aaa')
        for number, program in enumerate((self.bun, self.mise), start=1):
            self.log.unlink(missing_ok=True)
            self.ready.write_text('tools of this revision')
            program.write_text('')
            result = self.launch()
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(self.bootstraps(), ['--worker --node worker-one --non-interactive'] * number)
            self.assertFalse(self.ready.exists(), 'the pull looks at every tool')
            self.assertEqual(self.log.read_text().splitlines()[1], 'src/worker-pull.ts')

    def test_tools_that_run_are_left_alone(self):
        self.checkout(self.fleet / 'revisions' / 'aaa')
        self.ready.write_text('tools of this revision')
        self.assertEqual(self.launch().returncode, 0)
        self.assertEqual(self.bootstraps(), [])
        self.assertTrue(self.ready.exists())

    def test_a_worker_that_cannot_get_its_tools_says_so(self):
        checkout = self.checkout(self.fleet / 'revisions' / 'aaa')
        (checkout / 'bootstrap/bootstrap.sh').write_text('echo "no network" >&2; exit 1\n')
        self.bun.write_text('')
        result = self.launch()
        self.assertEqual(result.returncode, 1)
        self.assertIn('mise or bun does not run', result.stderr)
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
