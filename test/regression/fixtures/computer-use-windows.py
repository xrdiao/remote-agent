import gi, pathlib, os
assert os.environ['HOME'] == os.environ['RA_MCP_TEST_ROOT'] == os.environ['XDG_RUNTIME_DIR']
assert os.environ['HOME'].startswith('/tmp/.test-rd-desktop-')
gi.require_version('Gtk', '3.0')
from gi.repository import Gtk, GLib

home = pathlib.Path.home()
root = Gtk.Window(title='RD desk')
root.move(100,100)
box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL,spacing=12,margin=24)
root.add(box)
root.set_default_size(430,260)
status = Gtk.Label(label='Inbox')
pin = Gtk.CheckButton(label='Pin draft')
box.add(status)
box.add(pin)
pin.connect('toggled',lambda widget: None if widget.get_active() else (home/'unpin').touch())


def rename():
    popup = Gtk.Window(title='Rename draft', transient_for=root, modal=True)
    popup.move(200,185)
    panel = Gtk.Box(orientation=Gtk.Orientation.VERTICAL,spacing=12,margin=24)
    popup.add(panel)
    field = Gtk.Entry()
    field.get_accessible().set_name('New title')
    panel.add(field)
    save = Gtk.Button(label='Apply')
    def apply(_):
        status.set_text('Saved ' + field.get_text())
        (home/'saved').write_text(field.get_text())
        popup.destroy()
        root.get_window().focus(0)
    save.connect('clicked',apply)
    panel.add(save)
    popup.show_all()
    popup.get_window().focus(0)
    return False


def launch(_):
    (home/'launched').touch()
    GLib.timeout_add(240,rename)


button = Gtk.Button(label='Rename')
button.connect('clicked',launch)
box.add(button)
button = Gtk.Button(label='Discard')
button.connect('clicked',lambda _: (home/'discarded').touch())
box.add(button)
root.show_all()
root.get_window().focus(0)
GLib.timeout_add(200,lambda: (home/'ready').touch())
Gtk.main()
