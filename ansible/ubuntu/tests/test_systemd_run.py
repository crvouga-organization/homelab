"""systemd-run for agents: a unit an agent names itself joins the agent slice."""
from pathlib import Path
import subprocess
import tempfile
import unittest

SOURCE = Path(__file__).parents[1] / 'systemd-run.sh'
AGENT = '0::/user.slice/user-1.slice/app.slice/app-t3code.slice/app-t3code-agents.slice/homelab-tool-a.scope'
SLICE = '--slice=app-t3code-agents.slice'


class SystemdRun(unittest.TestCase):
    def arguments(self, cgroup, *argv):
        """What the real command is given, from a caller in this cgroup."""
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / 'cgroup').write_text(cgroup + '\n')
            (root / 'real').write_text('#!/bin/sh\nprintf "%s\\n" "$@"\n')
            (root / 'real').chmod(0o755)
            text = SOURCE.read_text()
            for before, after in (('/usr/bin/systemd-run', str(root / 'real')), ('/proc/$$/cgroup', str(root / 'cgroup'))):
                self.assertIn(before, text)
                text = text.replace('real=' + before, 'real=' + after).replace('"' + before + '"', '"' + after + '"')
            return subprocess.run(['/bin/sh', '-c', text, 'systemd-run', *argv], check=True, text=True,
                                  capture_output=True).stdout.splitlines()

    def test_a_unit_an_agent_names_joins_the_agent_slice(self):
        for argv in (['--user', '--unit=stack', 'sleep', '1'],
                     ['--unit', 'stack', '-p', 'MemoryMax=1G', '--user', '--', 'sleep', '1'],
                     ['--collect', '-d', '--user', '--scope', 'sh', '-c', 'echo "a  b"']):
            self.assertEqual(self.arguments(AGENT, *argv), [SLICE, *argv])

    def test_a_slice_the_caller_chose_comes_later_and_wins(self):
        argv = ['--user', '--slice=mine.slice', 'sleep', '1']
        self.assertEqual(self.arguments(AGENT, *argv), [SLICE, *argv])

    def test_every_other_call_is_unchanged(self):
        user = ['--user', '--unit=stack', 'sleep', '1']
        for cgroup, argv in ((AGENT.replace('homelab-tool-a', 't3code-terminal-a'), user),
                             ('0::/user.slice/user-1.slice/app.slice/t3code-headless.service', user),
                             ('0::/system.slice/cron.service', user),
                             (AGENT, ['--unit=stack', 'program', '--user']),
                             (AGENT, ['--unit', '--user', 'program']),
                             (AGENT, ['--user', '--version'][1:])):
            self.assertEqual(self.arguments(cgroup, *argv), argv)


if __name__ == '__main__':
    unittest.main()
