#!/bin/sh
# Managed by personal converge: ansible/ubuntu/worker-pull.sh
# Runs one serialized worker pull reconciliation against the fleet bucket.
set -eu
umask 077

root="$HOME/.local/share/personal/fleet"
mkdir -p "$root"
[ ! -L "$root" ] && [ ! -L "$root/remote-operation.lock" ] || exit 1

exec 9>"$root/remote-operation.lock"
flock -n 9 || exit 0

usable() {
  [ -f "$1/src/worker-pull.ts" ] && [ -d "$1/node_modules" ]
}

checkout=''
# current is a symlink to one real revision directory. A link that leaves
# revisions/ is ignored so the launcher cannot be pointed at other code.
if [ -L "$root/current" ] && [ -d "$root/current" ]; then
  resolved=$(readlink -f -- "$root/current" 2>/dev/null || true)
  case "$resolved" in
    "$root/revisions"/*)
      if [ -d "$resolved" ] && [ ! -L "$resolved" ] && usable "$resolved"; then
        checkout=$root/current
      fi
      ;;
  esac
fi
if [ -z "$checkout" ] && [ -d "$root/revisions" ] && [ ! -L "$root/revisions" ]; then
  # Newest real directory. Names are not split, and a symlink is not a checkout.
  for candidate in "$root/revisions"/*; do
    [ -d "$candidate" ] && [ ! -L "$candidate" ] && usable "$candidate" || continue
    if [ -z "$checkout" ] || [ "$candidate" -nt "$checkout" ]; then
      checkout=$candidate
    fi
  done
fi

[ -n "$checkout" ] || exit 0
[ -f "$HOME/.config/homelab/worker-bucket.json" ] || exit 0

export PATH="$HOME/.local/bin:$HOME/.local/share/mise/shims:/usr/local/bin:/usr/bin:/bin"
cd "$checkout"
# An empty program succeeds without a word: with an empty mise or bun, every
# pull would, and the worker would never change again.
if [ -z "$(mise exec --locked bun -- bun --version)" ]; then
  echo 'mise or bun does not run; installing the toolchain again.' >&2
  rm -f "$root/toolchain-ready"
  bash bootstrap/bootstrap.sh --worker --node "${HOMELAB_NODE:-}" --non-interactive
fi
exec mise exec --locked bun -- bun src/worker-pull.ts "$@"
