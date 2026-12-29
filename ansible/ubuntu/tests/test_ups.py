"""A worker pauses while its UPS runs low, and always goes on afterwards."""
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import socketserver
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

UBUNTU = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('ups', UBUNTU / 'ups.py')
ups = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ups)
LIMITS = json.loads((UBUNTU / 'policy.json').read_text())['ups']['limits']
MINUTE, HOUR = 60, 3600


def said(status, charge=None, runtime=None):
    return {'ups.status': status, **({} if charge is None else {'battery.charge': str(charge)}),
            **({} if runtime is None else {'battery.runtime': str(runtime)})}


MAINS = said('OL CHRG', 100, 3600)
FULL = said('OB DISCHRG', 90, 3000)
LOW = said('OB DISCHRG', 49, 3000)


class Decisions(unittest.TestCase):
    """What the UPS says over time, and whether the work stands still."""

    def run_through(self, *stretches, every=15, state=None):
        """Each stretch is how long the UPS says what. Returns the state, and
        when the pauses began and ended."""
        now, state, turns = 100_000, state or {}, []
        start = now
        for seconds, answer in stretches:
            for _ in range(0, seconds, every):
                was = 'paused' in state
                state = ups.after(state, answer, now, LIMITS)
                if was != ('paused' in state):
                    turns.append(('ends' if was else 'begins', now - start))
                now += every
        return state, turns

    def test_the_mains_and_a_short_outage_change_nothing(self):
        for stretches in [[(HOUR, MAINS)], [(HOUR, MAINS), (10 * MINUTE, FULL), (HOUR, MAINS)]]:
            state, turns = self.run_through(*stretches)
            self.assertEqual((state, turns), ({}, []))

    def test_each_sign_of_a_low_battery_pauses_the_work(self):
        for answer in [LOW, said('OB LB', 90, 3000), said('OB', 90, 599), said('OB', runtime=599), said('OB', 49), said('OB')]:
            with self.subTest(answer=answer):
                state, turns = self.run_through((MINUTE, MAINS), (2 * MINUTE, answer))
                self.assertEqual(turns, [('begins', MINUTE + LIMITS['settleSeconds'])])

    def test_a_battery_with_enough_left_does_not(self):
        for answer in [said('OB', 50, 600), said('OB', 50), said('OB', runtime=600), said('OB', 90, 'unknown')]:
            with self.subTest(answer=answer):
                self.assertEqual(self.run_through((10 * MINUTE, answer))[1], [])

    def test_the_self_test_of_a_worn_battery_is_no_outage(self):
        self.assertEqual(self.run_through((HOUR, MAINS), (LIMITS['settleSeconds'], said('OB LB', 5, 10)), (HOUR, MAINS))[1], [])

    def test_the_work_goes_on_once_the_mains_have_held(self):
        state, turns = self.run_through((10 * MINUTE, LOW), (HOUR, MAINS))
        self.assertEqual(turns, [('begins', 30), ('ends', (10 + LIMITS['resumeMinutes']) * MINUTE)])
        self.assertEqual(state, {})

    def test_mains_that_come_and_go_do_not_start_the_work_each_time(self):
        flicker = [(2 * MINUTE, MAINS), (MINUTE, LOW)] * 20
        self.assertEqual(self.run_through((10 * MINUTE, LOW), *flicker)[1], [('begins', 30)])

    def test_a_ups_that_calls_an_outage_discharging_pauses_the_work_too(self):
        """Some keep saying OL when the mains fail."""
        self.assertEqual(self.run_through((MINUTE, MAINS), (10 * MINUTE, said('OL DISCHRG', 49, 3000)))[1],
                         [('begins', MINUTE + LIMITS['settleSeconds'])])

    def test_an_outage_after_a_pause_is_judged_anew(self):
        self.assertEqual([turn for turn, _ in self.run_through((HOUR, LOW), (HOUR, MAINS), (HOUR, LOW))[1]],
                         ['begins', 'ends', 'begins'])

    def test_a_ups_out_of_reach_in_an_outage_pauses_the_work(self):
        """Its worker or the switch between them lost power first."""
        state, turns = self.run_through((5 * MINUTE, FULL), (10 * MINUTE, None))
        self.assertEqual(turns, [('begins', 5 * MINUTE + LIMITS['settleSeconds'])])

    def test_a_ups_out_of_reach_otherwise_does_not(self):
        self.assertEqual(self.run_through((HOUR, MAINS), (24 * HOUR, None))[1], [])
        self.assertEqual(self.run_through((24 * HOUR, None))[1], [])

    def test_one_missed_answer_is_not_out_of_reach(self):
        self.assertEqual(self.run_through((5 * MINUTE, FULL), *[(15, None), (15, FULL)] * 20)[1], [])

    def test_no_pause_outlasts_a_battery_nobody_can_read(self):
        state, turns = self.run_through((HOUR, LOW), (24 * HOUR, None))
        self.assertEqual(turns, [('begins', 30), ('ends', HOUR + LIMITS['unseenMinutes'] * MINUTE)])

    def test_no_pause_outlasts_any_battery(self):
        """A UPS that stays on its battery for a day reports nonsense. It is
        believed again once it was on the mains."""
        state, turns = self.run_through((72 * HOUR, LOW), (HOUR, MAINS), (HOUR, LOW))
        self.assertEqual(turns, [('begins', 30), ('ends', LIMITS['distrustHours'] * HOUR), ('begins', 73 * HOUR + 30)])


class Server(socketserver.ThreadingTCPServer):
    allow_reuse_address = daemon_threads = True

    def __init__(self, answer):
        self.answer, self.asked = answer, []
        super().__init__(('127.0.0.1', 0), Conversation)


class Conversation(socketserver.StreamRequestHandler):
    def handle(self):
        self.server.asked.append(self.rfile.readline())
        self.wfile.write(self.server.answer.encode())


class Reading(unittest.TestCase):
    def read(self, answer):
        with Server(answer) as server:
            threading.Thread(target=server.serve_forever, args=[0.01], daemon=True).start()
            try:
                got = ups.read('127.0.0.1', server.server_address[1], seconds=2)
            finally:
                server.shutdown()
        self.assertEqual(server.asked, [b'LIST VAR ups\n'])
        return got

    def test_what_the_ups_says(self):
        self.assertEqual(self.read(
            'BEGIN LIST VAR ups\nVAR ups battery.charge "100"\nVAR ups ups.mfr "A \\"B\\" C"\nVAR ups ups.status "OL CHRG"\nEND LIST VAR ups\n'),
            {'battery.charge': '100', 'ups.mfr': 'A \\"B\\" C', 'ups.status': 'OL CHRG'})

    def test_a_ups_nobody_can_tell_about(self):
        for answer in ['ERR DATA-STALE\n', 'ERR DRIVER-NOT-CONNECTED\n', '',
                       'BEGIN LIST VAR ups\nVAR ups ups.status "WAIT"\nEND LIST VAR ups\n']:
            with self.subTest(answer=answer):
                self.assertIsNone(self.read(answer))

    def test_a_worker_that_is_not_there(self):
        with Server('') as server:
            port = server.server_address[1]
        self.assertIsNone(ups.read('127.0.0.1', port, seconds=2))


class Pause(unittest.TestCase):
    """What a run does to the services of the worker."""
    ACTIVE = ['agent-limits.path', 'docker.service', 'docker.socket', 'homelab-ups.timer', 'homelab-worker-pull.service',
              'homelab-worker-pull.timer', 'personal-fleet-connectivity-watchdog.timer', 'rollback.timer', 'site-check.service',
              'site.service', 'ssh.service', 'user@1000.service']
    GOES_ON = ['homelab-ups.timer', 'personal-fleet-connectivity-watchdog.timer', 'rollback.timer', 'ssh.service']
    # The agents and a converge stop after the others.
    LAST = ['homelab-worker-pull.service', 'user@1000.service']
    FIRST = sorted({*ACTIVE} - {*GOES_ON, *LAST})
    # What systemd stops with another unit and does not start with it, and the
    # property of the other that names it.
    ALONG = {'agent-limits.path': ('RequiredBy', 'user@1000.service'), 'docker.service': ('RequiredBy', 'docker.socket'),
             'homelab-worker-pull.service': ('RequiredBy', 'user@1000.service'),
             'site.service': ('BoundBy', 'docker.service'), 'site-check.service': ('ConsistsOf', 'site.service'),
             'broken.service': ('RequiredBy', 'docker.service')}

    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        self.active, self.log, self.status = self.root / 'active', self.root / 'log', self.root / 'status.json'
        # What waits for its start.
        self.queued = self.root / 'queued'
        self.queued.touch()
        self.lock = self.root / 'lock'
        self.lock.touch()
        self.log.touch()
        self.activate(*self.ACTIVE)
        self.now = 1000
        # A systemd of files: it shows, stops and starts the units in `active`.
        self.executable('systemctl', f'''#!{sys.executable}
from fnmatch import fnmatch
import sys
from pathlib import Path
root, along = Path({str(self.root)!r}), {self.ALONG!r}
verb, *names = [word for word in sys.argv[1:] if not word.startswith('--')]
units, queued = [(root / name).read_text().split() for name in ('active', 'queued')]
if (root / 'silent').exists() and verb == (root / 'silent').read_text():
    sys.exit(1)
if verb == 'show':
    known = sorted({{*units, *queued, *along}})
    # A pattern names what is loaded, a name also what does not exist.
    for unit in [unit for name in names for unit in ([unit for unit in known if fnmatch(unit, name)] if '*' in name else [name])]:
        print(f'Id={{unit}}', 'ActiveState=' + ('active' if unit in units else 'inactive'), 'Job=' + ('7' if unit in queued else ''),
              'Transient=' + ('yes' if unit == 'rollback.timer' else 'no'),
              *(f'{{kind}}=' + ' '.join(other for other in along if along[other] == (kind, unit)) for kind in ('RequiredBy', 'BoundBy', 'ConsistsOf')),
              '', sep='\\n')
    sys.exit()
with (root / 'log').open('a') as log:
    log.write(' '.join([verb, *sorted(names)]) + '\\n')
stops = lambda unit, name: name in (unit, *along.get(unit, ()))
for name in names:
    if verb == 'stop':
        units, queued = [unit for unit in units if not stops(unit, name)], [unit for unit in queued if not stops(unit, name)]
    elif name != 'gone.timer':
        units.append(name)
(root / 'active').write_text('\\n'.join(sorted({{*units}})))
(root / 'queued').write_text('\\n'.join(queued))
sys.exit(5 if 'gone.timer' in names else 0)
''')
        self.executable('runuser', f'#!/bin/sh\necho "save the work of $2" >> "{self.log}"\n')
        path = patch.dict(os.environ, {'PATH': f'{self.root}:/usr/bin:/bin'})
        path.start()
        self.addCleanup(path.stop)
        # The real one writes out all this machine has in memory.
        sync = patch.object(ups.os, 'sync')
        self.sync = sync.start()
        self.addCleanup(sync.stop)

    def executable(self, name, text):
        (self.root / name).write_text(text)
        (self.root / name).chmod(0o755)

    def activate(self, *names):
        self.active.write_text('\n'.join(names))

    def run_once(self, answer, later=15):
        """One run of the guard, `later` seconds after the one before."""
        self.now += later
        arguments = ['ups.py', '--host', 'worker-9', '--user', 'developer', '--uid', '1000', '--limits', json.dumps(LIMITS),
                     '--status', str(self.status), '--dpkg-lock', str(self.lock)]
        printed = io.StringIO()
        with (patch.object(sys, 'argv', arguments), patch.object(ups, 'read', return_value=answer),
              patch.object(ups.time, 'clock_gettime', return_value=self.now), contextlib.redirect_stdout(printed)):
            ups.main()
        return [json.loads(line)['event'] for line in printed.getvalue().splitlines()]

    def did(self):
        return self.log.read_text().splitlines()

    def pause(self):
        self.run_once(LOW)
        self.run_once(LOW, 30)

    def test_a_pause_stops_the_work_and_gives_everything_back(self):
        self.pause()
        self.assertEqual(self.did(), ['stop ' + ' '.join(self.FIRST), 'save the work of developer', 'stop ' + ' '.join(self.LAST)])
        self.assertEqual(self.active.read_text().split(), self.GOES_ON)
        self.assertEqual(self.sync.call_count, 2)
        self.run_once(LOW)
        self.assertEqual(len(self.did()), 3, 'nothing is left to stop')
        self.run_once(MAINS)
        self.assertEqual(self.run_once(MAINS, 5 * MINUTE), ['resumed'])
        self.assertEqual(self.active.read_text().split(), self.ACTIVE)
        self.run_once(MAINS)
        self.assertEqual(len(self.did()), 4, 'and it is started once')

    def test_what_waits_for_its_start_at_a_boot_goes_on_after_the_pause(self):
        """Stopping its socket takes Docker out of the queue."""
        self.activate(*self.GOES_ON, 'docker.socket')
        self.queued.write_text('docker.service homelab-actions-runner@1.service user@1000.service')
        self.pause()
        self.assertEqual((self.active.read_text().split(), self.queued.read_text()), (self.GOES_ON, ''))
        self.run_once(MAINS)
        self.run_once(MAINS, 5 * MINUTE)
        self.assertEqual(self.active.read_text().split(), sorted(
            [*self.GOES_ON, 'docker.service', 'docker.socket', 'homelab-actions-runner@1.service', 'user@1000.service']))

    def test_what_starts_during_a_pause_stops_too_and_goes_on_after_it(self):
        """By a login, an update, or a machine that still boots."""
        self.pause()
        self.activate(*self.GOES_ON, 'late.timer', 'user@1000.service')
        self.run_once(LOW)
        self.assertEqual(self.did()[-2:], ['stop late.timer', 'stop user@1000.service'])
        self.run_once(MAINS)
        self.run_once(MAINS, 5 * MINUTE)
        self.assertEqual(self.active.read_text().split(), sorted([*self.ACTIVE, 'late.timer']))

    def test_the_end_of_a_battery_is_not_spent_on_saving(self):
        """Nor the time in which nobody knows whether there is still a network."""
        for answer in [said('OB LB', 90, 3000), None]:
            with self.subTest(answer=answer):
                self.log.write_text('')
                self.activate(*self.ACTIVE)
                self.run_once(FULL)
                self.run_once(answer)
                self.assertEqual(self.run_once(answer, 30), ['paused'])
                self.assertEqual(self.did(), ['stop ' + ' '.join(self.FIRST), 'stop ' + ' '.join(self.LAST)])
                self.status.unlink()

    def test_a_pause_ends_although_systemd_did_not_answer_during_it(self):
        self.pause()
        (self.root / 'silent').write_text('show')
        self.assertEqual(self.run_once(MAINS), ['failed'])
        self.assertEqual(self.run_once(MAINS, 5 * MINUTE), ['resumed'])
        self.assertEqual(self.active.read_text().split(), self.ACTIVE)

    def install_packages(self):
        """Locks of one process never conflict: another one holds this."""
        apt = subprocess.Popen([sys.executable, '-c', 'import fcntl, sys\nlock = open(sys.argv[1], "w")\n'
                                'fcntl.lockf(lock, fcntl.LOCK_EX)\nprint(flush=True)\nsys.stdin.read()', str(self.lock)],
                               stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        apt.stdout.readline()
        return apt

    def test_a_package_install_ends_before_an_agent_or_a_converge_stops(self):
        with self.install_packages() as apt:
            self.run_once(LOW)
            self.assertEqual(self.run_once(LOW, 30), ['paused', 'waiting'])
            self.assertEqual(self.active.read_text().split(), sorted([*self.GOES_ON, *self.LAST]))
            apt.stdin.close()
        self.assertEqual(self.run_once(LOW), [])
        self.assertEqual(self.active.read_text().split(), self.GOES_ON)

    def test_a_package_install_that_hangs_does_not_use_up_the_battery(self):
        with self.install_packages():
            self.pause()
            self.assertEqual(self.run_once(LOW, LIMITS['installMinutes'] * MINUTE - 1), ['waiting'])
            self.assertEqual(self.run_once(LOW, 1), [])
            self.assertEqual(self.active.read_text().split(), self.GOES_ON)

    def test_no_pause_without_knowing_what_to_start_again(self):
        self.run_once(LOW)
        (self.root / 'silent').write_text('show')
        self.assertEqual(self.run_once(LOW, 30), ['failed'])
        self.assertEqual(self.active.read_text().split(), self.ACTIVE)
        (self.root / 'silent').unlink()
        self.assertEqual(self.run_once(LOW), ['paused'])
        self.assertEqual(self.active.read_text().split(), self.GOES_ON)

    def test_a_pause_that_was_cut_short_is_finished(self):
        with patch.object(ups, 'stop_work', side_effect=KeyboardInterrupt), self.assertRaises(KeyboardInterrupt):
            self.pause()
        self.assertEqual(self.active.read_text().split(), self.ACTIVE)
        self.run_once(LOW)
        self.assertEqual(self.active.read_text().split(), self.GOES_ON)
        self.run_once(MAINS)
        self.run_once(MAINS, 5 * MINUTE)
        self.assertEqual(self.active.read_text().split(), self.ACTIVE)

    def test_a_start_that_was_cut_short_is_made_again(self):
        self.pause()
        self.run_once(MAINS)
        with patch.object(ups, 'save', side_effect=KeyboardInterrupt), self.assertRaises(KeyboardInterrupt):
            self.run_once(MAINS, 5 * MINUTE)
        self.assertEqual(self.run_once(MAINS), ['resumed'])
        self.assertEqual(self.active.read_text().split(), self.ACTIVE)

    def test_a_start_systemd_does_not_take_is_made_again(self):
        self.pause()
        self.run_once(MAINS)
        (self.root / 'silent').write_text('start')
        self.assertEqual(self.run_once(MAINS, 5 * MINUTE), ['failed'])
        self.assertEqual(self.run_once(MAINS), ['failed'])
        (self.root / 'silent').unlink()
        self.assertEqual(self.run_once(MAINS), ['resumed'])
        self.assertEqual(self.active.read_text().split(), self.ACTIVE)

    def test_a_unit_that_is_gone_does_not_keep_the_others_from_starting(self):
        self.activate(*self.ACTIVE, 'gone.timer')
        self.pause()
        self.run_once(MAINS)
        self.assertEqual(self.run_once(MAINS, 5 * MINUTE), ['failed', 'resumed'])
        self.assertEqual(self.active.read_text().split(), self.ACTIVE)
        self.assertEqual(self.run_once(MAINS), [])

    def test_a_damaged_record_is_a_fresh_start(self):
        for text in ['', '[]', '{"state": 3}', '{']:
            with self.subTest(text=text):
                self.status.write_text(text)
                self.assertEqual(self.run_once(MAINS), [])
        self.status.write_text('{"state": {"paused": {}}}')
        self.run_once(MAINS)
        self.assertEqual(self.run_once(MAINS, 5 * MINUTE), ['resumed'])

    def test_what_the_check_reads(self):
        self.run_once({**MAINS, 'ups.load': '31', 'ups.serial': 'never shown'})
        report = json.loads(self.status.read_text())
        self.assertEqual(report['ups'], {'flags': ['CHRG', 'OL'], 'charge': 100, 'seconds': 3600, 'load': 31})
        self.assertEqual((report['unseenSeconds'], report['state']), (0, {}))
        self.assertEqual(self.status.stat().st_mode & 0o777, 0o644)
        self.run_once(said('OB'))
        self.assertEqual(json.loads(self.status.read_text())['ups'], {'flags': ['OB'], 'charge': None, 'seconds': None, 'load': None})
        self.run_once(MAINS)
        self.run_once(None)
        self.run_once(None, 400)
        report = json.loads(self.status.read_text())
        self.assertEqual((report['ups'], report['unseenSeconds']), (None, 400))


if __name__ == '__main__':
    unittest.main()
