"""Replace a running origin by a new process that takes over its listeners.

The new process gets the listening sockets themselves, so no connection is
refused or lost in between. It starts to accept once it can serve. Until then
the old one goes on, and if the new one fails nothing has changed. Afterwards
the old one finishes the requests it has and ends. Run as a program this file
asks the running origin to do so.
"""
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import threading

LINK = "HOMELAB_ORIGIN_LINK"
SOCKET = Path(__file__).resolve().with_name("control.sock")
# A node may be loading a model when the new process asks for its status.
READY_SECONDS = 240

retired = threading.Event()
_lock = threading.Lock()
_servers = []
_adopted = {}
_link = None


def _address(server):
    host, port = server.getsockname()[:2]
    return f"{host}:{port}"


def _inherit():
    global _link
    given = os.environ.pop(LINK, None)
    if not given:
        return
    given = json.loads(given)
    for fd in (given["link"], *given["listeners"]):
        os.set_inheritable(fd, False)  # Not for the engines.
    _link = socket.socket(fileno=given["link"])
    for fd in given["listeners"]:
        listener = socket.socket(fileno=fd)
        _adopted[_address(listener)] = listener


_inherit()


def adopt(address):
    """The predecessor's listener on this address, once."""
    if retired.is_set():
        raise OSError("another process took over")
    return _adopted.pop(f"{address[0]}:{address[1]}", None)


def register(server):
    # Two processes wait on it at a handover. When the other one takes the
    # connection, accept() must fail here and not wait for the next.
    server.socket.setblocking(False)
    with _lock:
        if retired.is_set():
            raise OSError("another process took over")
        _servers.append(server)


def forget(server):
    with _lock:
        if server in _servers:
            _servers.remove(server)


def notify(state):
    """Tell systemd, when it started us as a service that reports."""
    path = os.environ.get("NOTIFY_SOCKET")
    if path:
        with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as out:
            out.sendto(state.encode(), "\0" + path[1:] if path[0] == "@" else path)


def _occupied(router):
    """Requests each model still has, here and in our own predecessor."""
    counts = dict(router.elsewhere)
    for (_, model), stats in router.metrics.items():
        counts[model] = counts.get(model, 0) + stats["active"]
    return {model: count for model, count in counts.items() if count}


def _report(link, router):
    """The successor leaves these slots free until the requests are done."""
    said = None
    try:
        with router.lock:
            while True:
                counts = _occupied(router)
                if counts != said:
                    link.sendall(json.dumps(counts).encode() + b"\n")
                    said = counts
                router.lock.wait(1)
    except OSError:
        pass


def replace(router, command=None, timeout=READY_SECONDS):
    """Start the successor and hand over. False when it did not get ready.
    Afterwards call retire()."""
    with _lock:
        if retired.is_set():
            return False
        # Also those of our predecessor that no server of ours claimed yet.
        listeners = [listener.fileno() for listener in
                     (*(server.socket for server in _servers), *_adopted.values())]
    ours, theirs = socket.socketpair()
    given = json.dumps(dict(link=theirs.fileno(), listeners=listeners))
    with theirs:
        process = subprocess.Popen(command or sys.orig_argv, pass_fds=(theirs.fileno(), *listeners),
                                   stdin=subprocess.DEVNULL, env={**os.environ, LINK: given})
    try:
        ours.settimeout(timeout)
        if ours.recv(6) != b"ready\n":
            raise OSError("the successor ended")
        ours.settimeout(30)
        notify(f"MAINPID={process.pid}")
        ours.sendall(b"go\n")
        # Only then does the next reload reach the successor and not us.
        if ours.recv(3) != b"up\n":
            raise OSError("the successor ended")
        ours.settimeout(5)
    except OSError:
        process.kill()
        process.wait()
        ours.close()
        notify(f"MAINPID={os.getpid()}")
        return False
    retired.set()
    threading.Thread(target=_report, args=(ours, router), daemon=True).start()
    return True


def retire():
    """Accept nothing more. The process ends with its last request."""
    with _lock:
        servers = _servers[::-1]
    # The main listener last: the process may end as soon as it stops, and
    # every connection accepted by then has a thread that it waits for.
    for server in servers:
        server.shutdown()


def take_over(router, ready):
    """In the successor: wait until `ready`, then for the listeners to be ours.
    Returns an event that is set once the predecessor has ended."""
    done = threading.Event()
    if _link is None:
        done.set()
        return done
    ready()
    _link.sendall(b"ready\n")
    lines = _link.makefile("rb")
    if lines.readline() != b"go\n":
        raise SystemExit("the running origin goes on")

    def follow():
        try:
            for line in lines:
                with router.lock:
                    router.elsewhere = json.loads(line)
                    router.lock.notify_all()
        except (OSError, ValueError):
            pass
        finally:
            with router.lock:
                router.elsewhere = {}
                router.lock.notify_all()
            done.set()

    threading.Thread(target=follow, daemon=True).start()
    return done


def settled():
    """In the successor: it answers on the control socket from now on."""
    if _link is not None:
        _link.sendall(b"up\n")


def main():
    try:
        with socket.socket(socket.AF_UNIX) as client:
            client.settimeout(READY_SECONDS + 30)
            client.connect(str(SOCKET))
            client.sendall(b'{"action": "reload"}\n')
            with client.makefile("rb") as stream:
                ok = json.loads(stream.readline()).get("ok") is True
    except (OSError, ValueError, AttributeError):
        ok = False
    if not ok:
        raise SystemExit("The origin was not replaced. The running one goes on.")


if __name__ == "__main__":
    main()
