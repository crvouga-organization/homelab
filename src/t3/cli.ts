import { T3_HEADLESS_UNIT } from '../platform/t3-service';

/** A staged nightly may speak a different protocol until the worker is
 * idle. For operations on the running server, use its own verified CLI. */
export const findT3 = `
pid=$(systemctl --user show ${T3_HEADLESS_UNIT} --property=MainPID --value 2>/dev/null) || pid=
case "$pid" in
  ''|0|*[!0-9]*) ;;
  *)
    live=$(readlink "/proc/$pid/exe") || live=
    case "$live" in
      "$HOME"/.local/share/personal/tools/t3-*-linux-*/t3)
        if [ -x "$live" ]; then printf '%s\\n' "$live"; exit 0; fi ;;
    esac ;;
esac
command -v t3 || ls -d "$HOME"/.local/share/personal/tools/t3-*/t3 2>/dev/null | sort -V | tail -n 1
`.trim();

export const runT3 = `t3="$(${findT3})" && exec "$t3" `;
