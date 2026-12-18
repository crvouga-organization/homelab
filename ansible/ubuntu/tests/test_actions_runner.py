"""The runner helper rejects unsafe names and never prints a jit config."""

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

    def run_request(self, request, commands):
        stdout = io.StringIO()

        def fake_cmd(argv, timeout=None):
            commands.append(list(argv))
            if len(argv) >= 2 and argv[1] == 'is-active':
                started = any(item[1] == 'start' for item in commands[:-1])
                return 0 if started else 1
            return 0

        with (
            patch.object(actions.os, 'geteuid', return_value=0),
            patch.object(actions.os, 'chown', lambda *_args: None),
            patch.object(actions.pwd, 'getpwnam', return_value=FakeUser()),
            patch.object(actions, 'run_cmd', fake_cmd),
            patch.object(actions.sys, 'stdin', io.StringIO(json.dumps(request))),
            patch.object(actions.sys, 'stdout', stdout),
        ):
            self.assertEqual(actions.main(), 0)
        return stdout.getvalue()

    def test_rejects_a_name_that_escapes_the_instance_directory(self):
        commands = []
        text = self.run_request(
            {
                'op': 'apply',
                'start': [{'name': '../escape', 'jitconfig': 'JITSECRETVALUE'}],
                'stop': [],
            },
            commands,
        )
        self.assertIn('RUNNER_REQUEST', text)
        self.assertNotIn('JITSECRETVALUE', text)
        self.assertEqual(commands, [])
        self.assertFalse((self.root.parent / 'escape').exists())

    def test_apply_stdout_does_not_contain_the_jit_config(self):
        commands = []
        text = self.run_request(
            {
                'op': 'apply',
                'start': [
                    {'name': 'hl.worker-one.1', 'jitconfig': 'JITSECRETVALUE'}
                ],
                'stop': [],
            },
            commands,
        )
        self.assertNotIn('JITSECRETVALUE', text)
        self.assertIn('hl.worker-one.1', text)
        jit = self.root / 'instances' / 'hl.worker-one.1' / 'jitconfig'
        self.assertEqual(jit.read_text(), 'JITSECRETVALUE')

    def test_a_failed_start_removes_the_instance_directory(self):
        commands = []

        def fail(argv, timeout=None):
            commands.append(argv)
            return 1

        stdout = io.StringIO()
        with (
            patch.object(actions.os, 'geteuid', return_value=0),
            patch.object(actions.os, 'chown', lambda *_args: None),
            patch.object(actions.pwd, 'getpwnam', return_value=FakeUser()),
            patch.object(actions, 'run_cmd', fail),
            patch.object(
                actions.sys,
                'stdin',
                io.StringIO(
                    json.dumps(
                        {
                            'op': 'apply',
                            'start': [
                                {
                                    'name': 'hl.worker-one.1',
                                    'jitconfig': 'JITSECRETVALUE',
                                }
                            ],
                            'stop': [],
                        }
                    )
                ),
            ),
            patch.object(actions.sys, 'stdout', stdout),
        ):
            self.assertEqual(actions.main(), 0)
        text = stdout.getvalue()
        self.assertIn('RUNNER_START_FAILED', text)
        self.assertNotIn('JITSECRETVALUE', text)
        self.assertFalse((self.root / 'instances' / 'hl.worker-one.1').exists())


if __name__ == '__main__':
    unittest.main()
