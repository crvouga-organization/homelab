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
# GRUB's own `set` and `save_env`, so that bash runs the generated script
# unchanged, and around it a machine: $kernels, newest first, $broken ones that
# never come up, and one start per argument, "cut" when the power fails first.
REPLAY = '''
set() { printf -v "${1%%=*}" %s "${1#*=}"; }
save_env() { :; }
for start; do
  default=0
  eval "$menu"
  # An entry that no longer exists starts the first one.
  running=${kernels%% *}
  for kernel in $kernels; do
    if [ "$default" = "gnulinux-$kernel-advanced-ROOT" ]; then running=$kernel; fi
  done
  if [ "$start" = cut ] || [[ " $broken " = *" $running "* ]]; then
    echo "$running failed"
  else
    echo "$running"
    # What boot-healthy.sh does.
    homelab_good=$running
    homelab_boots=
  fi
done
echo "homelab_good=$homelab_good homelab_boots=$homelab_boots homelab_failed=$homelab_failed"
'''


class Machine:
    """A worker with kernels, some of which never come up."""

    def __init__(self, directory, *kernels, recovery=True):
        self.directory = Path(directory)
        (self.directory / 'boot').mkdir()
        (self.directory / 'grub-mkconfig_lib').write_text(LIBRARY)
        self.broken = set()
        self.environment = {}
        self.recovery = recovery
        self.kernels = []
        self.install(*kernels)

    def install(self, *kernels):
        for kernel in kernels:
            (self.directory / 'boot' / f'vmlinuz-{kernel}').write_text('kernel')
            self.kernels.insert(0, kernel)
        script = (UBUNTU / 'grub-fallback.sh').read_text().replace('/boot/', f'{self.directory}/boot/')
        self.menu = subprocess.run(
            ['sh', '-c', script], check=True, capture_output=True, text=True,
            env={'PATH': os.environ['PATH'], 'pkgdatadir': str(self.directory), 'GRUB_DEVICE': '/dev/root',
                 'GRUB_DISABLE_RECOVERY': '' if self.recovery else 'true'}).stdout

    def start(self, *starts, **environment):
        """The kernel GRUB starts each time, and whether it comes up."""
        *ran, state = subprocess.run(
            ['bash', '-c', REPLAY, 'replay', *starts], check=True, capture_output=True, text=True,
            env={'PATH': os.environ['PATH'], 'menu': self.menu, 'kernels': ' '.join(self.kernels),
                 'broken': ' '.join(self.broken), **self.environment, **environment}).stdout.splitlines()
        self.environment = dict(entry.split('=') for entry in state.split())
        return ran


class GrubFallback(unittest.TestCase):
    def machine(self, *kernels, **options):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        return Machine(temporary.name, *kernels, **options)

    def test_the_newest_kernel_runs_while_it_comes_up(self):
        machine = self.machine('7.8', '7.9')
        self.assertEqual(machine.start('', ''), ['7.9', '7.9'])
        machine.install('7.10')
        self.assertEqual(machine.start('', '', ''), ['7.10', '7.10', '7.10'])

    def test_a_bad_update_costs_two_starts_once_and_so_does_the_next(self):
        machine = self.machine('7.8', '7.9')
        machine.start('')
        machine.install('7.10')
        machine.broken = {'7.10', '7.11'}
        self.assertEqual(machine.start('', '', '', '', ''), ['7.10 failed', '7.10 failed', '7.9', '7.9', '7.9'])
        self.assertEqual(machine.environment['homelab_failed'], '7.10')
        machine.install('7.11')
        self.assertEqual(machine.start('', '', '', ''), ['7.11 failed', '7.11 failed', '7.9', '7.9'])
        machine.install('7.12')
        self.assertEqual(machine.start('', ''), ['7.12', '7.12'])
        self.assertEqual(machine.environment['homelab_failed'], '')

    def test_a_kernel_that_stops_coming_up_gives_way_to_the_one_before(self):
        # A broken initramfs, for example: the last kernel that came up is the
        # one that fails now.
        machine = self.machine('7.8', '7.9')
        machine.start('')
        machine.broken = {'7.9'}
        self.assertEqual(machine.start('', '', '', '', '', ''),
                         ['7.9 failed', '7.9 failed', '7.9 failed', '7.8', '7.8', '7.8'])

    def test_power_cuts_never_stop_a_worker_whose_kernels_are_fine(self):
        machine = self.machine('7.8', '7.9')
        machine.start('')
        machine.install('7.10')
        # One interrupted start gives up on nothing.
        self.assertEqual(machine.start('cut', ''), ['7.10 failed', '7.10'])
        # However many follow each other, the first start left alone comes up.
        plan = [start for cuts in range(8) for start in ['cut'] * cuts + ['']]
        for start, ran in zip(plan, machine.start(*plan), strict=True):
            self.assertEqual('failed' in ran, start == 'cut', ran)

    def test_no_failure_is_a_dead_end(self):
        # Nothing comes up, for want of a disk, say: every kernel is tried
        # again and again, so whichever recovers is found.
        machine = self.machine('7.8', '7.9')
        machine.start('')
        machine.broken = {'7.8', '7.9'}
        self.assertEqual(set(machine.start(*[''] * 9)), {'7.8 failed', '7.9 failed'})
        machine.broken = {'7.9'}
        self.assertIn('7.8', machine.start(*[''] * 4))

    def test_a_removed_kernel_is_no_dead_end(self):
        machine = self.machine('7.8', '7.9')
        machine.environment = {'homelab_good': '7.7', 'homelab_failed': '7.9'}
        machine.broken = {'7.9'}
        self.assertIn('7.8', machine.start(*[''] * 4))

    def test_a_start_the_operator_chose_is_not_counted(self):
        machine = self.machine('7.8', '7.9')
        machine.environment = {'homelab_boots': '2', 'homelab_good': '7.8'}
        machine.start('cut', boot_once='true')
        self.assertEqual(machine.environment, {'homelab_boots': '2', 'homelab_good': '7.8', 'homelab_failed': ''})

    def test_a_kernel_grub_cannot_load_falls_through_every_older_one(self):
        # Positions in the menu: each kernel and, unless disabled, its recovery entry.
        machine = self.machine('7.8', '7.9')
        self.assertIn('set fallback="2"\n', machine.menu)
        machine.install('7.10')
        self.assertIn('set fallback="2 4"\n', machine.menu)
        self.assertIn('set fallback="1 2"\n', self.machine('7.8', '7.9', '7.10', recovery=False).menu)

    def test_a_single_kernel_leaves_grub_alone(self):
        self.assertEqual(self.machine('7.8').menu, '')


class BootHealthy(unittest.TestCase):
    """boot-healthy.sh reports only a worker that can be reached."""

    def report(self, *, inactive='', routes='default via 192.0.2.1 dev eth0', routes6=''):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        tools = Path(temporary.name)
        for name, body in {
            'systemctl': f'[ "$3" != "{inactive}.service" ]',
            'ip': f'case "$1" in -4) routes="{routes}";; -6) routes="{routes6}";; esac; [ -z "$routes" ] || echo "$routes"',
            'uname': 'echo 7.9',
            'python3': 'exit 1',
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
