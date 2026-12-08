# Banco WebKitGTK interactivo (WebKit2 4.1: el motor de la app de escritorio en Linux).
# Abre una ventana con un WebView y atiende comandos por un socket Unix (un JSON por línea), para
# probar la web con eventos de verdad: teclas y puntero como eventos Gdk (WebKit los toma como reales,
# no como KeyboardEvent sintéticos), el portapapeles propio de la sesión aislada y capturas.
# Uso: lo levanta `run.sh serve`; el cliente es wk.mjs. Necesita python3-gi y gir1.2-webkit2-4.1.
import json
import os
import socket
import sys
import time

import gi
gi.require_version("Gtk", "3.0"); gi.require_version("WebKit2", "4.1"); gi.require_version("Gdk", "3.0")
from gi.repository import Gdk, GLib, Gtk, WebKit2

SOCK = os.environ["CP_WK_SOCK"]
W, H = int(os.environ.get("CP_WK_W", "1280")), int(os.environ.get("CP_WK_H", "800"))

win = Gtk.Window()
win.set_default_size(W, H)
ctx = WebKit2.WebContext.new_ephemeral()
view = WebKit2.WebView.new_with_context(ctx)
settings = view.get_settings()
# Como wry (lo que usa Tauri): el portapapeles desde JS y las herramientas de desarrollo.
settings.set_javascript_can_access_clipboard(True)
settings.set_enable_developer_extras(True)
win.add(view)
win.show_all()
view.grab_focus()

display = Gdk.Display.get_default()
seat = display.get_default_seat()
KBD, PTR = seat.get_keyboard(), seat.get_pointer()
keymap = Gdk.Keymap.get_for_display(display)
clipboard = Gtk.Clipboard.get_default(display)

MODS = {
    "ctrl": (Gdk.KEY_Control_L, Gdk.ModifierType.CONTROL_MASK),
    "shift": (Gdk.KEY_Shift_L, Gdk.ModifierType.SHIFT_MASK),
    "alt": (Gdk.KEY_Alt_L, Gdk.ModifierType.MOD1_MASK),
    "super": (Gdk.KEY_Super_L, Gdk.ModifierType.SUPER_MASK),
}
state = {"mods": 0, "buttons": 0, "x": 0.0, "y": 0.0}


def now():
    return Gtk.get_current_event_time() or int(time.monotonic() * 1000) & 0x7FFFFFFF


def keyval_of(name):
    if len(name) == 1:
        return Gdk.unicode_to_keyval(ord(name))
    kv = Gdk.keyval_from_name(name)
    if kv == 0:
        kv = Gdk.keyval_from_name(name.capitalize())
    if kv == 0:
        raise ValueError("tecla desconocida: " + name)
    return kv


def key_event(press, keyval, mods):
    ev = Gdk.Event.new(Gdk.EventType.KEY_PRESS if press else Gdk.EventType.KEY_RELEASE)
    ev.window = view.get_window()
    ev.send_event = 0
    ev.time = now()
    ev.state = mods
    ev.keyval = keyval
    found, keys = keymap.get_entries_for_keyval(keyval)
    if found and len(keys):
        ev.hardware_keycode = keys[0].keycode
        ev.group = keys[0].group
    ev.set_device(KBD)
    ev.set_source_device(KBD)
    Gtk.main_do_event(ev)


def press_key(spec):
    """spec: "ctrl+s", "Escape", "alt+p", "shift+Tab", "a"."""
    parts = spec.split("+") if len(spec) > 1 else [spec]
    mods, keyname = parts[:-1], parts[-1]
    if spec.endswith("++"):
        mods, keyname = spec[:-2].split("+") if spec[:-2] else [], "+"
    mask = 0
    for m in mods:
        kv, bit = MODS[m.lower()]
        key_event(True, kv, mask)
        mask |= bit
    kv = keyval_of(keyname)
    if keyname.isupper() and len(keyname) == 1:
        mask |= Gdk.ModifierType.SHIFT_MASK
    key_event(True, kv, mask)
    key_event(False, kv, mask)
    for m in reversed(mods):
        kv2, bit = MODS[m.lower()]
        mask &= ~bit
        key_event(False, kv2, mask | bit)


def type_text(text):
    for ch in text:
        if ch == "\n":
            press_key("Return")
        elif ch == "\t":
            press_key("Tab")
        else:
            press_key(ch)


def pointer_event(kind, x, y, button=1, mods=0):
    types = {"move": Gdk.EventType.MOTION_NOTIFY, "down": Gdk.EventType.BUTTON_PRESS, "up": Gdk.EventType.BUTTON_RELEASE}
    ev = Gdk.Event.new(types[kind])
    ev.window = view.get_window()
    ev.send_event = 0
    ev.time = now()
    ev.x, ev.y = float(x), float(y)
    ev.x_root, ev.y_root = float(x), float(y)
    bmask = {1: Gdk.ModifierType.BUTTON1_MASK, 2: Gdk.ModifierType.BUTTON2_MASK, 3: Gdk.ModifierType.BUTTON3_MASK}[button]
    if kind == "down":
        ev.button = button
        ev.state = mods | state["buttons"]
        state["buttons"] |= bmask
    elif kind == "up":
        ev.button = button
        ev.state = mods | state["buttons"]
        state["buttons"] &= ~bmask
    else:
        ev.state = mods | state["buttons"]
    ev.set_device(PTR)
    ev.set_source_device(PTR)
    state["x"], state["y"] = float(x), float(y)
    Gtk.main_do_event(ev)


def js(code, cb):
    """Cuerpo de una función async (con `return`); devuelve el resultado como JSON."""
    body = "return JSON.stringify(await (async () => {" + code + "})())"

    def done(v, res):
        try:
            r = v.call_async_javascript_function_finish(res)
            s = r.to_string() if r is not None else "null"
            cb({"ok": True, "value": json.loads(s) if s not in (None, "undefined") else None})
        except Exception as e:  # noqa: BLE001
            cb({"ok": False, "error": str(e)})

    view.call_async_javascript_function(body, -1, None, None, None, None, done)


def shot(path, rect=None):
    w = view.get_window()
    x, y, ww, hh = (rect or [0, 0, w.get_width(), w.get_height()])
    pb = Gdk.pixbuf_get_from_window(w, x, y, ww, hh)
    pb.savev(path, "png", [], [])


def handle(req, reply):
    op = req.get("op")
    if op == "ping":
        return reply({"ok": True, "ua": view.get_settings().get_user_agent()})
    if op == "load":
        view.load_uri(req["url"])
        return reply({"ok": True})
    if op == "js":
        return js(req["code"], reply)
    if op == "key":
        for spec in req["keys"] if isinstance(req["keys"], list) else [req["keys"]]:
            press_key(spec)
        return reply({"ok": True})
    if op == "type":
        type_text(req["text"])
        return reply({"ok": True})
    if op == "mouse":
        pointer_event(req["type"], req["x"], req["y"], req.get("button", 1), 0)
        return reply({"ok": True})
    if op == "clip_set":
        clipboard.set_text(req["text"], -1)
        clipboard.store()
        return reply({"ok": True})
    if op == "clip_get":
        return reply({"ok": True, "text": clipboard.wait_for_text()})
    if op == "clip_clear":
        clipboard.clear()
        return reply({"ok": True})
    if op == "shot":
        shot(req["path"], req.get("rect"))
        return reply({"ok": True})
    if op == "resize":
        # El gnome-shell headless abre la ventana maximizada: sin soltarla no cambia de tamaño.
        win.unmaximize()
        win.resize(int(req["w"]), int(req["h"]))
        return reply({"ok": True})
    if op == "focus":
        view.grab_focus()
        return reply({"ok": True})
    if op == "quit":
        reply({"ok": True})
        GLib.idle_add(Gtk.main_quit)
        return
    reply({"ok": False, "error": "op desconocida: " + str(op)})


def serve_client(conn):
    buf = {"data": b""}

    def on_data(fd, cond):
        if cond & (GLib.IO_HUP | GLib.IO_ERR):
            conn.close()
            return False
        try:
            chunk = conn.recv(1 << 20)
        except BlockingIOError:
            return True
        if not chunk:
            conn.close()
            return False
        buf["data"] += chunk
        while b"\n" in buf["data"]:
            line, buf["data"] = buf["data"].split(b"\n", 1)
            if not line.strip():
                continue
            req = json.loads(line)

            def reply(obj, rid=req.get("id")):
                obj["id"] = rid
                try:
                    conn.sendall((json.dumps(obj) + "\n").encode())
                except OSError:
                    pass

            try:
                handle(req, reply)
            except Exception as e:  # noqa: BLE001
                reply({"ok": False, "error": repr(e)})
        return True

    conn.setblocking(False)
    GLib.io_add_watch(conn.fileno(), GLib.IO_IN | GLib.IO_HUP | GLib.IO_ERR, on_data)


try:
    os.unlink(SOCK)
except FileNotFoundError:
    pass
lst = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
lst.bind(SOCK)
lst.listen(4)
lst.setblocking(False)


def on_accept(fd, cond):
    try:
        conn, _ = lst.accept()
    except BlockingIOError:
        return True
    serve_client(conn)
    return True


GLib.io_add_watch(lst.fileno(), GLib.IO_IN, on_accept)
if len(sys.argv) > 1:
    view.load_uri(sys.argv[1])
print("listo", SOCK, flush=True)
Gtk.main()
