"""Pause this worker while its UPS runs low, and go on when the mains are back.

Managed by personal converge (tasks/ups.yml) as homelab-ups.service, which
homelab-ups.timer starts every few seconds.

A worker never switches itself off. Not every UPS turns its outlets off and on
again when the mains return at the wrong moment, and a machine that is off then
stays off until somebody presses its button. The worker stops what works and
writes instead: the CI jobs, the containers, every timer, then the agents. An
idle machine draws less, so the battery lasts longer, and one that does run
empty cuts a machine with nothing left to lose. A package that is being
installed gets some minutes to finish: cut short, it could stay half installed.

Each worker decides for itself from what the UPS says. One without a cable to
it asks the worker that has one. A pause ends when the UPS has been on the
mains again for some minutes. It also ends when no battery could have lasted
that long: the UPS is then wrong or out of reach, and this worker has power.
"""
import argparse
import fcntl
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import time

PORT = 3493
WORK = ('*.timer', 'homelab-actions-runner@*.service', 'user@*.service', 'docker.socket', 'docker.service')
# This guard, and what lets somebody in while the network is broken.
GOES_ON = ('homelab-ups.timer', 'personal-fleet-connectivity-watchdog.timer')
# The agents and a converge: they have work to save, or install packages.
LAST = ('user@', 'homelab-worker-pull.service')
SHOWN = '--property=Id,ActiveState,Job,Transient,RequiredBy,BoundBy,ConsistsOf'


def flags(said):
    return set(said.get('ups.status', '').split())


def read(host, port=PORT, seconds=5):
    """What the UPS says of itself, or None when nobody can tell."""
    said = {}
    try:
        with socket.create_connection((host, port), seconds) as server:
            server.sendall(b'LIST VAR ups\n')
            for line in server.makefile(errors='replace'):
                if line.startswith(('END', 'ERR')):
                    break
                named = re.fullmatch(r'VAR ups (\S+) "(.*)"\n', line)
                if named:
                    said[named[1]] = named[2]
    except OSError:
        return None
    # On the mains (OL) or on its battery (OB). A driver that has only just
    # started knows neither.
    return said if flags(said) & {'OL', 'OB'} else None


def number(said, name):
    try:
        return float(said[name])
    except (KeyError, ValueError):
        return None


def low(said, limits):
    """Whether the battery is down to what this worker keeps for the pause. A
    UPS that names neither charge nor time left is taken to be low."""
    charge, seconds = number(said, 'battery.charge'), number(said, 'battery.runtime')
    if 'LB' in flags(said) or (charge is None and seconds is None):
        return True
    return (charge is not None and charge < limits['pausePercent']
            or seconds is not None and seconds < limits['pauseMinutes'] * 60)


def after(state, said, now, limits):
    """The state that follows. The work stands still while `paused` is in it.
    The others say since when the UPS is out of reach (`unseen`), on its battery
    (`battery`) or, during a pause, on the mains again (`mains`)."""
    state = dict(state)
    if said is None:
        gone = now - state.setdefault('unseen', now)
        if 'paused' in state:
            return state if gone < limits['unseenMinutes'] * 60 else {}
        # Last seen on its battery: what the network ran on may be gone.
        if 'battery' in state and gone >= limits['settleSeconds']:
            state['paused'] = {'since': now}
        return state
    state.pop('unseen', None)
    # Some UPSes never leave OL, and say that they discharge instead.
    if flags(said) & {'OB', 'DISCHRG'}:
        state.pop('mains', None)
        since = now - state.setdefault('battery', now)
        if since >= limits['distrustHours'] * 3600:
            state.pop('paused', None)
        elif since >= limits['settleSeconds'] and low(said, limits):
            state.setdefault('paused', {'since': now})
        return state
    state.pop('battery', None)
    if 'paused' in state and now - state.setdefault('mains', now) >= limits['resumeMinutes'] * 60:
        return {}
    return state


def say(event, **facts):
    print(json.dumps(dict(event=event, **facts)), flush=True)


def call(*command, seconds):
    """What a command prints, or None when it fails or takes longer."""
    try:
        done = subprocess.run(command, stdout=subprocess.PIPE, text=True, timeout=seconds)
        if done.returncode == 0:
            return done.stdout
        problem = f'exit {done.returncode}'
    except (OSError, subprocess.TimeoutExpired) as error:
        problem = type(error).__name__
    say('failed', command=' '.join(command[:2]), problem=problem)
    return None


def working():
    """What a pause stops and works now or waits for its start, or None when
    systemd does not say.

    What requires one of these stops with it, and does not start with it again,
    so it belongs to them. A transient unit, such as the timer of a rollback, is
    gone once it stopped, so it goes on."""
    units, asked = set(), WORK
    while asked:
        shown = call('systemctl', 'show', SHOWN, *asked, seconds=20)
        if shown is None:
            return None
        along = set()
        for block in filter(str.strip, shown.split('\n\n')):
            unit = dict(line.split('=', 1) for line in block.strip().splitlines())
            # At a boot, one that waits for the network is inactive and has a job.
            works = unit['ActiveState'] not in ('inactive', 'failed') or unit['Job']
            if works and unit['Id'] not in GOES_ON and unit['Transient'] != 'yes':
                units.add(unit['Id'])
                along |= {*f"{unit['RequiredBy']} {unit['BoundBy']} {unit['ConsistsOf']}".split()}
        asked = sorted(along - units)
    return sorted(units)


def installing(path):
    """A shared lock conflicts with the one apt and dpkg hold."""
    try:
        with open(path, 'rb') as lock:
            fcntl.lockf(lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
    except BlockingIOError:
        return True
    except OSError:
        return False
    return False


def stop(units):
    if units:
        call('systemctl', 'stop', *units, seconds=120)
        os.sync()


def stop_work(busy, given, saves, since):
    """Stops first what draws the most and has nothing to finish. Runs again
    while the pause lasts: a login or an update that was under way starts some
    of it anew."""
    last = [unit for unit in busy if unit.startswith(LAST)]
    stop([unit for unit in busy if unit not in last])
    if saves:
        call('runuser', '-u', given.user, '--', 'env', f'XDG_RUNTIME_DIR=/run/user/{given.uid}',
             'systemctl', '--user', 'start', 'personal-worker-wip-guard.service', seconds=120)
    if last and since < given.limits['installMinutes'] * 60 and installing(given.dpkg_lock):
        return say('waiting', reason='packages are being installed')
    stop(last)


def start(units):
    """Whether systemd took it. One unit that is gone fails the call, and the
    others start all the same."""
    return (not units or call('systemctl', 'start', '--no-block', *units, seconds=60) is not None
            or not {*units}.isdisjoint(working() or []))


def load(path):
    try:
        state = json.loads(path.read_text())['state']
        return state if isinstance(state, dict) else {}
    except (OSError, ValueError, KeyError, TypeError):
        return {}


def save(path, report):
    fresh = path.with_suffix('.tmp')
    fresh.write_text(json.dumps(report))
    fresh.chmod(0o644)
    fresh.replace(path)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--host', required=True)
    parser.add_argument('--port', type=int, default=PORT)
    parser.add_argument('--user', required=True)
    parser.add_argument('--uid', required=True)
    parser.add_argument('--limits', required=True, type=json.loads)
    parser.add_argument('--status', type=Path, default=Path('/run/homelab-ups/status.json'))
    parser.add_argument('--dpkg-lock', default='/var/lib/dpkg/lock-frontend')
    given = parser.parse_args()
    before = load(given.status)
    said = read(given.host, given.port)
    # Setting the clock does not move this one, and it begins with the machine.
    now = time.clock_gettime(time.CLOCK_BOOTTIME)
    state = after(before, said, now, given.limits)
    paused, was = 'paused' in state, 'paused' in before
    ups = said and dict(flags=sorted(flags(said)), charge=number(said, 'battery.charge'),
                        seconds=number(said, 'battery.runtime'), load=number(said, 'ups.load'))
    busy = working() if paused else []
    if paused and not was:
        if busy is None:
            # Nobody would know what to start again. The next run tries.
            return
        say('paused', ups=ups, units=len(busy))
    if paused:
        # What only starts now, because the machine still boots, belongs to them.
        state['paused']['units'] = sorted({*state['paused'].get('units', []), *(busy or [])})
    if was and not paused:
        units = before['paused'].get('units', [])
        if not start(units):
            return
        say('resumed', ups=ups, units=len(units))
    # Before the work stops: a run that is cut short is finished by the next.
    save(given.status, dict(sampledAt=int(time.time()), ups=ups,
                            unseenSeconds=int(now - state.get('unseen', now)), state=state))
    if paused:
        # Uncommitted work leaves this machine once more while the battery and
        # the network last. It did some minutes ago, so not at the battery's end.
        saves = not was and ups and 'LB' not in ups['flags']
        stop_work(busy or [], given, saves, now - state['paused'].get('since', now))


if __name__ == '__main__':
    main()
