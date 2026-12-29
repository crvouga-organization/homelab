"""The connectivity watchdog restarts the network, then reboots, and never invents a clock."""
import fcntl
import importlib.util
import json
import os
import re
import stat
import subprocess
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[1] / 'connectivity-watchdog.py'
ONLINE = '{"BackendState":"Running","Self":{"Online":true}}\n'
LOGIN = '{"BackendState":"NeedsLogin"}\n'
# tailscaled that does not answer: a fault of the worker itself.
OFFLINE = ''


class ConnectivityWatchdog(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.state = self.root / 'state.json'
        self.log = self.root / 'actions'
        self.status = self.root / 'status.json'
        self.tailscale = self.executable('tailscale', '#!/bin/sh\n[ -s "$FAKE_STATUS" ] && cat "$FAKE_STATUS"\n')
        self.systemctl = self.executable(
            'systemctl', '#!/bin/sh\nprintf "systemctl %s\\n" "$*" >> "$FAKE_LOG"\n'
        )
        self.ip = self.executable(
            'ip', '#!/bin/sh\necho "default via 192.0.2.1 dev eth0"\n'
        )
        self.virt = self.executable('virt', '#!/bin/sh\nexit 1\n')
        self.nft = self.executable('nft', '#!/bin/sh\nexit 0\n')
        self.reboot = self.executable(
            'reboot', '#!/bin/sh\nprintf "reboot\\n" >> "$FAKE_LOG"\n'
        )
        self.uptime = self.root / 'uptime'
        self.uptime.write_text('3600 0\n')
        self.dpkg_lock = self.root / 'lock-frontend'
        self.dpkg_lock.touch()
        self.ups = self.root / 'ups.json'

    def executable(self, name, text):
        path = self.root / name
        path.write_text(text)
        path.chmod(path.stat().st_mode | stat.S_IEXEC)
        return path

    def invoke(self, body, now, restart=10, reboot=30, min_uptime=20):
        self.status.write_text(body)
        env = os.environ.copy()
        env.update(FAKE_STATUS=str(self.status), FAKE_LOG=str(self.log))
        return subprocess.run(
            [
                'python3', str(SCRIPT),
                '--state', str(self.state),
                '--restart-after-minutes', str(restart),
                '--reboot-after-minutes', str(reboot),
                '--reboots', str(self.root / 'reboots.json'),
                '--reboot-backoff-max-minutes', '1440',
                '--min-uptime-minutes', str(min_uptime),
                '--lan-ssh-minutes', '5',
                '--nft', str(self.nft),
                '--uptime', str(self.uptime),
                '--ups-status', str(self.ups),
                '--ups-silent-minutes', '10',
                '--dpkg-lock', str(self.dpkg_lock),
                *([] if now is None else ['--now', str(now)]),
                '--tailscale-status-command', str(self.tailscale),
                '--systemctl', str(self.systemctl),
                '--ip-command', str(self.ip),
                '--detect-virt-command', str(self.virt),
                '--reboot-command', str(self.reboot),
            ],
            capture_output=True, text=True, env=env, check=False,
        )

    def actions(self):
        return self.log.read_text() if self.log.exists() else ''

    def test_online_clears_an_outage_and_does_not_restart(self):
        self.state.write_text('{"firstOfflineAt": 1}')
        result = self.invoke(ONLINE, now=500)
        self.assertEqual(result.returncode, 0)
        self.assertFalse(self.state.exists())
        self.assertNotIn('systemctl', self.actions())

    def test_login_required_is_left_alone(self):
        result = self.invoke(LOGIN, now=500)
        self.assertEqual(result.returncode, 0)
        self.assertIn('unauthenticated', result.stdout)
        self.assertNotIn('systemctl', self.actions())

    def test_a_short_outage_waits(self):
        result = self.invoke(OFFLINE, now=1_000)
        self.assertEqual(result.returncode, 0)
        self.assertIn('waiting', result.stdout)
        self.assertEqual(json.loads(self.state.read_text())['firstOfflineAt'], 1000)
        self.assertNotIn('systemctl', self.actions())

    def test_legacy_wall_clock_state_starts_a_fresh_monotonic_grace_period(self):
        self.state.write_text(json.dumps({'firstOfflineAt': time.time() - 3600}))
        start = time.monotonic()
        result = self.invoke(OFFLINE, now=None)
        self.assertEqual(result.returncode, 0)
        self.assertEqual(self.actions(), '')
        first = json.loads(self.state.read_text())['firstOfflineAt']
        self.assertLessEqual(start, first)
        self.assertLessEqual(first, time.monotonic())

    def test_a_long_outage_restarts_once(self):
        self.invoke(OFFLINE, now=1_000)
        again = self.invoke(OFFLINE, now=1_000 + 10 * 60)
        self.assertIn('restarted tailscaled.service', again.stdout)
        self.assertEqual(self.actions().count('restart tailscaled.service'), 1)
        third = self.invoke(OFFLINE, now=1_000 + 11 * 60)
        self.assertIn('waiting', third.stdout)
        self.assertEqual(self.actions().count('restart tailscaled.service'), 1)

    def test_a_firewall_that_refuses_the_private_networks_does_not_stop_the_recovery(self):
        for nft in ('#!/bin/sh\nexit 1\n', None):
            with self.subTest(nft=nft):
                self.nft.write_text(nft) if nft else self.nft.unlink()
                self.state.write_text('{"firstOfflineAt": 0}')
                result = self.invoke(OFFLINE, now=700)
                self.assertNotIn('SSH', result.stdout)
                self.assertIn('restarted tailscaled.service', result.stdout)

    def test_an_unreadable_route_table_is_not_a_lost_route(self):
        self.ip.write_text('#!/bin/sh\n[ "$1" = -4 ]\n')
        self.state.write_text('{"firstOfflineAt": 1}')
        result = self.invoke('{"BackendState":"Running","Self":{"Online":false}}', now=3600)
        self.assertEqual(result.returncode, 0)
        self.assertFalse(self.state.exists())
        self.assertEqual(self.actions(), '')

    def test_only_a_wedged_tailscaled_is_restarted_if_routes_are_unknown(self):
        self.ip.unlink()
        self.invoke(OFFLINE, now=1_000)
        result = self.invoke(OFFLINE, now=1_600)
        self.assertEqual(result.returncode, 0)
        self.assertEqual(self.actions(), 'systemctl restart tailscaled.service\n')

    def test_a_failed_restart_is_not_reported_as_success(self):
        self.systemctl.write_text('#!/bin/sh\nexit 1\n')
        self.invoke(OFFLINE, now=1_000)
        result = self.invoke(OFFLINE, now=1_600)
        self.assertNotIn('restarted tailscaled.service', result.stdout)
        self.assertIn('restarted none', result.stdout)

    def test_a_network_reboot_waits_for_the_package_transaction_to_finish(self):
        self.invoke(OFFLINE, now=1_000)
        with self.dpkg_lock.open('w') as lock:
            fcntl.lockf(lock, fcntl.LOCK_EX)
            result = self.invoke(OFFLINE, now=2_800)
            self.assertIn('package manager', result.stdout)
            self.assertEqual(self.actions(), '')
            self.assertFalse((self.root / 'reboots.json').exists())
        self.invoke(OFFLINE, now=2_860)
        self.assertEqual(self.actions(), 'reboot\n')

    def test_a_worker_on_the_battery_of_its_ups_is_not_rebooted(self):
        """The router is out too, and a start would run all the work once more."""
        for state in [{'battery': 1}, {'paused': {'since': 1}, 'mains': 2}]:
            with self.subTest(state=state):
                self.state.write_text('{"firstOfflineAt": 0}')
                self.ups.write_text(json.dumps({'sampledAt': time.time(), 'state': state}))
                result = self.invoke(OFFLINE, now=2_000)
                self.assertIn('running on a UPS battery, deferring reboot', result.stdout)
                self.assertNotIn('reboot', self.actions())

    def test_a_ups_on_the_mains_or_a_guard_that_no_longer_runs_defers_nothing(self):
        now = time.time()
        for said in [{'sampledAt': now, 'state': {}}, {'sampledAt': now, 'state': {'unseen': 1}},
                     {'sampledAt': now - 601, 'state': {'battery': 1}}, {'state': {'battery': 1}}, {'sampledAt': now}, None]:
            with self.subTest(said=said):
                self.log.unlink(missing_ok=True)
                self.state.write_text('{"firstOfflineAt": 0}')
                self.ups.write_text(json.dumps(said))
                self.invoke(OFFLINE, now=2_000)
                self.assertIn('reboot', self.actions())
                (self.root / 'reboots.json').unlink()

    def test_reboot_waits_for_minimum_uptime_and_skips_a_container(self):
        self.invoke(OFFLINE, now=1_000)
        self.uptime.write_text('60 0\n')
        early = self.invoke(OFFLINE, now=1_000 + 30 * 60)
        self.assertIn('deferring reboot', early.stdout)
        self.assertNotIn('reboot', self.actions())
        self.uptime.write_text('3600 0\n')
        self.virt.write_text('#!/bin/sh\nexit 0\n')
        contained = self.invoke(OFFLINE, now=1_000 + 31 * 60)
        self.assertIn('container cannot reboot', contained.stdout)
        self.assertNotIn('reboot', self.actions())
        self.virt.write_text('#!/bin/sh\nexit 1\n')
        done = self.invoke(OFFLINE, now=1_000 + 32 * 60)
        self.assertEqual(done.returncode, 0)
        self.assertIn('reboot\n', self.actions())
        self.assertFalse(self.state.exists())

    def test_its_unit_outlasts_the_slowest_run(self):
        # systemd ends a longer run before it noted the restart of the network
        # manager. The next one would do the same, and never reach tailscaled.
        spec = importlib.util.spec_from_file_location('watchdog', SCRIPT)
        watchdog = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(watchdog)
        self.state.write_text('{"firstOfflineAt": 0}')
        spent = []

        def slowest(command, timeout, **_):
            # Every command answers in its last second, and with the answer
            # that asks for the most further commands.
            spent.append(timeout)
            failed = command[0] == 'tailscale' or 'is-active' in command or (
                'is-enabled' in command and 'NetworkManager.service' in command)
            return subprocess.CompletedProcess(command, int(failed), '', '')

        arguments = ['watchdog', '--state', str(self.state), '--restart-after-minutes', '5',
                     '--reboot-after-minutes', '30', '--reboots', str(self.root / 'reboots.json'),
                     '--reboot-backoff-max-minutes', '1440', '--min-uptime-minutes', '60',
                     '--lan-ssh-minutes', '5', '--ups-silent-minutes', '10', '--now', '600', '--tailscale-status-command', 'tailscale',
                     '--systemctl', 'systemctl', '--ip-command', 'ip', '--nft', 'nft']
        with patch.object(watchdog.subprocess, 'run', slowest), patch.object(watchdog.sys, 'argv', arguments):
            self.assertEqual(watchdog.main(), 0)
        self.assertIsNotNone(json.loads(self.state.read_text())['lastRestartAt'])
        unit = (SCRIPT.parent / 'tasks/services.yml').read_text().split('connectivityWatchdog.lanSshMinutes', 1)[1]
        limit = int(re.search(r'TimeoutStartSec=(\d+)s', unit)[1])
        self.assertGreater(limit, sum(spent) + 10)

    def test_a_boolean_timestamp_does_not_reboot_immediately(self):
        self.state.write_text('{"firstOfflineAt": true}')
        result = self.invoke(OFFLINE, now=1_000_000)
        self.assertIn('waiting', result.stdout)
        self.assertNotIn('reboot', self.actions())
        self.assertEqual(json.loads(self.state.read_text())['firstOfflineAt'], 1_000_000)

    def test_a_negative_timestamp_does_not_reboot_immediately(self):
        self.state.write_text('{"firstOfflineAt": -1}')
        result = self.invoke(OFFLINE, now=1_000_000)
        self.assertIn('waiting', result.stdout)
        self.assertNotIn('reboot', self.actions())
        self.assertNotIn('systemctl', self.actions())
        self.assertEqual(json.loads(self.state.read_text())['firstOfflineAt'], 1_000_000)


if __name__ == '__main__':
    unittest.main()
