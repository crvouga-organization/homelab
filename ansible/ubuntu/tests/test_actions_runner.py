"""The runner helper rejects unsafe names, keeps runners enabled across reboots,
handles .NET UTF-8 BOMs and config drift, and never prints a registration token.
"""

import importlib.util
import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch


SCRIPT = Path(__file__).resolve().parents[1] / 'actions-runner.py'
spec = importlib.util.spec_from_file_location('actions_runner', SCRIPT)
actions = importlib.util.module_from_spec(spec)
spec.loader.exec_module(actions)


class FakeUser:
    pw_uid = 1
    pw_gid = 1


class ActionsRunnerHelper(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        actions.ROOT = self.root
        install = self.root / 'install'
        install.mkdir()
        (install / 'run.sh').write_text('#!/bin/sh\n')
        (install / 'config.sh').write_text('#!/bin/sh\n')

    def seed_instance(
        self,
        index='1',
        name='example--homelab--worker-one--1',
        url='https://github.com/example-org',
        *,
        bom=False,
        credentials=True,
        meta=True,
    ):
        dest = self.root / 'instances' / index
        dest.mkdir(parents=True, exist_ok=True)
        (dest / 'run.sh').write_text('#!/bin/sh\n')
        if credentials:
            (dest / '.credentials').write_text('{}')
        runner_json = json.dumps({'agentName': name, 'gitHubUrl': url})
        encoding = 'utf-8-sig' if bom else 'utf-8'
        (dest / '.runner').write_text(runner_json, encoding=encoding)
        if meta is True:
            meta = {
                'name': name,
                'url': url,
                'group': 'homelab',
                'labels': ['homelab', 'worker-one'],
            }
        if meta is not None:
            (dest / actions.META_FILE).write_text(json.dumps(meta))
        return dest

    def run_request(
        self,
        request,
        commands,
        configured=None,
        stop_code=0,
        enabled_code=None,
    ):
        stdout = io.StringIO()

        def fake_cmd(argv, timeout=None):
            commands.append(list(argv))
            if argv[0] == 'sync':
                self.synced = {path.name for path in Path(argv[-1]).iterdir()}
            if len(argv) >= 2 and argv[1] == 'stop':
                return stop_code
            if len(argv) >= 2 and argv[1] == 'is-active':
                enabled = any(item[1] == 'enable' for item in commands[:-1])
                return 0 if enabled else 1
            if len(argv) >= 2 and argv[1] == 'is-enabled':
                if enabled_code is not None:
                    return enabled_code
                enabled = any(item[1] == 'enable' for item in commands[:-1])
                return 0 if enabled else 1
            return 0

        def fake_run(argv, cwd, user, group, stdout, stderr, timeout, check):
            commands.append(list(argv))
            if configured is not None and argv[0:2] == ['./config.sh', '--unattended']:
                (Path(cwd) / '.runner').write_text(
                    json.dumps({'agentName': configured}),
                    encoding='utf-8-sig',
                )
                (Path(cwd) / '.credentials').write_text('{}')

            class Completed:
                returncode = 0

            return Completed()

        with (
            patch.object(actions.os, 'geteuid', return_value=0),
            patch.object(actions.os, 'lchown', lambda *_args: None),
            patch.object(actions.pwd, 'getpwnam', return_value=FakeUser()),
            patch.object(actions, 'run_cmd', fake_cmd),
            patch.object(actions.subprocess, 'run', fake_run),
            patch.object(actions.sys, 'stdin', io.StringIO(json.dumps(request))),
            patch.object(actions.sys, 'stdout', stdout),
        ):
            self.assertEqual(actions.main(), 0)
        return stdout.getvalue()

    def request(
        self,
        index='1',
        name='example--homelab--worker-one--1',
        labels=None,
        group='homelab',
    ):
        return {
            'op': 'ensure',
            'url': 'https://github.com/example-org',
            'token': 'REGSECRETVALUE',
            'labels': labels or ['homelab', 'worker-one'],
            'group': group,
            'runners': [{'index': index, 'name': name}],
        }

    def test_rejects_an_index_that_escapes_the_instance_directory(self):
        commands = []
        text = self.run_request(
            self.request(index='../escape', name='example--homelab--worker-one--1'),
            commands,
        )
        self.assertIn('RUNNER_REQUEST', text)
        self.assertNotIn('REGSECRETVALUE', text)
        self.assertEqual(commands, [])
        self.assertFalse((self.root.parent / 'escape').exists())

    def test_stdout_does_not_contain_the_registration_token(self):
        commands = []
        text = self.run_request(
            self.request(), commands, configured='example--homelab--worker-one--1'
        )
        self.assertNotIn('REGSECRETVALUE', text)
        self.assertIn('example--homelab--worker-one--1', text)
        self.assertTrue((self.root / 'instances' / '1' / 'run.sh').is_file())
        self.assertTrue((self.root / 'instances' / '1' / actions.META_FILE).is_file())
        configured = any(
            item[:2] == ['./config.sh', '--unattended'] for item in commands
        )
        self.assertTrue(configured)

    def test_a_runner_that_already_has_the_name_and_bom_is_not_registered_again(self):
        self.seed_instance(bom=True)
        commands = []
        text = self.run_request(self.request(), commands)
        self.assertNotIn('REGSECRETVALUE', text)
        self.assertFalse(any(item[:1] == ['./config.sh'] for item in commands))
        self.assertIn('example--homelab--worker-one--1', text)

    def test_default_group_never_starts_a_runner(self):
        commands = []
        text = self.run_request(self.request(group='dEfAuLt'), commands)
        self.assertIn('RUNNER_REQUEST', text)
        self.assertEqual(commands, [])

    def test_a_runner_without_group_metadata_needs_registration(self):
        self.seed_instance(meta=None)
        commands = []
        request = self.request()
        del request['token']
        body = json.loads(self.run_request(request, commands))
        self.assertTrue(body['configure'])
        self.assertEqual(commands, [])

    def test_missing_credentials_triggers_reconfiguration(self):
        self.seed_instance(credentials=False)
        commands = []
        request = self.request()
        del request['token']
        text = self.run_request(request, commands)
        body = json.loads(text)
        self.assertIs(body.get('configure'), True)

    def test_label_drift_stops_existing_unit_and_reconfigures(self):
        self.seed_instance(
            meta={
                'name': 'example--homelab--worker-one--1',
                'url': 'https://github.com/example-org',
                'group': 'homelab',
                'labels': ['homelab', 'worker-one'],
            }
        )
        commands = []
        text = self.run_request(
            self.request(labels=['homelab', 'worker-one', 'gpu']),
            commands,
            configured='example--homelab--worker-one--1',
        )
        body = json.loads(text)
        self.assertTrue(body['ok'])
        self.assertNotIn('REGSECRETVALUE', text)
        stop_idx = commands.index(['systemctl', 'stop', actions.unit_name('1')])
        cfg_idx = next(
            i for i, item in enumerate(commands) if item[:1] == ['./config.sh']
        )
        self.assertLess(stop_idx, cfg_idx)

    def test_a_new_runner_is_on_the_drive_before_its_metadata_says_so(self):
        name = 'example--homelab--worker-one--1'
        text = self.run_request(self.request(), [], configured=name)
        self.assertTrue(json.loads(text)['ok'])
        self.assertLessEqual({'run.sh', '.runner', '.credentials'}, self.synced)
        self.assertNotIn(actions.META_FILE, self.synced)
        self.assertTrue((self.root / 'instances/1' / actions.META_FILE).is_file())

    def test_fails_when_unit_is_not_enabled_for_boot(self):
        self.seed_instance()
        commands = []
        request = self.request()
        del request['token']
        text = self.run_request(request, commands, enabled_code=1)
        body = json.loads(text)
        self.assertFalse(body['ok'])
        self.assertEqual(body['error'], 'RUNNER_START_FAILED')

    def test_a_missing_runner_asks_to_be_configured(self):
        commands = []
        request = self.request()
        del request['token']
        text = self.run_request(request, commands)
        body = json.loads(text)
        self.assertIs(body.get('configure'), True)
        self.assertNotIn('REGSECRETVALUE', text)
        self.assertFalse(any(item[:1] == ['./config.sh'] for item in commands))
        self.assertFalse((self.root / 'instances' / '1').exists())

    def test_an_already_configured_runner_starts_without_a_token(self):
        self.seed_instance()
        commands = []
        request = self.request()
        del request['token']
        text = self.run_request(request, commands)
        body = json.loads(text)
        self.assertTrue(body['ok'])
        self.assertNotIn('configure', body)
        self.assertNotIn('REGSECRETVALUE', text)
        self.assertFalse(any(item[:1] == ['./config.sh'] for item in commands))
        self.assertIn('example--homelab--worker-one--1', text)

    def test_a_failed_configure_removes_the_instance_directory(self):
        commands = []

        def fail(argv, cwd, user, group, stdout, stderr, timeout, check):
            commands.append(list(argv))

            class Completed:
                returncode = 1

            return Completed()

        stdout = io.StringIO()
        with (
            patch.object(actions.os, 'geteuid', return_value=0),
            patch.object(actions.os, 'lchown', lambda *_args: None),
            patch.object(actions.pwd, 'getpwnam', return_value=FakeUser()),
            patch.object(actions, 'run_cmd', lambda *_args, **_kwargs: 0),
            patch.object(actions.subprocess, 'run', fail),
            patch.object(
                actions.sys, 'stdin', io.StringIO(json.dumps(self.request()))
            ),
            patch.object(actions.sys, 'stdout', stdout),
        ):
            self.assertEqual(actions.main(), 0)
        text = stdout.getvalue()
        self.assertIn('RUNNER_START_FAILED', text)
        self.assertNotIn('REGSECRETVALUE', text)
        self.assertFalse((self.root / 'instances' / '1').exists())

    def test_an_old_instance_directory_is_removed(self):
        old = self.root / 'instances' / 'hl.worker-one.1'
        old.mkdir(parents=True)
        commands = []
        text = self.run_request(
            self.request(), commands, configured='example--homelab--worker-one--1'
        )
        self.assertNotIn('REGSECRETVALUE', text)
        self.assertFalse(old.exists())
        self.assertTrue((self.root / 'instances' / '1').is_dir())

    def test_an_old_directory_is_removed_when_its_unit_cannot_be_stopped(self):
        old = self.root / 'instances' / 'hl.worker-one.1'
        old.mkdir(parents=True)
        commands = []
        text = self.run_request(
            self.request(),
            commands,
            configured='example--homelab--worker-one--1',
            stop_code=1,
        )
        self.assertNotIn('REGSECRETVALUE', text)
        self.assertFalse(old.exists())


if __name__ == '__main__':
    unittest.main()
