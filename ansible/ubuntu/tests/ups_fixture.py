"""What `boot` of the disposable VM does on a UPS. NUT simulates the UPS. The
rest is the worker's own: its UPS server, its guard and the work a pause stops."""
import json
from pathlib import Path
import re

POLICY = json.loads((Path(__file__).resolve().parents[1] / 'policy.json').read_text())['ups']
# The cable is plugged into this worker. The waits are shorter than an outage asks for.
DECLARED = {'worker_ups_host': 'localhost', 'worker_ups_shared': False,
            'ups': {**POLICY, 'limits': {**POLICY['limits'], 'settleSeconds': 5, 'resumeMinutes': 1}}}
# What baseline.yml does about a UPS, alone.
PLAY = [{'hosts': 'localhost', 'connection': 'local', 'become': True, 'vars_files': ['policy.json'], 'tasks': [
    {'import_tasks': 'tasks/release.yml'},
    {'import_tasks': 'tasks/ups-off.yml'},
    {'import_tasks': 'tasks/ups.yml', 'when': "worker_ups_host != ''"}]}]
# A CI job that takes its time to stop.
RUNNER = '''[Service]
ExecStart=/usr/bin/sleep infinity
ExecStop=/usr/bin/sleep 20
[Install]
WantedBy=multi-user.target
'''
# Stands in for what saves uncommitted work, which only a whole converge installs.
SAVER = '''[Service]
Type=oneshot
ExecStart=/usr/bin/touch %h/saved
'''
# `work` names what a pause stops, `missing` what worked before the first outage
# and does not now, but for the guard, which goes with its UPS.
SHELL = '''set -eu
units() { systemctl list-units --plain --no-legend --state=active "$@" | cut -d' ' -f1 | sort; }
work() { units '*.timer' 'homelab-actions-runner@*' 'user@*' 'docker.*' | grep -vxE '(homelab-ups|personal-fleet-connectivity-watchdog|rollback).timer' || true; }
before() { units '*.timer' '*.path' 'homelab-actions-runner@*' 'user@*' 'docker.*'; }
missing() { comm -23 ups-before <(before) | grep -vx homelab-ups.timer || true; }
says() { printf '%s\\n' "ups.status: $1" "battery.charge: $2" | sudo tee /etc/nut/simulated.dev >/dev/null; }
within() {
  for _ in $(seq "$1"); do
    if eval "$2"; then return; fi
    sleep 1
  done
  echo "not within $1 seconds: $2"
  work
  cat /run/homelab-ups/status.json
  sudo journalctl --boot --no-pager --lines 40 --unit 'homelab-ups*' --unit 'nut-*'
  return 1
}
'''


def test_ups(ssh, run, wait_for, power_cycle):
    """Three outages. In the first the mains are back before everything has
    stopped, the second empties the battery, and the UPS is gone in the third."""

    def shell(script):
        return run(ssh + ['. ./ups.sh\n' + script])

    def apply(**changed):
        variables = {'development_user': 'fleettest', 'development_uid': 1000, **DECLARED, **changed}
        done = run(ssh + [f"cd baseline && ansible-playbook ups.yml --extra-vars '{json.dumps(variables)}'"])
        return int(re.search(r'changed=(\d+)', done.stdout)[1])

    def report():
        return json.loads(run(ssh + ['cat /run/homelab-ups/status.json']).stdout)

    run(ssh + ['cat > baseline/ups.yml'], input=json.dumps(PLAY))
    run(ssh + ['cat > ups.sh'], input=SHELL)
    run(ssh + ['sudo tee /etc/systemd/system/homelab-actions-runner@slow.service >/dev/null && sudo systemctl daemon-reload && '
               'sudo systemctl enable --now homelab-actions-runner@slow.service'], input=RUNNER)
    run(ssh + ['mkdir -p .config/systemd/user && cat > .config/systemd/user/personal-worker-wip-guard.service && systemctl --user daemon-reload'], input=SAVER)
    assert apply() == 0, 'a second converge of a worker whose UPS is not plugged in changed something'
    unplugged = report()
    assert unplugged['ups'] is None and list(unplugged['state']) == ['unseen'], f'without a UPS the guard says {unplugged}'
    shell('''says OL 100
sudo sed -i -e 's/driver = .*/driver = dummy-ups/' -e 's/port = .*/port = simulated.dev/' /etc/nut/ups.conf
sudo systemctl restart nut-driver@ups.service nut-server.service
within 60 'grep -q OL /run/homelab-ups/status.json'
before > ups-before
for unit in docker.service docker.socket homelab-actions-runner@slow.service homelab-worker-pull.timer personal-fleet-agent-limits.path user@1000.service; do
  grep -qx "$unit" ups-before
done
sudo systemd-run --quiet --unit=rollback --on-active=1h true
says OB 40
within 90 'test "$(systemctl is-active homelab-actions-runner@slow.service)" = deactivating'
says OL 40
within 60 'test -z "$(work)"'
systemctl is-active --quiet rollback.timer
systemctl is-active --quiet personal-fleet-connectivity-watchdog.timer
test -e saved
within 180 'test -z "$(missing)"'
''')
    assert report()['state'] == {}, 'the work goes on and the pause is still recorded'
    print(json.dumps({'passed': ['on a low UPS battery the guest pauses its work, and goes on although the mains came back before all of it had stopped']}), flush=True)
    shell('''says OB 40
within 90 'test -z "$(work)"'
''')
    # The guest still answers, and says why it stands still.
    assert 'paused' in report()['state'], 'the work stopped and no pause is recorded'
    shell("says 'OL CHRG' 5\nsudo sync")
    power_cycle()
    wait_for(ssh, '. ./ups.sh && test -z "$(missing)"', 300, 'the work did not start again after the battery had run empty')
    wait_for(ssh, 'grep -q CHRG /run/homelab-ups/status.json', 180, 'the guest does not read its UPS after a start')
    assert report()['state'] == {}, 'a UPS that charges on the mains paused the work'
    shell('''says OB 40
within 90 'test -z "$(work)"'
sudo rm /etc/nut/simulated.dev
''')
    assert apply(worker_ups_host='') > 0, 'a worker that has no UPS any more kept its server and its guard'
    wait_for(ssh, '. ./ups.sh && test -z "$(missing)"', 60, 'the pause outlasted the UPS')
    run(ssh + ['sudo systemctl disable --now homelab-actions-runner@slow.service && sudo rm /etc/systemd/system/homelab-actions-runner@slow.service'])
    left = run(ssh + ["systemctl list-unit-files --no-legend 'nut*' 'homelab-ups*'; "
                      "ls -d /etc/nut* /run/homelab-ups* /usr/local/lib/homelab-ups* /etc/systemd/system/nut* /etc/systemd/system/*/nut* /etc/systemd/system/*homelab-ups* 2>/dev/null || true"]).stdout
    assert left == '', f'a worker that has no UPS any more still has {left}'
    assert apply(worker_ups_host='') == 0, 'a second converge of a worker without a UPS changed something'
    print(json.dumps({'passed': ['a UPS battery that runs empty during the pause: the guest starts with all of its work', 'a worker whose UPS is gone works on, and keeps nothing of its server and its guard']}), flush=True)
