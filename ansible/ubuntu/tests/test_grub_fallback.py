"""Replay boots against the GRUB script update-grub generates: whatever fails,
and however often the power is cut, a worker ends on a kernel that comes up."""
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

UBUNTU = Path(__file__).resolve().parents[1]
# What grub-mkconfig offers the scripts it runs, as far as this one uses it.
LIBRARY = '''
version_sort() { sort -V "$@"; }
grub_file_is_not_garbage() { [ -f "$1" ]; }
grub_get_device_id() { echo ROOT; }
'''
# GRUB's own `set` and `save_env`, so that bash runs the rest unchanged.
GRUB = '''
set() { printf -v "${1%%=*}" %s "${1#*=}"; }
save_env() { for name; do echo "$name=${!name}"; done; }
default=0
'''


class Machine:
    """A worker with kernels, some of which do not come up."""

    def __init__(self, directory, *kernels, recovery=True):
        self.directory = Path(directory)
        self.boot = self.directory / 'boot'
        self.boot.mkdir()
        (self.directory / 'grub-mkconfig_lib').write_text(LIBRARY)
        self.broken = set()
        self.environment = {}
        self.recovery = recovery
        for kernel in kernels:
            self.install(kernel)

    def install(self, kernel, *, broken=False):
        (self.boot / f'vmlinuz-{kernel}').write_text('kernel')
        self.broken |= {kernel} if broken else set()
        script = (UBUNTU / 'grub-fallback.sh').read_text().replace('/boot/', f'{self.boot}/')
        self.menu = subprocess.run(
            ['sh', '-c', script], check=True, capture_output=True, text=True,
            env={'PATH': os.environ['PATH'], 'pkgdatadir': str(self.directory), 'GRUB_DEVICE': '/dev/root',
                 'GRUB_DISABLE_RECOVERY': '' if self.recovery else 'true'}).stdout

    def start(self, *, once='', cut=False):
        """Power on: the kernel GRUB starts, and what it reports if it comes up."""
        kernels = sorted((path.name.removeprefix('vmlinuz-') for path in self.boot.iterdir()),
                         key=lambda version: [int(part) for part in version.split('.')], reverse=True)
        state = ''.join(f'{name}={value}\n' for name, value in self.environment.items())
        result = subprocess.run(['bash', '-c', f'{GRUB}{state}boot_once={once}\n{self.menu}\necho "$default"'],
                                check=True, capture_output=True, text=True).stdout.splitlines()
        self.environment |= dict(line.split('=', 1) for line in result[:-1])
        entries = {f'gnulinux-{kernel}-advanced-ROOT': kernel for kernel in kernels}
        # An entry that no longer exists starts the first one.
        kernel = entries.get(result[-1], kernels[0])
        if kernel in self.broken or cut:
            return f'{kernel} failed'
        # What boot-healthy.sh does.
        self.environment |= {'homelab_good': kernel, 'homelab_boots': ''}
        return kernel

    def starts(self, count):
        return [self.start() for _ in range(count)]


class GrubFallback(unittest.TestCase):
    def machine(self, *kernels, **options):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        return Machine(temporary.name, *kernels, **options)

    def test_the_newest_kernel_runs_while_it_comes_up(self):
        machine = self.machine('7.8', '7.9')
        self.assertEqual(machine.starts(2), ['7.9', '7.9'])
        machine.install('7.10')
        self.assertEqual(machine.starts(3), ['7.10', '7.10', '7.10'])

    def test_a_bad_update_costs_two_starts_once(self):
        machine = self.machine('7.8', '7.9')
        machine.start()
        machine.install('7.10', broken=True)
        self.assertEqual(machine.starts(5), ['7.10 failed', '7.10 failed', '7.9', '7.9', '7.9'])
        self.assertEqual(machine.environment['homelab_failed'], '7.10')

    def test_the_next_update_is_tried_and_a_second_bad_one_skips_the_first(self):
        machine = self.machine('7.8', '7.9')
        machine.start()
        machine.install('7.10', broken=True)
        machine.starts(3)
        machine.install('7.11', broken=True)
        self.assertEqual(machine.starts(4), ['7.11 failed', '7.11 failed', '7.9', '7.9'])
        machine.install('7.12')
        self.assertEqual(machine.starts(2), ['7.12', '7.12'])
        self.assertEqual(machine.environment['homelab_failed'], '')

    def test_a_kernel_that_stops_coming_up_gives_way_to_the_one_before(self):
        # A broken initramfs, for example: the last kernel that came up is the
        # one that fails now.
        machine = self.machine('7.8', '7.9')
        machine.start()
        machine.broken.add('7.9')
        self.assertEqual(machine.starts(6), ['7.9 failed', '7.9 failed', '7.9 failed', '7.8', '7.8', '7.8'])

    def test_a_power_cut_during_a_good_start_gives_up_on_nothing(self):
        machine = self.machine('7.8', '7.9')
        machine.start()
        machine.install('7.10')
        self.assertEqual(machine.start(cut=True), '7.10 failed')
        self.assertEqual(machine.start(), '7.10')
        # However many cuts follow, the first start left alone comes up.
        for cuts in range(8):
            for _ in range(cuts):
                machine.start(cut=True)
            self.assertNotIn('failed', machine.start())

    def test_no_start_is_the_last_one_tried(self):
        # Every kernel fails: a missing disk, say. Whichever recovers is found.
        machine = self.machine('7.8', '7.9')
        machine.start()
        machine.install('7.10')
        machine.broken = {'7.8', '7.9', '7.10'}
        self.assertEqual(set(machine.starts(9)), {'7.9 failed', '7.10 failed'})
        machine.broken.clear()
        self.assertNotIn('failed', machine.start())

    def test_a_removed_kernel_is_no_dead_end(self):
        machine = self.machine('7.8', '7.9')
        machine.environment = {'homelab_good': '7.7', 'homelab_failed': '7.9'}
        machine.broken = {'7.9'}
        self.assertIn('7.8', machine.starts(4))

    def test_a_start_the_operator_chose_is_not_counted(self):
        machine = self.machine('7.8', '7.9')
        machine.environment = {'homelab_boots': '2', 'homelab_good': '7.8'}
        machine.start(once='true', cut=True)
        self.assertEqual(machine.environment, {'homelab_boots': '2', 'homelab_good': '7.8'})

    def test_a_kernel_grub_cannot_load_falls_through_every_older_one(self):
        # Positions in the menu: each kernel and, unless disabled, its recovery entry.
        self.assertIn('set fallback="2 4"\n', self.machine('7.8', '7.9', '7.10').menu)
        self.assertIn('set fallback="2"\n', self.machine('7.8', '7.9').menu)
        self.assertIn('set fallback="1 2"\n', self.machine('7.8', '7.9', '7.10', recovery=False).menu)

    def test_a_single_kernel_leaves_grub_alone(self):
        self.assertEqual(self.machine('7.8').menu, '')
        self.assertEqual(self.machine('7.8').starts(2), ['7.8', '7.8'])


class BootHealthy(unittest.TestCase):
    """boot-healthy.sh reports only a worker that can be reached."""

    def report(self, *, inactive='', routes='default via 192.0.2.1 dev eth0', routes6=''):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        tools = Path(temporary.name)
        for name, body in {
            'systemctl': f'[ "$3" != "{inactive}.service" ]',
            'ip': f'case "$1" in -4) echo "{routes}";; -6) echo "{routes6}";; esac | grep .',
            'uname': 'echo 7.9',
            'grub-editenv': f'echo "$2 ${{3:-}}" >> {tools}/environment',
        }.items():
            tool = tools / name
            tool.write_text(f'#!/bin/sh\n{body}\n')
            tool.chmod(0o755)
        result = subprocess.run(['sh', str(UBUNTU / 'boot-healthy.sh'), 'ssh', 'tailscaled'], capture_output=True,
                                env={'PATH': f'{tools}:{os.environ["PATH"]}'}, timeout=30)
        written = tools / 'environment'
        return result.returncode, written.read_text().splitlines() if written.exists() else []

    def test_a_reachable_worker_reports_its_kernel(self):
        reported = (0, ['list ', 'set homelab_good=7.9', 'unset homelab_boots'])
        self.assertEqual(self.report(), reported)
        self.assertEqual(self.report(routes='', routes6='default via fe80::1 dev eth0'), reported)
        self.assertEqual(self.report(routes='default via 192.0.2.1 dev eth0 linkdown\ndefault via 192.0.2.1 dev wlan0'), reported)

    def test_a_worker_nobody_can_reach_reports_nothing(self):
        for unreachable in ({'inactive': 'ssh'}, {'inactive': 'tailscaled'}, {'routes': ''},
                            {'routes': 'default via 192.0.2.1 dev eth0 linkdown'}):
            with self.subTest(unreachable):
                self.assertEqual(self.report(**unreachable), (1, []))


if __name__ == '__main__':
    unittest.main()
