#!/bin/sh
# A foreground development stack owns the checkout directory lock until exit.
set -eu
[ "$#" -gt 0 ] || exit 64
root=$(git rev-parse --show-toplevel) || exit 64
exec flock --nonblock --conflict-exit-code 75 -- "$root" "$@"
