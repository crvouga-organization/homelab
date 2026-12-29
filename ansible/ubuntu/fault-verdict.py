"""Fail while a fault of one kind stands, for systemd to show it.

Beszel lists failed services and alerts on them, and takes no other finding
from a machine. The pull records what the checks of a converge found
(src/pull/faults.ts).
"""

import json
import os
import sys
import time


def main():
    path, silent_minutes, kind = sys.argv[1:]
    try:
        with open(path, encoding="utf-8") as record:
            faults = json.load(record)["faults"].get(kind, [])
            silent = time.time() - os.fstat(record.fileno()).st_mtime
    except FileNotFoundError:
        return 0  # This worker has not converged yet.
    # A worker that was off is late only once it has been on for that long.
    if kind == "converge" and min(silent, time.monotonic()) > int(silent_minutes) * 60:
        faults = [*faults, f"No pull has ended for {silent_minutes} minutes."]
    for fault in faults:
        print(f"<4>{fault}")  # A warning: the unit logs nothing below a notice.
    return int(bool(faults))


if __name__ == "__main__":
    sys.exit(main())
