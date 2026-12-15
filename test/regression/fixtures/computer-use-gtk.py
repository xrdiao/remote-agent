import gi, json, os, pathlib
assert os.environ['HOME'] == os.environ['RA_MCP_TEST_ROOT'] == os.environ['XDG_RUNTIME_DIR']
assert os.environ['HOME'].startswith('/tmp/.test-rd-desktop-')
gi.require_version('Gtk','3.0')
from gi.repository import Gtk,GLib
root=Gtk.Window(title='RD notes')
root.set_default_size(560,340)
root.move(280,160)
box=Gtk.Box(orientation=Gtk.Orientation.VERTICAL,spacing=18,margin=24)
entry=Gtk.Entry()
entry.get_accessible().set_name('Note')
button=Gtk.Button(label='Save draft')
status=Gtk.Label(label='Ready')
for w in (entry,button,status,Gtk.Button(label='More'),Gtk.Button(label='More')):
    box.pack_start(w,False,False,0)
root.add(box)
entry.connect('changed',lambda e: status.set_text('Edited') if '!' in e.get_text() else None)
state={'clicks':0}
def saved():
    status.set_text('Saved')
    button.set_label('Open draft')
    return False
def press(widget):
    if widget.get_label()=='Open draft':
        widget.set_label('Close draft')
        status.set_text('Opened '+entry.get_text())
        entry.set_max_length(3)
        return
    state['clicks']+=1
    state['text']=entry.get_text()
    (pathlib.Path(os.environ['HOME'])/'state.json').write_text(json.dumps(state))
    GLib.timeout_add(380,saved)
button.connect('clicked',press)
def move():
    if (pathlib.Path(os.environ['HOME'])/'move').exists():
        root.move(540,320)
        return False
    return True
GLib.timeout_add(25,move)
Gtk.Settings.get_default().set_property('gtk-cursor-blink',False)
root.show_all()
root.get_window().focus(0)
GLib.timeout_add(200,lambda: (pathlib.Path.home()/'ready').touch())
Gtk.main()
