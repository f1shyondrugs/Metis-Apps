"""Private gtk-layer-shell helper. stdin closure revokes the mapped surface."""
import json
import os
import sys
import cairo
import gi
gi.require_version("Gtk", "3.0")
gi.require_version("GtkLayerShell", "0.1")
from gi.repository import Gtk, Gdk, GLib, GtkLayerShell as Layer

def main():
    if os.getuid() == 0 or os.environ.get("GDK_BACKEND") != "wayland" or not Layer.is_supported():
        raise RuntimeError("Wayland layer shell unavailable")
    req = json.loads(sys.argv[1])
    output = req["output"]
    screen = Gdk.Screen.get_default()
    matches = [i for i in range(screen.get_n_monitors())
               if screen.get_monitor_plug_name(i) == output["name"]]
    if len(matches) != 1:
        raise RuntimeError("Cannot identify requested output")
    monitor = screen.get_display().get_monitor(matches[0])
    rect = monitor.get_geometry()
    if [rect.x, rect.y, rect.width, rect.height] != [output[k] for k in ("x","y","width","height")]:
        raise RuntimeError("GTK and compositor output geometry disagree")
    window = Gtk.Window()
    window.set_accept_focus(False)
    window.set_focus_on_map(False)
    window.set_app_paintable(True)
    visual = screen.get_rgba_visual()
    if not visual:
        raise RuntimeError("No transparent visual")
    window.set_visual(visual)
    Layer.init_for_window(window)
    Layer.set_namespace(window, req["namespace"])
    Layer.set_layer(window, Layer.Layer.OVERLAY)
    Layer.set_keyboard_mode(window, Layer.KeyboardMode.NONE)
    Layer.set_monitor(window, monitor)
    Layer.set_exclusive_zone(window, -1)
    for edge in (Layer.Edge.TOP, Layer.Edge.BOTTOM, Layer.Edge.LEFT, Layer.Edge.RIGHT):
        Layer.set_anchor(window, edge, True)
    passive = False
    def make_passive(w):
        nonlocal passive
        w.get_window().input_shape_combine_region(cairo.Region(), 0, 0)
        passive = True
    window.connect("realize", make_passive)
    window.connect("unmap", lambda *_: Gtk.main_quit())
    shown = False
    announced = False
    def draw(w, cr):
        nonlocal announced
        cr.set_operator(cairo.OPERATOR_SOURCE)
        cr.set_source_rgba(0,0,0,0)
        cr.paint()
        if shown and w.get_allocated_width() == rect.width and w.get_allocated_height() == rect.height:
            cr.set_source_rgba(1,0.75,0.05,1)
            cr.set_line_width(3)
            kind = req.get("kind", "point")
            if kind == "activity":
                cr.rectangle(2, 2, rect.width-4, rect.height-4)
                cr.stroke()
                cr.set_source_rgba(0.08, 0.08, 0.08, 0.95)
                cr.rectangle(8, 8, 184, 28)
                cr.fill()
                cr.set_source_rgba(1, 1, 1, 1)
                cr.set_font_size(14)
                cr.move_to(16, 27)
                cr.show_text("Computer Use active")
            elif kind == "rect":
                cr.rectangle(req["x"]+1.5, req["y"]+1.5, req["width"]-3, req["height"]-3)
                cr.stroke()
            elif kind == "point":
                cr.arc(req["x"],req["y"],10,0,6.2831853)
                cr.stroke()
            else:
                Gtk.main_quit()
                return True
            if not announced:
                announced = True
                print("drawn", flush=True)
        return True
    def command(fd, condition):
        nonlocal shown
        if condition & (GLib.IO_HUP | GLib.IO_ERR) or os.read(0,1) != b"1" or shown:
            Gtk.main_quit()
            return False
        shown = True
        window.queue_draw()
        return True
    window.connect("draw", draw)
    def mapped(*_):
        if not passive:
            Gtk.main_quit()
        else:
            print("mapped", flush=True)
        return False
    window.connect("map-event", mapped)
    GLib.io_add_watch(0,GLib.IO_IN | GLib.IO_HUP | GLib.IO_ERR, command)
    GLib.timeout_add(req["ttlMs"],lambda: Gtk.main_quit() or False)
    window.show_all()
    Gtk.main()
if __name__ == "__main__":
    main()
