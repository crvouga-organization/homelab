"""The connectivity watchdog restarts the network, then reboots, and never invents a clock."""
import json
import os
import stat
import subprocess
import tempfile
import unittest
from pathlib import Path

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
        self.reboot = self.executable(
            'reboot', '#!/bin/sh\nprintf "reboot\\n" >> "$FAKE_LOG"\n'
        )
        self.uptime = self.root / 'uptime'
        self.uptime.write_text('3600 0\n')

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
                '--uptime', str(self.uptime),
                '--now', str(now),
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

    def test_a_long_outage_restarts_once(self):
        self.invoke(OFFLINE, now=1_000)
        again = self.invoke(OFFLINE, now=1_000 + 10 * 60)
        self.assertIn('restarted tailscaled.service', again.stdout)
        self.assertEqual(self.actions().count('restart tailscaled.service'), 1)
        third = self.invoke(OFFLINE, now=1_000 + 11 * 60)
        self.assertIn('waiting', third.stdout)
        self.assertEqual(self.actions().count('restart tailscaled.service'), 1)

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
