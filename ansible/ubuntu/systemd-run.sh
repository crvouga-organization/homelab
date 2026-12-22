#!/bin/sh
# Managed by personal converge (tasks/resources.yml): installed as
# /usr/local/bin/systemd-run, ahead of the real one on PATH.
#
# An agent that names its unit (`systemd-run --user --unit=NAME`) gets a unit
# in app.slice, where no drop-in can match it and no limit applies. For an
# agent this adds the shared agent slice as the default; a --slice of the
# caller, which comes later, still wins. Every other caller, and a call without
# --user, reaches the real command unchanged.
real=/usr/bin/systemd-run
cgroup=$(cat "/proc/$$/cgroup" 2>/dev/null)
case $cgroup in
  */app-t3code-agents.slice/*t3code-terminal-*) exec "$real" "$@" ;;
  */app-t3code-agents.slice/*) ;;
  *) exec "$real" "$@" ;;
esac
value=
for argument in "$@"; do
  # The value of the option before it.
  if [ -n "$value" ]; then
    value=
    continue
  fi
  case $argument in
    --user) exec "$real" --slice=app-t3code-agents.slice "$@" ;;
    # Already the slice of the agent.
    --slice-inherit) break ;;
    # The options end here: what follows is the command.
    --) break ;;
    --*=*) ;;
    -[pEuHMC] | --property | --setenv | --unit | --host | --machine | --capsule | \
      --description | --slice | --uid | --gid | --nice | --working-directory | \
      --service-type | --job-mode | --background | --on-active | --on-boot | \
      --on-startup | --on-unit-active | --on-unit-inactive | --on-calendar | \
      --timer-property | --path-property | --socket-property | --root-directory)
      value=1
      ;;
    -*) ;;
    *) break ;;
  esac
done
exec "$real" "$@"
