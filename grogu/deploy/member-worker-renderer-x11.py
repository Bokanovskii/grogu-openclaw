"""Fixed X11 witness and non-compositing test window manager for the disposable matrix."""

import ctypes as c
import sys

X = c.CDLL("libX11.so.6")
P, W, I, U = c.c_void_p, c.c_ulong, c.c_int, c.c_uint


def bind(name, result, *args):
    call = getattr(X, name)
    call.restype, call.argtypes = result, args
    return call


open_display = bind("XOpenDisplay", P, c.c_char_p)
root_window = bind("XDefaultRootWindow", W, P)
select_input = bind("XSelectInput", I, P, W, c.c_long)
sync = bind("XSync", I, P, I)
next_event = bind("XNextEvent", I, P, P)
map_window = bind("XMapWindow", I, P, W)
free = bind("XFree", I, P)
query_tree = bind("XQueryTree", I, P, W, c.POINTER(W), c.POINTER(W),
                  c.POINTER(c.POINTER(W)), c.POINTER(U))
atom = bind("XInternAtom", W, P, c.c_char_p, I)
property_value = bind("XGetWindowProperty", I, P, W, W, c.c_long, c.c_long, I, W,
                      c.POINTER(W), c.POINTER(I), c.POINTER(W), c.POINTER(W), c.POINTER(P))


class Attributes(c.Structure):
    _fields_ = [
        *((name, I) for name in ("x", "y", "width", "height", "border", "depth")),
        ("visual", P), ("root", W),
        *((name, I) for name in ("kind", "bit_gravity", "win_gravity", "backing_store")),
        ("backing_planes", W), ("backing_pixel", W), ("save_under", I), ("colormap", W),
        ("map_installed", I), ("map_state", I),
        ("all_events", c.c_long), ("our_events", c.c_long), ("no_propagate", c.c_long),
        ("override", I), ("screen", P),
    ]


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


get_attributes = bind("XGetWindowAttributes", I, P, W, c.POINTER(Attributes))
configure = bind("XConfigureWindow", I, P, W, U, c.POINTER(Changes))


def observe(display, root):
    root_return, parent, children, length = W(), W(), c.POINTER(W)(), U()
    if not query_tree(display, root, c.byref(root_return), c.byref(parent),
                      c.byref(children), c.byref(length)):
        raise RuntimeError("X11 tree unavailable.")
    try:
        if length.value > 256:
            raise RuntimeError("X11 tree exceeded proof bounds.")
        matches = []
        title_atom = atom(display, b"_NET_WM_NAME", 1)
        utf8 = atom(display, b"UTF8_STRING", 1)
        if not title_atom or not utf8:
            raise RuntimeError("X11 title atoms unavailable.")
        for index in range(length.value):
            window = children[index]
            name = P()
            actual, count, remaining, width = W(), W(), W(), I()
            status = property_value(display, window, title_atom, 0, 32, 0, utf8,
                                    c.byref(actual), c.byref(width), c.byref(count),
                                    c.byref(remaining), c.byref(name))
            try:
                if (status != 0 or not name or actual.value != utf8 or width.value != 8
                        or not c.string_at(name, count.value).startswith(b"Row142 Frame Probe")):
                    continue
                attributes = Attributes()
                if get_attributes(display, window, c.byref(attributes)):
                    matches.append((attributes.map_state, attributes.width, attributes.height))
            finally:
                if name:
                    free(name)
        if len(matches) != 1:
            print("unresolved")
        else:
            print(":".join(str(value) for value in matches[0]))
    finally:
        if children:
            free(children)


if __name__ == "__main__":
    display = open_display(None)
    if not display:
        sys.exit("No diagnostic X display.")
    root = root_window(display)
    if sys.argv[1:] == ["observe"]:
        observe(display, root)
    elif sys.argv[1:] == ["manage"]:
        # Own SubstructureRedirect only on the matrix's private Xvfb display.
        select_input(display, root, 1 << 20)
        sync(display, 0)
        print("ready", flush=True)
        event = (c.c_long * 24)()
        while True:
            next_event(display, c.byref(event))
            request = c.cast(event, c.POINTER(MapRequest)).contents
            if request.type == 20:
                map_window(display, request.window)
                sync(display, 0)
            elif request.type == 23:
                request = c.cast(event, c.POINTER(ConfigureRequest)).contents
                changes = Changes(request.x, request.y, request.width, request.height,
                                  request.border, request.sibling, request.detail)
                configure(display, request.window, request.mask, c.byref(changes))
                sync(display, 0)
    else:
        sys.exit("Unknown fixed X11 action.")
