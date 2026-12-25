import { T3_HEADLESS_UNIT } from '../platform/t3-service';

/** A staged nightly may speak a different protocol until the worker is
 * idle. Keep case patterns outside command substitution for macOS sh. */
const selectT3 = `
t3=
pid=$(systemctl --user show ${T3_HEADLESS_UNIT} --property=MainPID --value 2>/dev/null) || pid=
case "$pid" in
  ''|0|*[!0-9]*) ;;
  *)
    live=$(readlink "/proc/$pid/exe") || live=
    case "$live" in
      "$HOME"/.local/share/personal/tools/t3-*-linux-*/t3)
        if [ -x "$live" ]; then t3="$live"; fi ;;
    esac ;;
esac
if [ -z "$t3" ]; then
  t3=$(command -v t3 || ls -d "$HOME"/.local/share/personal/tools/t3-*/t3 2>/dev/null | sort -V | tail -n 1)
fi
[ -n "$t3" ] || exit 1
`.trimStart();

export const findT3 = selectT3 + 'printf \'%s\\n\' "$t3"';
export const runT3 = selectT3 + 'exec "$t3" ';
