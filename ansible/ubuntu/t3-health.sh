#!/bin/sh
# Keep the worker's T3 up, responsive and on the installed release: the
# native server (t3code-headless.service, t3-headless.yml). Run every minute
# by personal-worker-recovery.timer (managed by converge, tasks/recovery.yml),
# from the stable copy the role installs beside t3-idle.py.
# - Report a conflicting server without operating the foreign service.
# - Stopped or failed: reset its start limit and start it.
# - Running but its local API has not answered for three checks in a row:
#   restart it, since a hung server serves no turns. The first failed check
#   leaves a snapshot of why (t3-hang-snapshot.sh) and every decision is a
#   line of the watchdog log (T3_WATCHDOG_LOG), which worker:t3-stability
#   reads. A restart after a restart waits longer each time within the hour
#   (T3_RESTART_BACKOFF), so a persistent fault does not loop.
# - Running another release than the installed one, or a restart a play
#   deferred: restart it once it runs no agent turn (T3_RESTART_PENDING). A
#   busy worker is never idle, so the wait is bounded: the restart is applied
#   T3_RESTART_MAX_DEFERRAL_HOURS (policy.json) after it was first deferred
#   although agent turns run, and they end (T3_RESTART_DEADLINE). T3 has no
#   way to stop accepting turns first.
set -u
if [ -f /run/personal-fleet-pressure-guard/active ]; then
  echo "Deferring T3 recovery while the worker is under sustained pressure."
  exit 0
fi
url=http://127.0.0.1:3773/.well-known/t3/environment
runtime="${XDG_RUNTIME_DIR:?}"
failures="$runtime/personal-t3-health-failures"
pending="$runtime/personal-t3-restart-pending"
restarted="$runtime/personal-t3-restarted-for"
here=$(dirname "$0")
limit=3
# What the watchdog leaves behind: its decisions, and a snapshot per hang.
state="${XDG_STATE_HOME:-$HOME/.local/state}/personal"
watchdog_log="$state/t3-watchdog.ndjson"
hangs="$state/t3-hangs"
backoff_base="${T3_RESTART_BACKOFF_BASE_SECONDS:-120}"
backoff_max="${T3_RESTART_BACKOFF_MAX_SECONDS:-1800}"
log_lines="${T3_WATCHDOG_LOG_LINES:-4000}"
hangs_kept="${T3_HANG_SNAPSHOTS_KEPT:-10}"
# Both the installed timer and the play hold this lock through a start.
exec 9>"$runtime/personal-t3-recovery.lock"
if [ "${1:-}" = --apply ]; then
  flock -w 120 9 || { echo "T3_RECOVERY_IN_PROGRESS"; exit 1; }
elif ! flock -n 9; then
  echo "T3_RECOVERY_IN_PROGRESS"
  exit 0
fi
unit=t3code-headless.service
stage=${2:-}
force=${3:-}
record_pending() {
  [ -s "$pending" ] || date +%s > "$pending"
}

# record EVENT FIELDS: one line of the watchdog log, bounded to log_lines.
# FIELDS is JSON members that start with a comma and hold no user input.
record() {
  mkdir -p "$state" 2>/dev/null || return 0
  printf '{"t":%s,"event":"%s"%s}\n' "$(date +%s)" "$1" "${2:-}" >> "$watchdog_log" 2>/dev/null || return 0
  if [ "$(wc -l < "$watchdog_log")" -gt "$log_lines" ]; then
    tail -n "$log_lines" "$watchdog_log" > "$watchdog_log.tmp" && mv "$watchdog_log.tmp" "$watchdog_log"
  fi
}

# backoff_seconds: how much longer a restart of an unresponsive T3 must wait.
# After n restarts for unresponsiveness in the last hour, the next one waits
# base * 2^n seconds after the last, at most backoff_max.
backoff_seconds() {
  now=$(date +%s)
  seen=$(awk -v now="$now" '/"event":"restarted"/ && /"cause":"unresponsive"/ {
    match($0, /"t":[0-9]+/); t = substr($0, RSTART + 4, RLENGTH - 4) + 0
    if (now - t < 3600) { n++; if (t > last) last = t }
  } END { print n + 0, last + 0 }' "$watchdog_log" 2>/dev/null)
  set -- $seen
  n=${1:-0}
  last=${2:-0}
  [ "$n" -gt 0 ] || { echo 0; return; }
  wait=$backoff_base
  while [ "$n" -gt 1 ] && [ "$wait" -lt "$backoff_max" ]; do
    wait=$((wait * 2))
    n=$((n - 1))
  done
  [ "$wait" -le "$backoff_max" ] || wait=$backoff_max
  left=$((last + wait - now))
  [ "$left" -gt 0 ] && echo "$left" || echo 0
}

count() {
  n=$(($(cat "$1" 2>/dev/null || echo 0) + 1))
  echo "$n" > "$1"
  echo "$n"
}

if systemctl --user is-active --quiet t3code.service ||
  systemctl --user is-enabled --quiet t3code.service; then
  echo "T3_LEGACY_SERVER_RUNNING: retire the former upstream unit after its turns finish."
  exit 1
fi

if ! systemctl --user is-active --quiet "$unit"; then
  # A T3 that starts loads everything staged: no restart is pending after it.
  rm -f "$failures"
  echo "T3 is not running; starting it."
  systemctl --user reset-failed "$unit" 2>/dev/null
  systemctl --user start "$unit" || exit 1
  systemctl --user is-active --quiet "$unit" || exit 1
  rm -f "$pending"
  exit 0
fi
[ "$stage" != --stage ] || record_pending
probe_started=$(date +%s%N)
if ! environment=$(curl --fail --silent --max-time 10 "$url"); then
  # Only timed observations count toward the unresponsive threshold.
  [ "${1:-}" != --apply ] || exit 0
  failed=$(count "$failures")
  echo "T3 local API did not answer ($failed/$limit)."
  record probe ",\"ok\":false,\"failures\":$failed"
  if [ "$failed" -eq 1 ]; then
    # The evidence is gone after a restart: take it on the first failure.
    rm -f "$runtime/personal-t3-last-snapshot"
    snapshot=$(sh "$here/t3-hang-snapshot.sh" "$unit" "$hangs" "$hangs_kept" 2>/dev/null | tail -n 1)
    [ -z "$snapshot" ] || printf '%s\n' "$snapshot" > "$runtime/personal-t3-last-snapshot"
    echo "T3_HANG_SNAPSHOT: ${snapshot:-not written}."
  fi
  if [ "$failed" -ge "$limit" ]; then
    wait=$(backoff_seconds)
    if [ "$wait" -gt 0 ]; then
      echo "T3_RESTART_BACKOFF: T3 was restarted for being unresponsive recently; the next restart waits $wait more seconds."
      record backoff ",\"seconds\":$wait"
      exit 0
    fi
    rm -f "$failures" "$pending"
    snapshot=$(cat "$runtime/personal-t3-last-snapshot" 2>/dev/null)
    echo "T3 is unresponsive; restarting it (snapshot: ${snapshot:-none})."
    systemctl --user reset-failed "$unit" 2>/dev/null
    began=$(date +%s)
    systemctl --user restart "$unit"
    status=$?
    record restarted ",\"cause\":\"unresponsive\",\"failures\":$failed,\"seconds\":$(($(date +%s) - began)),\"status\":$status,\"snapshot\":\"$snapshot\""
    exit "$status"
  fi
  exit 0
fi
record probe ",\"ok\":true,\"ms\":$((($(date +%s%N) - probe_started) / 1000000))"
rm -f "$failures"

running=$(printf '%s' "$environment" | sed -n 's/.*"serverVersion" *: *"\([^"]*\)".*/\1/p')
# The release is the versioned directory the unit runs the server from.
release=$(systemctl --user show --property=ExecStart --value "$unit" | sed -n 's|.*/t3-\([^/ ]*\)-linux-[a-z0-9]*/t3 .*|\1|p' | head -n 1)
reason=
[ -f "$pending" ] && reason="the staged policy"
if [ -n "$release" ] && [ "$running" != "$release" ]; then
  # One restart per release: a server that still reports another version
  # after it is never restarted in a loop.
  if [ "$(cat "$restarted" 2>/dev/null)" = "$release" ]; then
    echo "T3_RUNNING_VERSION_MISMATCH: restarted for $release, still reports ${running:-nothing}."
    exit 1
  fi
  reason="release $release"
else
  rm -f "$restarted"
fi
[ -z "$reason" ] && exit 0
restart() {
  echo "$1"
  systemctl --user reset-failed "$unit" 2>/dev/null
  began=$(date +%s)
  systemctl --user restart "$unit" || exit 1
  record restarted ",\"cause\":\"planned\",\"seconds\":$(($(date +%s) - began))"
  rm -f "$pending"
  [ "$reason" != "release $release" ] || echo "$release" > "$restarted"
  exit 0
}
if [ "$force" = --force ] || python3 -I -B "$here/t3-idle.py" --state "${T3CODE_HOME:-$HOME/.t3}/userdata/statev2.sqlite"; then
  restart "T3 runs no agent turn; restarting it to load $reason."
fi
# The deadline counts from the second the restart was first deferred: the
# play records it (tasks/t3-restart.yml), and this check does when it is the
# first to defer. A time that cannot be read, or lies ahead, counts from now.
now=$(date +%s)
since=$(cat "$pending" 2>/dev/null)
case "$since" in '' | 0* | *[!0-9]*) since=$((now + 1)) ;; esac
if [ "$since" -gt "$now" ]; then
  since=$now
  echo "$since" > "$pending"
fi
waited=$((now - since))
hours="${T3_RESTART_MAX_DEFERRAL_HOURS:-}"
case "$hours" in '' | 0* | *[!0-9]*) hours= ;; esac
spent="$((waited / 3600))h $((waited % 3600 / 60))m"
if [ -n "$hours" ] && [ "$waited" -ge $((hours * 3600)) ]; then
  restart "T3_RESTART_DEADLINE: $reason has waited $spent, the $hours hours a restart is deferred at most; restarting T3 although agent turns are running. They end."
fi
echo "T3_RESTART_PENDING: agent turns are running; $reason has waited $spent and loads at the first idle check${hours:+, or $hours hours after it was first deferred}."
exit 0
