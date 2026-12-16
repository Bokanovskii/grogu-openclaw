"""Manage Chromium windows on the native job's private Xvfb display."""

import ctypes as c
import os
from pathlib import Path
from queue import Queue
import selectors
import signal
import subprocess
import sys
import threading


def manage():
    x11 = c.CDLL("libX11.so.6")
    P, W, I = c.c_void_p, c.c_ulong, c.c_int

    def bind(name, result, *args):
        call = getattr(x11, name)
        call.restype, call.argtypes = result, args
        return call

    class MapRequest(c.Structure):
        _fields_ = [("type", I), ("serial", W), ("sent", I), ("display", P),
                    ("parent", W), ("window", W)]

    class ConfigureRequest(c.Structure):
        _fields_ = MapRequest._fields_ + [
            *((name, I) for name in ("x", "y", "width", "height", "border")),
            ("sibling", W), ("detail", I), ("mask", W),
        ]

    class Changes(c.Structure):
        _fields_ = ConfigureRequest._fields_[6:12] + [("detail", I)]

    class XError(c.Structure):
        _fields_ = [("type", I), ("display", P), ("resource", W), ("serial", W),
                    ("code", c.c_ubyte)]

    error_handler = c.CFUNCTYPE(I, P, c.POINTER(XError))
    open_display = bind("XOpenDisplay", P, c.c_char_p)
    root_window = bind("XDefaultRootWindow", W, P)
    select_input = bind("XSelectInput", I, P, W, c.c_long)
    sync = bind("XSync", I, P, I)
    next_event = bind("XNextEvent", I, P, P)
    map_window = bind("XMapWindow", I, P, W)
    configure = bind("XConfigureWindow", I, P, W, c.c_uint, c.POINTER(Changes))
    display = open_display(None)
    if not display:
        raise RuntimeError("The private X display is unavailable.")
    select_input(display, root_window(display), 1 << 20)  # SubstructureRedirectMask
    sync(display, 0)

    @error_handler
    def window_error(_display, error):
        if error.contents.code != 3:  # BadWindow: the window closed before its request settled.
            os._exit(1)
        return 0

    bind("XSetErrorHandler", P, error_handler)(window_error)
    print("ready", flush=True)
    event = (c.c_long * 24)()
    while True:
        next_event(display, c.byref(event))
        request = c.cast(event, c.POINTER(MapRequest)).contents
        if request.type == 20:  # MapRequest
            map_window(display, request.window)
            sync(display, 0)
        elif request.type == 23:  # ConfigureRequest
            request = c.cast(event, c.POINTER(ConfigureRequest)).contents
            changes = Changes(request.x, request.y, request.width, request.height,
                              request.border, request.sibling, request.detail)
            configure(display, request.window, request.mask, c.byref(changes))
            sync(display, 0)


def launch(args):
    manager = subprocess.Popen([sys.executable, "-B", __file__, "manage"],
                               stdin=subprocess.DEVNULL, stdout=subprocess.PIPE)
    server = None

    def stop(signum, _frame):
        raise SystemExit(128 + signum)

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    try:
        with selectors.DefaultSelector() as selector:
            selector.register(manager.stdout, selectors.EVENT_READ)
            if not selector.select(2) or os.read(manager.stdout.fileno(), 16) != b"ready\n":
                raise RuntimeError("The private window manager did not start.")
        manager.stdout.close()
        server = subprocess.Popen(args)
        done = Queue()
        for child in (manager, server):
            threading.Thread(target=lambda process: done.put((process, process.wait())),
                             args=(child,), daemon=True).start()
        exited, code = done.get()
        if exited is manager:
            raise RuntimeError("The private window manager exited before Playwright.")
        return code if code >= 0 else 128 - code
    finally:
        for child in (server, manager):
            if child is not None and child.poll() is None:
                child.terminate()
                try:
                    child.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait()
        manager.stdout.close()


def pinned_server(argv):
    here = Path(__file__).resolve().parent
    cli = str(here / "node_modules/@playwright/mcp/cli.js")
    watchdog = str(here / "browser-mcp-watchdog.mjs")
    # The page watchdog proxies the pinned server: node watchdog node cli.
    return (len(argv) >= 4 and argv[0] == argv[2] and Path(argv[0]).is_absolute()
            and Path(argv[0]).name == "node" and argv[1] == watchdog and argv[3] == cli)


if __name__ == "__main__":
    if sys.argv[1:] == ["manage"]:
        manage()
    else:
        if not pinned_server(sys.argv[1:]):
            sys.exit("Only the pinned Playwright MCP server can use the private window manager.")
        sys.exit(launch(sys.argv[1:]))
