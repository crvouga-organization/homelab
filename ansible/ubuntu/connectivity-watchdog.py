#!/usr/bin/python3
"""Recover an unattended worker that loses tailnet or network connectivity.

Managed by homelab converge: ansible/ubuntu/tasks/services.yml installs it as
personal-fleet-connectivity-watchdog.service, started every minute by
personal-fleet-connectivity-watchdog.timer.

A remote worker with no physical console access can lose connectivity when
tailscaled wedges, NetworkManager drops Wi-Fi or DHCP, or a NIC/Wi-Fi driver
freezes while the kernel stays alive. This watchdog escalates in two bounded
stages, only on evidence of a fault on the worker itself, and never acts on an
unauthenticated node:

  1. Online (`BackendState == "Running"` and `Self.Online == true`): clears any
     recorded outage and the count of reboots, and exits 0.
  2. Unauthenticated (`NeedsLogin`, `NeedsMachineAuth`, `NoState`): clears any
     recorded outage and exits 0; auth state is never fixed by restarting or
     rebooting.
  3. Not online, but `tailscale status` answers and a default route exists
     or the route table cannot be read:
     nothing here is known to be broken, so this only says so. `Self.Online`
     is whether tailscaled has a map poll open to the coordination server, and
     nothing else: Tailscale 1.106.4 sets it from `health.GetInPollNetMap`
     (ipn/ipnlocal/local.go, ipn/ipnstate/ipnstate.go), and ends a poll that
     heard nothing for 120 seconds (control/controlclient/direct.go). It is
     false for as long as the coordination server or the way to it is down,
     while connections to peers go on working. A restart would end those.
  4. No default route, or `tailscale status` itself failing, for at least
     `--restart-after-minutes`: restarts `tailscaled` (and, when no default
     route exists, restarts the active network manager). Repeats at most once
     per `--restart-after-minutes` window.
  5. The same for at least `--reboot-after-minutes` AND uptime is at least
     `--min-uptime-minutes` (outside a container, with dpkg idle): reboots the worker so
     wedged network hardware or drivers come back cleanly. Every reboot that
     did not bring the worker online doubles the wait before the next one, up
     to `--reboot-backoff-max-minutes`. Without a default route that longest
     wait applies after the first one: the router is down, and a reboot of the
     worker does not repair it. `--reboots` keeps that count, and must be a
     file that survives a reboot; `--state` must be one that does not.
     While a UPS carries the worker (`--ups-status`), the mains are out and the
     router may be too: no reboot, which would start the work again on what is
     left of the battery.

Whatever the state but online, each run lets the private networks around the
worker reach SSH, which takes keys only, for the next `--lan-ssh-minutes`: a
worker that is signed out can only be repaired by somebody who gets in.
"""
import argparse
import fcntl
import json
import os
import subprocess
import sys
import time

UPTIME_PATH = '/proc/uptime'
UNAUTHENTICATED_STATES = frozenset({'NeedsLogin', 'NeedsMachineAuth', 'NoState'})
# RFC 1918. manager-key.yml limits the manager's key to the same.
PRIVATE_NETWORKS = ('10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16')


def say(message):
    print(message, flush=True)


def read_uptime_minutes(path):
    try:
        with open(path, encoding='utf-8') as handle:
            return float(handle.read().split()[0]) / 60.0
    except (OSError, ValueError, IndexError):
        return 0.0


def load_state(path):
    try:
        with open(path, encoding='utf-8') as handle:
            data = json.load(handle)
            return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def save_state(path, state):
    parent = os.path.dirname(path)
    if parent:
        os.makedirs(parent, exist_ok=True)
    tmp = f'{path}.tmp.{os.getpid()}'
    with open(tmp, 'w', encoding='utf-8') as handle:
        json.dump(state, handle)
    os.replace(tmp, path)


def moment(value, now):
    # bool is an int, so JSON true must not become a timestamp of 1.
    # A negative or non-finite value is not a clock and must not look like a long outage.
    if (
        isinstance(value, bool)
        or not isinstance(value, (int, float))
        or value != value
        or value < 0
        or value > now
    ):
        return None
    return value


def clear_state(path):
    try:
        os.remove(path)
    except FileNotFoundError:
        pass


def tailscale_state(command):
    """Return ('online', ...), ('unauthenticated', ...), ('unreachable', ...)
    when tailscaled answers without being online, or ('failed', ...) when it
    does not answer."""
    try:
        result = subprocess.run(
            command, capture_output=True, text=True, timeout=15
        )
    except (OSError, subprocess.SubprocessError) as error:
        return ('failed', f'tailscale status failed: {error.__class__.__name__}')
    if result.returncode != 0:
        return ('failed', f'tailscale status exited {result.returncode}')
    try:
        payload = json.loads(result.stdout)
    except ValueError:
        return ('failed', 'tailscale status returned unreadable JSON')
    if not isinstance(payload, dict):
        return ('failed', 'tailscale status returned unreadable JSON')
    backend = str(payload.get('BackendState') or '')
    if backend in UNAUTHENTICATED_STATES:
        return ('unauthenticated', f'tailscale BackendState={backend}')
    self_node = payload.get('Self')
    online = isinstance(self_node, dict) and self_node.get('Online') is True
    if backend == 'Running' and online:
        return ('online', 'tailscale Running and Online')
    return ('unreachable', f'tailscale BackendState={backend or "unknown"} Online={online}')


def open_lan_ssh(nft, minutes):
    """Name the private networks in the set firewall.nft.j2 admits to SSH.
    Nothing has to close it again: the kernel drops each entry when its time is
    up, after Tailscale came back or this script died."""
    entries = ', '.join(f'{network} timeout {round(minutes * 60)}s' for network in PRIVATE_NETWORKS)
    lan_ssh = 'inet personal_fleet lan_ssh'
    try:
        return subprocess.run(
            [*nft, '-f', '-'],
            input=f'flush set {lan_ssh}\nadd element {lan_ssh} {{ {entries} }}\n',
            capture_output=True,
            text=True,
            timeout=5,
        ).returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def has_default_route(ip_command):
    """Only two successful lookups can establish that both families lack a route."""
    unknown = False
    for family in ('-4', '-6'):
        try:
            result = subprocess.run(
                [*ip_command, family, 'route', 'show', 'default'],
                capture_output=True,
                text=True,
                timeout=5,
            )
            if result.returncode != 0:
                unknown = True
                continue
            # A route whose link lost its carrier stays listed, as "linkdown".
            if any(
                line.strip() and 'linkdown' not in line.split()
                for line in result.stdout.splitlines()
            ):
                return True
        except (OSError, subprocess.SubprocessError):
            unknown = True
    return None if unknown else False


def package_manager_busy(path):
    """A shared lock conflicts with apt/dpkg's exclusive frontend lock."""
    try:
        with open(path, 'rb') as lock:
            fcntl.lockf(lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
        return False
    except OSError:
        return True


def on_battery(path, silent_minutes):
    """Whether the guard of a worker on a UPS (ups.py) saw the mains fail. What
    it said long ago does not count: then it does not run."""
    said = load_state(path)
    state, sampled = said.get('state'), said.get('sampledAt')
    if not isinstance(state, dict) or not isinstance(sampled, (int, float)):
        return False
    return abs(time.time() - sampled) < silent_minutes * 60 and not {'battery', 'paused'}.isdisjoint(state)


def read_reboots(path):
    """How many reboots in a row did not bring the worker online."""
    count = load_state(path).get('reboots')
    if isinstance(count, bool) or not isinstance(count, int) or count < 0:
        return 0
    return count


def reboot_wait_minutes(first, longest, reboots, no_route):
    if no_route and reboots:
        return max(first, longest)
    # The exponent is bounded: past it the longest wait applies anyway.
    return max(first, min(first * 2 ** min(reboots, 32), longest))


def is_container(detect_virt_command):
    try:
        result = subprocess.run(
            [*detect_virt_command, '--container'],
            capture_output=True,
            text=True,
            timeout=5,
        )
        return result.returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def restart_network_services(systemctl, no_route):
    units = []
    if no_route:
        chosen = None
        for probe in ('is-active', 'is-enabled'):
            for unit in ('NetworkManager.service', 'systemd-networkd.service'):
                try:
                    check = subprocess.run(
                        [*systemctl, probe, unit],
                        capture_output=True,
                        text=True,
                        timeout=10,
                    )
                    if check.returncode == 0:
                        chosen = unit
                        break
                except (OSError, subprocess.SubprocessError):
                    continue
            if chosen:
                break
        if chosen:
            units.append(chosen)
    restarted = []
    for unit in [*units, 'tailscaled.service']:
        try:
            subprocess.run(
                [*systemctl, 'restart', unit], capture_output=True, timeout=30, check=True
            )
            restarted.append(unit)
        except (OSError, subprocess.SubprocessError):
            pass
    return restarted


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--state', required=True)
    parser.add_argument('--restart-after-minutes', type=float, required=True)
    parser.add_argument('--reboot-after-minutes', type=float, required=True)
    parser.add_argument('--reboots', required=True)
    parser.add_argument('--reboot-backoff-max-minutes', type=float, required=True)
    parser.add_argument('--min-uptime-minutes', type=float, required=True)
    parser.add_argument('--lan-ssh-minutes', type=float, required=True)
    parser.add_argument('--ups-status', default='/run/homelab-ups/status.json')
    parser.add_argument('--ups-silent-minutes', type=float, required=True)
    parser.add_argument('--uptime', default=UPTIME_PATH)
    parser.add_argument('--dpkg-lock', default='/var/lib/dpkg/lock-frontend')
    parser.add_argument('--now', type=float, default=None)
    parser.add_argument(
        '--tailscale-status-command',
        nargs='+',
        default=['/usr/bin/tailscale', 'status', '--json'],
    )
    parser.add_argument('--systemctl', nargs='+', default=['/usr/bin/systemctl'])
    parser.add_argument('--ip-command', nargs='+', default=['/usr/sbin/ip'])
    parser.add_argument('--nft', nargs='+', default=['/usr/sbin/nft'])
    parser.add_argument(
        '--detect-virt-command', nargs='+', default=['/usr/bin/systemd-detect-virt']
    )
    parser.add_argument(
        '--reboot-command', nargs='+', default=['/usr/bin/systemctl', 'reboot']
    )
    args = parser.parse_args()

    # Outage state lives in /run. NTP corrections must not skip the grace
    # period. moment() discards older wall-clock timestamps on migration.
    now = time.monotonic() if args.now is None else args.now
    status, detail = tailscale_state(args.tailscale_status_command)
    if status != 'online' and open_lan_ssh(args.nft, args.lan_ssh_minutes):
        say('Private networks can reach SSH until Tailscale is back.')
    if status in ('online', 'unauthenticated'):
        clear_state(args.state)
        # Only being online ends a run of reboots: tailscaled can say NoState
        # for a moment after each of them.
        if status == 'online':
            clear_state(args.reboots)
        say(f'Healthy ({status}): {detail}.')
        return 0
    routed = has_default_route(args.ip_command)
    if status == 'unreachable' and routed is not False:
        clear_state(args.state)
        say(
            f'Not connected to the coordination server ({detail}), and nothing on '
            'this worker is known to be broken: leaving it alone.'
        )
        return 0
    if routed is False:
        detail = f'no default route, {detail}'

    state = load_state(args.state)
    first_offline = moment(state.get('firstOfflineAt'), now)
    if first_offline is None:
        first_offline = now
        state = {'firstOfflineAt': first_offline, 'lastRestartAt': None}

    offline_minutes = (now - first_offline) / 60.0
    reboots = read_reboots(args.reboots)
    reboot_after = reboot_wait_minutes(
        args.reboot_after_minutes, args.reboot_backoff_max_minutes, reboots, routed is False
    )
    if offline_minutes >= reboot_after:
        uptime_minutes = read_uptime_minutes(args.uptime)
        if uptime_minutes < args.min_uptime_minutes:
            save_state(args.state, state)
            say(
                f'Offline for {int(offline_minutes)}m ({detail}); '
                f'uptime {int(uptime_minutes)}m below minimum {int(args.min_uptime_minutes)}m, deferring reboot.'
            )
            return 0
        if is_container(args.detect_virt_command):
            save_state(args.state, state)
            say(
                f'Offline for {int(offline_minutes)}m ({detail}); container cannot reboot host.'
            )
            return 0
        if package_manager_busy(args.dpkg_lock):
            say(f'Offline for {int(offline_minutes)}m ({detail}); package manager busy, deferring reboot.')
            return 0
        if on_battery(args.ups_status, args.ups_silent_minutes):
            say(f'Offline for {int(offline_minutes)}m ({detail}); running on a UPS battery, deferring reboot.')
            return 0
        clear_state(args.state)
        try:
            save_state(args.reboots, {'reboots': reboots + 1})
        except OSError as error:
            # A disk that cannot be written is one more reason to reboot, and
            # the minimum uptime still bounds how often.
            say(f'The count of reboots could not be kept: {error.__class__.__name__}.')
        say(
            f'Offline for {int(offline_minutes)}m ({detail}) with uptime {int(uptime_minutes)}m: rebooting.'
        )
        return subprocess.run(args.reboot_command).returncode

    last_restart = moment(state.get('lastRestartAt'), now)
    since_restart = None if last_restart is None else (now - last_restart) / 60.0
    if offline_minutes >= args.restart_after_minutes and (
        since_restart is None or since_restart >= args.restart_after_minutes
    ):
        restarted = restart_network_services(args.systemctl, no_route=routed is False)
        state['lastRestartAt'] = now
        save_state(args.state, state)
        say(
            f'Offline for {int(offline_minutes)}m ({detail}): restarted {", ".join(restarted) or "none"}.'
        )
        return 0

    save_state(args.state, state)
    say(f'Offline for {int(offline_minutes)}m ({detail}): waiting before recovery.')
    return 0


if __name__ == '__main__':
    sys.exit(main())
