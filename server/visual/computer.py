"""One isolated desktop observation or preflighted input batch per invocation."""
import base64
import ctypes as c
import hashlib
import io
import json
import os
import shutil
import subprocess
import sys
import time


class DesktopError(Exception):
    pass


def require(ok, code):
    if not ok:
        raise DesktopError('computer_' + code)


def emit(value):
    print(json.dumps(value), flush=True)


def chord(backend, keys):
    held = []
    try:
        for key in keys:
            backend.key(key, True)
            held.append(key)
    finally:
        for key in reversed(held):
            backend.key(key, False)


def shortcut(value):
    keys = [k.strip().lower() for k in value.split('+')]
    require(keys[-1] and len(keys) <= 5 and len(set(keys)) == len(keys)
            and all(k in ('ctrl', 'shift', 'alt', 'meta') for k in keys[:-1]), 'key_unavailable')
    return keys


class X11:
    name = 'x11'

    def __init__(self):
        require(not os.getenv('WAYLAND_DISPLAY') and os.getenv('XDG_SESSION_TYPE') != 'wayland', 'wayland')
        require(os.getenv('DISPLAY'), 'no_display')
        x = self.x = c.CDLL('libX11.so.6')
        x.XOpenDisplay.restype = c.c_void_p
        self.d = c.c_void_p(x.XOpenDisplay(None))
        require(self.d, 'no_display')
        x.XDefaultRootWindow.restype = x.XStringToKeysym.restype = x.XKeycodeToKeysym.restype = c.c_ulong
        x.XKeysymToKeycode.restype = c.c_ubyte
        self.root = c.c_ulong(x.XDefaultRootWindow(self.d))
        self.index = x.XDefaultScreen(self.d)
        self.typer = shutil.which('xdotool')
        try:
            self.xt = c.CDLL('libXtst.so.6')
            self.input = bool(self.xt.XTestQueryExtension(self.d, *[c.byref(c.c_int()) for _ in range(4)]))
        except OSError:
            self.input = False

    def geometry(self):
        return 0, 0, self.x.XDisplayWidth(self.d, self.index), self.x.XDisplayHeight(self.d, self.index)

    def focus(self):
        window = c.c_ulong()
        self.x.XGetInputFocus(self.d, c.byref(window), c.byref(c.c_int()))
        if window.value == 1:  # PointerRoot, common on desktops without a window manager
            window = self.pointer()[1]
        return window.value

    def client_window(self):
        # GTK can give X input focus to a 1×1 proxy under the real client.
        # Follow only its ancestors; an unrelated active-window hint is unsafe.
        window = self.focus()
        for _ in range(12):
            if window <= 1 or window == self.root.value:
                return None
            parent = c.c_ulong()
            args = [c.c_int() for _ in range(6)]
            if not self.x.XGetGeometry(self.d, c.c_ulong(window), c.byref(parent), *map(c.byref, args)):
                return None
            x, y, width, height = args[:4]
            if width.value > 1 and height.value > 1:
                if not self.x.XTranslateCoordinates(self.d, c.c_ulong(window), self.root, 0, 0,
                                                    c.byref(x), c.byref(y), c.byref(parent)):
                    return None
                return window, (x.value, y.value, width.value, height.value)
            children = c.c_void_p()
            if not self.x.XQueryTree(self.d, c.c_ulong(window), c.byref(c.c_ulong()), c.byref(parent),
                                     c.byref(children), c.byref(c.c_uint())):
                return None
            if children:
                self.x.XFree(children)
            window = parent.value

    def bounds(self):
        client = self.client_window()
        return client and client[1]

    def active_id(self):
        client = self.client_window()
        return client and client[0]

    def title(self, handle=None):
        handle = handle or self.active_id()
        if not handle:
            return ''
        # _NET_WM_NAME carries UTF-8 even when the legacy WM_NAME is COMPOUND_TEXT.
        prop = c.c_void_p()
        count = c.c_ulong()
        atom = self.x.XInternAtom(self.d, b'_NET_WM_NAME', True)
        if atom and self.x.XGetWindowProperty(self.d, c.c_ulong(handle), atom, 0, 256, False, 0,
                c.byref(c.c_ulong()), c.byref(c.c_int()), c.byref(count), c.byref(c.c_ulong()), c.byref(prop)) == 0 and prop:
            try:
                if count.value:
                    return c.string_at(prop, count.value).decode('utf-8', 'replace')[:121]
            finally:
                self.x.XFree(prop)
        name = c.c_char_p()
        if self.x.XFetchName(self.d, c.c_ulong(handle), c.byref(name)) and name:
            try:
                return name.value.decode('utf-8', 'replace')[:121]
            finally:
                self.x.XFree(name)
        return ''

    def client_pid(self, handle):
        atom = self.x.XInternAtom(self.d, b'_NET_WM_PID', True)
        prop, count, fmt = c.c_void_p(), c.c_ulong(), c.c_int()
        if atom and self.x.XGetWindowProperty(self.d, c.c_ulong(handle), atom, 0, 1, False, 6,  # XA_CARDINAL
                c.byref(c.c_ulong()), c.byref(fmt), c.byref(count), c.byref(c.c_ulong()), c.byref(prop)) == 0 and prop:
            try:
                if fmt.value == 32 and count.value == 1:
                    return c.cast(prop, c.POINTER(c.c_ulong))[0]
            finally:
                self.x.XFree(prop)

    def windows(self):
        require(self.typer, 'window_unavailable')
        result = subprocess.run([self.typer, 'search', '--onlyvisible', '--maxdepth', '2', '--name', '.'],
                                capture_output=True, timeout=1)
        for value in result.stdout.splitlines()[:128]:
            handle = int(value)
            title = self.title(handle)
            if title:
                yield handle, title

    def watch_close(self):
        handle = self.active_id()
        require(handle, 'no_window')
        # Listen before the click, so even an immediate close cannot be missed.
        # Losing focus or being obscured is not proof of destruction.
        event = (c.c_long * 24)()
        self.x.XSelectInput(self.d, c.c_ulong(handle), 1 << 17)  # StructureNotifyMask
        self.sync()
        return lambda: self.x.XCheckTypedWindowEvent(self.d, c.c_ulong(handle), 17, c.byref(event))  # DestroyNotify

    def foreground(self, handle):
        # Respect the window manager when present. Xvfb can have no WM.
        wm = self.x.XInternAtom(self.d, ('WM_S%d' % self.index).encode(), True)
        args = ['windowactivate'] if wm and self.x.XGetSelectionOwner(self.d, wm) else ['windowraise', str(handle), 'windowfocus']
        subprocess.run([self.typer, *args, str(handle)], capture_output=True, timeout=1)

    def controls(self):
        # libatspi can terminate the process on a missing bus. Probe it through
        # Gio first so an optional control query never takes down screenshot mode.
        if not getattr(self, '_bus_checked', False):
            from gi.repository import Gio, GLib
            address = os.getenv('AT_SPI_BUS_ADDRESS')
            if not address:
                require(os.getenv('DBUS_SESSION_BUS_ADDRESS'), 'backend_missing')
                session = Gio.bus_get_sync(Gio.BusType.SESSION, None)
                address, = session.call_sync('org.a11y.Bus', '/org/a11y/bus', 'org.a11y.Bus',
                                             'GetAddress', None, GLib.VariantType.new('(s)'),
                                             Gio.DBusCallFlags.NONE, 350, None).unpack()
            flags = Gio.DBusConnectionFlags
            bus = Gio.DBusConnection.new_for_address_sync(
                address, flags.AUTHENTICATION_CLIENT | flags.MESSAGE_BUS_CONNECTION, None, None)
            bus.close_sync(None)
            self._bus_checked = True
        import gi
        gi.require_version('Atspi', '2.0')
        from gi.repository import Atspi as at
        at.set_timeout(150, 350)
        desktop = at.get_desktop(0)
        client = self.client_window()
        if not client:
            return
        handle, bounds = client
        stop = time.monotonic() + .45

        def children(node, limit=240):
            count = node.get_child_count()
            if count > limit:
                self.truncated = True
            for i in range(min(count, limit)):
                if time.monotonic() >= stop:
                    self.truncated = True
                    return
                child = node.get_child_at_index(i)
                if child:
                    yield child

        def rectangle(node):
            box = node.get_extents(at.CoordType.SCREEN)
            return box.x, box.y, box.width, box.height

        # Match the focused window, not an arbitrary application on the session bus.
        for app in children(desktop):
            for frame in children(app):
                if not frame.get_state_set().contains(at.StateType.ACTIVE):
                    continue
                origin = rectangle(frame)
                scale = 1
                if any(abs(x-y) > 12 for x, y in zip(bounds, origin)):
                    # GTK and Chromium can expose logical pixels on HiDPI X11.
                    # Require the active client PID and a single transform that
                    # explains the origin and both dimensions, not just the size.
                    if min(origin[2:]) <= 0 or app.get_process_id() != self.client_pid(handle):
                        continue
                    scale = bounds[2] / origin[2]
                    if not .5 <= scale <= 4 or any(abs(x-y*scale) > 8 for x, y in zip(bounds, origin)):
                        continue
                from collections import deque
                pending = deque([frame])
                budget = 240
                while pending and budget and time.monotonic() < stop:
                    node = pending.popleft()
                    budget -= 1
                    states = node.get_state_set()
                    if not states.contains(at.StateType.SHOWING):
                        continue
                    role = node.get_role_name()
                    if role in ('push button', 'toggle button', 'radio button', 'check box', 'text',
                                'entry', 'link', 'combo box', 'menu item', 'menu', 'page tab',
                                'list item', 'label', 'static', 'switch', 'slider', 'spin button'):
                        name = node.get_name()
                        if name or role in ('entry', 'text'):
                            enabled = role not in ('label', 'static') and states.contains(at.StateType.ENABLED)
                            editable = role in ('text', 'entry') and states.contains(at.StateType.EDITABLE)
                            rect = rectangle(node)
                            if scale != 1:
                                x, y, w, h = rect
                                rect = (bounds[0] + round((x-origin[0])*scale), bounds[1] + round((y-origin[1])*scale),
                                        round(w*scale), round(h*scale))
                            yield role, name, rect, enabled, node, editable
                    pending.extend(children(node, budget - len(pending)))
                self.truncated |= bool(pending)
                return

    def pointer(self):
        args = [c.c_ulong(), c.c_ulong()] + [c.c_int() for _ in range(5)]
        self.x.XQueryPointer(self.d, self.root, *map(c.byref, args))
        return args

    def cursor(self):
        args = self.pointer()
        return args[2].value, args[3].value

    def grab(self):
        from PIL import ImageGrab
        return ImageGrab.grab(xdisplay=os.environ['DISPLAY'])

    def sync(self):
        self.x.XSync(self.d, False)

    def move(self, x, y):
        require(self.xt.XTestFakeMotionEvent(self.d, self.index, x, y, 0), 'input_unconfirmed')
        self.x.XFlush(self.d)

    def button(self, name, down):
        n = ('left', 'middle', 'right', 'up', 'down', 'scroll_left', 'scroll_right').index(name) + 1
        require(self.xt.XTestFakeButtonEvent(self.d, n, down, 0), 'input_unconfirmed')
        self.x.XFlush(self.d)

    def key(self, code, down):
        require(self.xt.XTestFakeKeyEvent(self.d, code, down, 0), 'input_unconfirmed')

    def code(self, name):
        symbol = self.x.XStringToKeysym(name.encode())
        require(symbol, 'key_unavailable')
        code = self.x.XKeysymToKeycode(self.d, symbol)
        require(code, 'key_unavailable')
        return code

    def keyboard_state(self):
        # Refuse to race a held Shift/Control/Alt/Super. Never release the user's
        # modifiers or change a global lock to make injected text work.
        mask = self.pointer()[-1].value
        require(not mask & (1 | 4 | 8 | 64 | 128), 'user_interrupted')
        return bool(mask & 2)  # LockMask

    def prepare(self, step, caps=None):
        if step['action'] == 'key':
            names = dict(ctrl='Control_L', alt='Alt_L', shift='Shift_L', meta='Super_L',
                         enter='Return', esc='Escape', backspace='BackSpace', pageup='Prior',
                         pagedown='Next', space='space')
            return [self.code(names.get(k, k.capitalize())) if len(k) > 1 else self.code(k)
                    for k in shortcut(step['key'])]
        plan = []
        if caps is None:
            caps = self.keyboard_state()
        for char in step['text']:
            if caps and char.isascii():
                char = char.swapcase()
            sym = {'\n': 0xff0d, '\t': 0xff09}.get(char, ord(char))
            code = self.x.XKeysymToKeycode(self.d, sym) if sym < 128 or char in '\n\t' else 0
            if code and self.x.XKeycodeToKeysym(self.d, code, 0) == sym:
                plan.append([code])
            elif code and self.x.XKeycodeToKeysym(self.d, code, 1) == sym:
                plan.append([self.code('Shift_L'), code])
            else:
                require(self.typer and '\0' not in step['text'], 'text_unavailable')
                return ''.join(ch.swapcase() if caps and ch.isascii() else ch for ch in step['text'])
        return plan

    def type_text(self, plan):
        if isinstance(plan, str):
            # Allow the renderer to observe a remapped symbol before xdotool
            # restores the layout. Keep long inputs within the worker deadline.
            delay = min(80, 8000 // max(1, len(plan)))
            subprocess.run([self.typer, 'type', '--delay', str(delay), '--file', '-'], input=plan.encode(),
                           stdout=subprocess.DEVNULL, check=True, timeout=12)
        else:
            for keys in plan:
                chord(self, keys)


class Windows:
    name = 'win32'
    typer = 'unicode'

    def __init__(self):
        from ctypes import wintypes as w
        u = self.u = c.WinDLL('user32', use_last_error=True)
        if hasattr(u, 'SetProcessDpiAwarenessContext'):
            u.SetProcessDpiAwarenessContext(c.c_void_p(-4))
        else:
            u.SetProcessDPIAware()
        u.GetForegroundWindow.restype = w.HWND
        require(self.focus(), 'no_display')
        self.input = True

        class Mouse(c.Structure):
            _fields_ = [('x', w.LONG), ('y', w.LONG), ('data', w.DWORD), ('flags', w.DWORD),
                        ('time', w.DWORD), ('extra', c.c_size_t)]

        class Keyboard(c.Structure):
            _fields_ = [('vk', w.WORD), ('scan', w.WORD), ('flags', w.DWORD), ('time', w.DWORD),
                        ('extra', c.c_size_t)]

        class Payload(c.Union):
            _fields_ = [('mouse', Mouse), ('keyboard', Keyboard)]

        class Input(c.Structure):
            _fields_ = [('kind', w.DWORD), ('payload', Payload)]

        self.packet = lambda mouse, *args: Input(0, Payload(mouse=Mouse(*args))) if mouse else Input(
            1, Payload(keyboard=Keyboard(*args)))

    def geometry(self):
        return tuple(self.u.GetSystemMetrics(i) for i in range(76, 80))

    def focus(self):
        return self.u.GetForegroundWindow()

    def bounds(self, hwnd=None):
        from ctypes.wintypes import RECT, HWND
        rect = RECT()
        if self.u.GetWindowRect(HWND(hwnd or self.focus()), c.byref(rect)):
            return rect.left, rect.top, rect.right - rect.left, rect.bottom - rect.top

    def active_id(self):
        return self.focus()

    def title(self, handle=None):
        from ctypes.wintypes import HWND
        text = c.create_unicode_buffer(122)
        self.u.GetWindowTextW(HWND(handle or self.focus()), text, len(text))
        return text.value

    def windows(self):
        from ctypes import wintypes as w
        rows = []
        @c.WINFUNCTYPE(w.BOOL, w.HWND, w.LPARAM)
        def visit(hwnd, unused):
            handle = w.HWND(hwnd)
            if self.u.IsWindowVisible(handle) and not self.u.IsIconic(handle):
                title = self.title(hwnd)
                if title:
                    rows.append((hwnd, title))
            return len(rows) < 128
        self.u.EnumWindows(visit, 0)
        return rows

    def watch_close(self):
        from ctypes.wintypes import HWND
        handle = self.active_id()
        require(handle, 'no_window')
        return lambda: not self.u.IsWindow(HWND(handle))

    def foreground(self, handle):
        from ctypes.wintypes import HWND
        self.u.SetForegroundWindow(HWND(handle))

    def controls(self):
        from ctypes import wintypes as w
        rows = []
        @c.WINFUNCTYPE(w.BOOL, w.HWND, w.LPARAM)
        def visit(hwnd, unused):
            handle = w.HWND(hwnd)
            if not self.u.IsWindowVisible(handle):
                return True
            cls = c.create_unicode_buffer(128)
            self.u.GetClassNameW(handle, cls, len(cls))
            role = {'button':'button', 'edit':'entry', 'combobox':'combo box', 'static':'label'}.get(
                cls.value.lower())
            if role:
                # Never ask for the contents of an input field.
                text = c.create_unicode_buffer(101)
                if role in ('button', 'label'):
                    self.u.GetWindowTextW(handle, text, len(text))
                bounds = self.bounds(hwnd)
                if bounds and (text.value or role != 'label'):
                    rows.append((role, text.value, bounds, role != 'label' and self.u.IsWindowEnabled(handle), None, False))
            return len(rows) < 64
        self.u.EnumChildWindows(w.HWND(self.focus()), visit, 0)
        self.truncated = len(rows) >= 64
        return rows

    def cursor(self):
        from ctypes.wintypes import POINT
        p = POINT()
        require(self.u.GetCursorPos(c.byref(p)), 'no_display')
        return p.x, p.y

    def grab(self):
        from PIL import ImageGrab
        return ImageGrab.grab(all_screens=True)

    def sync(self):
        pass

    def send(self, event):
        require(self.u.SendInput(1, c.byref(event), c.sizeof(event)) == 1, 'input_unconfirmed')

    def move(self, x, y):
        require(self.u.SetCursorPos(x, y), 'input_unconfirmed')

    def button(self, name, down):
        if name in ('left', 'middle', 'right'):
            flag = dict(left=2, middle=32, right=8)[name]
            self.send(self.packet(True, 0, 0, 0, flag if down else flag*2))
        elif down:
            delta = 120 if name in ('up', 'scroll_right') else -120
            self.send(self.packet(True, 0, 0, delta, 4096 if name.startswith('scroll') else 2048))

    def key(self, code, down):
        extended = 1 if 33 <= code <= 46 or code == 91 else 0
        self.send(self.packet(False, code, 0, extended | (0 if down else 2)))

    def prepare(self, step):
        if step['action'] == 'type':
            return step['text'].encode('utf-16-le')
        codes = dict(ctrl=17, alt=18, shift=16, meta=91, esc=27, escape=27, backspace=8,
                     tab=9, enter=13, space=32, pageup=33, pagedown=34, end=35, home=36,
                     left=37, up=38, right=39, down=40, insert=45, delete=46)
        codes.update({'f'+str(i): 111+i for i in range(1, 25)})
        codes.update({ch: ord(ch.upper()) for ch in 'abcdefghijklmnopqrstuvwxyz0123456789'})
        keys = shortcut(step['key'])
        require(all(k in codes for k in keys), 'key_unavailable')
        return [codes[k] for k in keys]

    def type_text(self, plan):
        for i in range(0, len(plan), 2):
            unit = int.from_bytes(plan[i:i+2], 'little')
            for flags in (4, 6):
                self.send(self.packet(False, 0, unit, flags))


def digest(data):
    return hashlib.sha256(data).hexdigest()


def fit(w, h, edge):
    scale = min(1, edge/max(w, h))
    return max(1, round(w*scale)), max(1, round(h*scale))


def window_ref(b, req, handle, title):
    key = [req['binding'], b.name, os.getenv('DISPLAY'), handle, title]
    return digest(json.dumps(key).encode())[:16]


def window_list(b, req):
    active = b.active_id()
    rows = []
    for handle, title in b.windows():
        row = {'title': title[:120], 'ref': window_ref(b, req, handle, title)}
        if handle == active:
            row['active'] = True
        rows.append((handle, row))
    return rows


def window_info(b, req, screen):
    if req.get('view') == 'active' and not req.get('region'):
        title = b.title()
        if title:
            screen['window_title'] = title[:120]
    if req.get('windows'):
        try:
            rows = [row for _, row in window_list(b, req)]
            rows.sort(key=lambda row: not row.get('active'))
            screen['windows'] = rows[:32]
            if len(rows) > 32:
                screen['more_windows'] = True
        except (DesktopError, OSError, subprocess.SubprocessError):
            screen['windows_status'] = 'unavailable'


def await_window(b, req, edge, step, pointer, handle=None):
    deadline = time.monotonic() + step.get('timeout_ms', 800 if handle else 1500)/1000
    while True:
        require(b.cursor() == pointer, 'user_interrupted')
        current = b.active_id()
        if current and (current == handle if handle else b.title(current) == step['title']):
            geom, screen = viewport(b, req, edge)
            if current == b.active_id() and (handle or b.title(current) == step['title']):
                return geom, screen
        left = deadline - time.monotonic()
        require(left > 0, 'window_timeout')
        time.sleep(min(.025, left))


def viewport(b, req, edge):
    desktop = b.geometry()
    left, top, w, h = desktop
    require(w > 0 and h > 0, 'no_display')
    active = req.get('view') == 'active'
    spec = str(edge) + ('a' if active else '')
    if active:
        bounds = b.bounds()
        require(bounds, 'no_window')
        x, y, width, height = bounds
        x1, y1 = max(x, left), max(y, top)
        w, h = min(x+width, left+w)-x1, min(y+height, top+h)-y1
        left, top = x1, y1
        require(w > 0 and h > 0, 'no_window')
    if 'region' in req:
        region = req['region']
        x, y, rw, rh = [region[k] for k in ('x', 'y', 'width', 'height')]
        pw, ph = fit(w, h, edge)
        require(min(x, y) >= 0 and min(rw, rh) > 0 and x+rw <= pw and y+rh <= ph, 'out_of_bounds')
        dx, dy = round(x*w/pw), round(y*h/ph)
        left, top = left+dx, top+dy
        w, h = round((x+rw)*w/pw)-dx, round((y+rh)*h/ph)-dy
        spec += f'r{x}_{y}_{rw}_{rh}'
    geom = left, top, w, h
    width, height = fit(w, h, edge)
    identity = [req['binding'], b.name, os.getenv('DISPLAY'), desktop, b.focus()]
    if active or 'region' in req:
        identity.extend([spec, geom])
    view = spec + '-' + digest(json.dumps(identity).encode())[:32]
    return geom, {'view_id': view, 'width': width, 'height': height, 'backend': b.name,
                  'input': b.input, **({'view': 'active'} if active else {}),
                  **({'region': req['region']} if 'region' in req else {})}


def preview_point(x, y, geom, screen):
    left, top, w, h = geom
    if left <= x < left+w and top <= y < top+h:
        return {'x': round((x-left)*(screen['width']-1)/max(1, w-1)),
                'y': round((y-top)*(screen['height']-1)/max(1, h-1))}


def scan_controls(b, geom, screen):
    """Keep live handles local. Only project the public row across the process boundary."""
    rows = []
    b.truncated = False
    try:
        for role, name, rect, enabled, node, editable in b.controls():
            x, y, w, h = rect
            center = x+w//2, y+h//2
            pt = preview_point(*center, geom, screen)
            if not pt or w <= 0 or h <= 0:
                continue
            name = name or ''
            row = {'role': role, 'name': name[:100], **pt}
            if node is not None:
                from gi.repository import Atspi as at
                state = node.get_state_set()
                if state.contains(at.StateType.FOCUSED):
                    row['focused'] = True
                if role in ('check box', 'toggle button', 'radio button', 'switch'):
                    row['checked'] = state.contains(at.StateType.CHECKED)
                if role in ('page tab', 'list item'):
                    row['selected'] = state.contains(at.StateType.SELECTED)
            if len(name) > 100:
                row['name_truncated'] = True
            if enabled and b.input:
                key = [screen['view_id'], role, name, rect]
                row['ref'] = digest(json.dumps(key).encode())[:16]
                if editable:
                    row['editable'] = True
            rows.append((row, node, center, name))
    except Exception:
        return [], 'unavailable'
    return rows, ('truncated' if b.truncated else None if rows else 'none_observed')


def controls(b, geom, screen, label=None):
    rows, status = scan_controls(b, geom, screen)
    if label:
        rows.sort(key=lambda item: item[3] != label)
    visible = [row for row, _, _, _ in rows[:32]]
    result = {'elements': visible} if visible else {}
    if status:
        result['elements_status'] = status
    if len(rows) > 32:
        result['more_elements'] = True
    return result


def resolve(b, geom, screen, step, scan=None, pointer=None):
    end = time.monotonic() + step.get('timeout_ms', 0)/1000
    while True:
        if pointer is not None:
            require(b.cursor() == pointer, 'user_interrupted')
        rows, status = scan or scan_controls(b, geom, screen)
        scan = None
        require(status != 'unavailable', 'elements_unavailable')
        if 'ref' in step:
            matches = [r for r in rows if r[0].get('ref') == step['ref']]
            require(matches, 'element_changed')
            if step['action'] == 'fill':
                require(matches[0][0].get('editable'), 'fill_unavailable')
        else:
            require(status != 'truncated', 'elements_incomplete')
            if 'name' not in step:
                require(step['action'] == 'fill' and screen.get('view') == 'active'
                        and not screen.get('region'), 'field_selector_required')
            matches = [r for r in rows if 'ref' in r[0] and ('name' not in step or r[3] == step['name'])
                       and ('role' not in step or r[0]['role'] == step['role'])]
            if step['action'] == 'fill':
                matches = [r for r in matches if r[0].get('editable')]
        require(len(matches) <= 1, 'element_ambiguous')
        if matches:
            return matches[0]
        remaining = end - time.monotonic()
        if remaining <= 0:
            raise DesktopError('computer_element_missing')
        time.sleep(min(.08, remaining))


def confirm_edit(b, target, expected, req, edge, screen):
    row, node = target[:2]
    # Check only the field we just wrote. Never return its text or append it to a receipt.
    limit = time.monotonic() + .45
    def matches(field):
        try:
            size = field.get_character_count()
            return 0 < size <= 2048 and field.get_text(0, size) == expected
        except Exception:
            return False

    while True:
        if matches(node):
            return
        if time.monotonic() >= limit:
            break
        time.sleep(.03)
    # A reactive form can replace the DOM node during its input handler.
    # Re-resolve only for readback, never send a second edit.
    try:
        geom, current = viewport(b, req, edge)
        require(screen == current, 'view_changed')
        rebound = resolve(b, geom, screen, {'action':'fill', 'ref':row['ref']})
        if matches(rebound[1]) and viewport(b, req, edge)[1] == screen:
            return
    except Exception:
        pass
    raise DesktopError('computer_fill_unconfirmed')


def focus_field(b, node):
    from gi.repository import Atspi as at
    window = b.focus()
    try:
        node.grab_focus()
    except Exception:
        raise DesktopError('computer_focus_unconfirmed')
    end = time.monotonic()+.35
    while True:
        node.clear_cache()
        state = node.get_state_set()
        if state.contains(at.StateType.FOCUSED):
            break
        require(time.monotonic() < end, 'focus_unconfirmed')
        time.sleep(.025)
    require(window == b.focus() and state.contains(at.StateType.EDITABLE), 'focus_unconfirmed')


def semantic_plan(b, target, step, req, edge, screen):
    row, node, (x, y), _ = target
    if step['action'] == 'fill':
        require(node is not None, 'fill_unavailable')
        if node.get_editable_text_iface() is not None:
            def set_value():
                node.set_text_contents(step['text'])
                confirm_edit(b, target, step['text'], req, edge, screen)
            return set_value
        # Some renderers only expose focus and keyboard input. Never type into an
        # unverified window or replay through a second path after an uncertain edit.
        require(not any(c in step['text'] for c in '\r\n\t'), 'fill_unavailable')
        text = step['text']
        caps = b.keyboard_state()
        # Chromium exposes AT-SPI Text but not EditableText. A key synthesized
        # for a Unicode symbol can be remapped before the renderer consumes it.
        # Plan all ASCII runs first and verify each Unicode boundary in order.
        unicode = not text.isascii() and node.get_toolkit_name() == 'Chromium'
        if unicode:
            require(len(text) <= 256, 'text_limit')
            runs = [(i, b.prepare({'action':'type','text':char}, caps) if char.isascii() else None)
                    for i, char in enumerate(text)]
        else:
            plan = b.prepare(step, caps)
            require(not isinstance(plan, str) or len(plan) <= 256, 'text_limit')
        select_all = b.prepare({'action':'key', 'key':'ctrl+a'})
        def replace():
            window = b.focus()
            focus_field(b, node)
            require(caps == b.keyboard_state(), 'user_interrupted')
            chord(b, select_all)
            # Commit Ctrl+A before the separate AT-SPI connection sends text.
            b.sync()
            require(window == b.focus(), 'input_unconfirmed')
            if unicode:
                from gi.repository import Atspi as at
                for i, keys in runs:
                    if keys is not None:
                        b.type_text(keys)
                        continue
                    b.sync()
                    node.clear_cache()
                    require(window == b.focus() and node.get_state_set().contains(at.StateType.FOCUSED),
                            'input_unconfirmed')
                    require(at.generate_keyboard_event(0, text[i], at.KeySynthType.STRING), 'input_unconfirmed')
                    if i+1 < len(text):
                        confirm_edit(b, target, text[:i+1], req, edge, screen)
            else:
                b.type_text(plan)
            b.sync()
            confirm_edit(b, target, text, req, edge, screen)
        return replace
    if node is not None and 'name' in step and row['role'] in ('push button','toggle button','link'):
        if node.get_action_iface() is not None:
            for i in range(node.get_n_actions()):
                if node.get_action_name(i) in ('click','press','jump'):
                    return lambda: require(node.do_action(i), 'input_unconfirmed')
    return lambda: perform(b, {'action':'click','x':x,'y':y}, None)



def observation_key(screen, rows):
    # Ignore focus, hover and caret movement. These often arrive before the
    # actual dialog content, updated toggle or new page.
    return (screen['view_id'], [(r['role'], r['name'], r.get('checked'), r.get('selected'),
                                'ref' in r) for r in rows])


def follow_activation(b, req, edge, before):
    # Only wait when the agent did not provide a stronger postcondition.
    # Stay on the target machine and encode at most the final frame.
    end = time.monotonic() + .55
    while time.monotonic() < end:
        try:
            geom, screen = viewport(b, req, edge)
            screen.update(controls(b, geom, screen))
            useful = screen.get('elements') and not screen.get('elements_status')
            if useful and observation_key(screen, screen['elements']) != before:
                if viewport(b, req, edge)[1]['view_id'] != screen['view_id']:
                    continue
                if not screen.get('more_elements') and any('ref' in e for e in screen['elements']):
                    window_info(b, req, screen)
                    return {'screen':screen}
                break
            if screen.get('elements_status') == 'unavailable':
                break
        except DesktopError as error:
            if str(error) != 'computer_no_window':
                raise
        remaining = end - time.monotonic()
        if remaining <= 0:
            break
        time.sleep(min(.04, remaining))
    return observe(b, req, edge)


def snapshot(b, req, edge, probe=False):
    geom, screen = viewport(b, req, edge)
    auto = req.get('image') == 'auto'
    if auto or req.get('elements') or req.get('wait_for'):
        screen.update(controls(b, geom, screen, req.get('wait_for')))
    if probe:
        require(viewport(b, req, edge)[1]['view_id'] == screen['view_id'], 'view_changed')
        return screen, None
    if auto and not req.get('if_frame') and not (req.get('wait_ms') and not req.get('wait_for')):
        # A complete accessible answer needs no desktop pixels at all.
        useful = any('ref' in item or item['name'] == req.get('wait_for')
                     for item in screen.get('elements', []))
        if useful and not screen.get('elements_status') and not screen.get('more_elements'):
            require(viewport(b, req, edge)[1]['view_id'] == screen['view_id'], 'view_changed')
            return screen, None
    return screen, pixels(b, req, edge, geom, screen)


def pixels(b, req, edge, geom, screen):
    from PIL import Image
    left, top, w, h = geom
    dx, dy, dw, dh = b.geometry()
    img = b.grab()
    require(img.size == (dw, dh), 'view_changed')
    if geom != (dx, dy, dw, dh):
        img = img.crop((left-dx, top-dy, left-dx+w, top-dy+h))
    size = screen['width'], screen['height']
    if img.size != size:
        img = img.resize(size, getattr(Image, 'Resampling', Image).LANCZOS)
    require(viewport(b, req, edge)[1]['view_id'] == screen['view_id'], 'view_changed')
    cursor = preview_point(*b.cursor(), geom, screen)
    if cursor:
        screen['cursor'] = cursor
    screen['frame_id'] = digest(img.tobytes())
    return img


def observe(b, req, edge, baseline=None):
    label = req.get('wait_for')
    timeout = req.get('wait_ms', 2500 if label else 0)
    start = time.monotonic()
    limit = start + timeout/1000
    previous = baseline or req.get('if_frame')
    while True:
        try:
            screen, img = snapshot(b, req, edge, probe=bool(label))
        except DesktopError as error:
            if not label or time.monotonic() >= limit or str(error) not in ('computer_no_window','computer_view_changed'):
                raise
            time.sleep(.025)
            continue
        if not timeout and not label:
            break
        if label:
            matched = any(not item.get('name_truncated') and item['name'] == label for item in screen.get('elements', []))
        else:
            previous = previous or screen['frame_id']
            matched = screen['frame_id'] != previous
        now = time.monotonic()
        unavailable = label and screen.get('elements_status') == 'unavailable'
        if matched or now >= limit or unavailable:
            screen['wait'] = 'matched' if matched else ('unavailable' if unavailable else 'timeout')
            screen['waited_ms'] = round((now-start)*1000)
            break
        time.sleep(min(.045 if label else .09, limit-now))
    if label:
        # Keep the evidence from the successful scan. Never report a match
        # against an old window while returning an unrelated screenshot.
        if req.get('image') != 'auto' or screen['wait'] != 'matched' or req.get('if_frame') or screen.get('more_elements') or screen.get('elements_status'):
            geom, current = viewport(b, req, edge)
            require(current['view_id'] == screen['view_id'], 'view_changed')
            img = pixels(b, req, edge, geom, screen)
    window_info(b, req, screen)
    if img is None:
        return {'screen':screen}
    if 'steps' not in req and req.get('if_frame') == screen['frame_id']:
        return {'screen':screen, 'unchanged':True}

    if req.get('image', True):
        for quality in (82, 60, 35):
            buf = io.BytesIO()
            img.convert('RGB').save(buf, 'JPEG', quality=quality)
            if buf.tell() < 1500000:
                return {'screen': screen, 'image': base64.b64encode(buf.getvalue()).decode()}
        raise DesktopError('computer_capture_failed')
    return {'screen': screen}


def perform(b, step, plan):
    action = step['action']
    if action == 'wait':
        pointer = b.cursor()
        until = time.monotonic() + step['ms']/1000
        while time.monotonic() < until:
            time.sleep(max(0, min(.04, until-time.monotonic())))
            require(b.cursor() == pointer, 'user_interrupted')
    elif action == 'key':
        chord(b, plan)
    elif action == 'type':
        b.type_text(plan)
    else:
        x, y = step['x'], step['y']
        b.move(x, y)
        if action == 'move':
            return
        button = step.get('button', 'left')
        if action == 'scroll':
            button = step['direction']
            if button in ('left', 'right'):
                button = 'scroll_' + button
        for _ in range(step.get('ticks', step.get('count', 1))):
            b.button(button, True)
            try:
                if action == 'drag':
                    duration = step.get('duration_ms', 300)/1000
                    n = max(1, round(duration*60))
                    for i in range(1, n+1):
                        time.sleep(duration/n)
                        b.move(round(x+(step['to_x']-x)*i/n), round(y+(step['to_y']-y)*i/n))
            finally:
                b.button(button, False)
    b.sync()


def stopped(req, b, edge, screen, index, error, before_input=False):
    result = {'error':str(error), 'stopped':index, 'before_input':before_input}
    if req.get('image') == 'auto':
        # A new dialog invalidates the old coordinates, not the right to see
        # the current foreground. Never expand a requested crop on failure.
        try:
            recovery = dict(req, image=True, elements=True, wait_ms=0, wait_for=None)
            if str(error) == 'computer_window_missing':
                recovery['windows'] = True
            frame = observe(b, recovery, edge)
            if not req.get('region') or frame['screen']['view_id'] == screen['view_id']:
                result['frame'] = frame
        except Exception:
            pass
    return result


def main(req):
    try:
        b = Windows() if sys.platform == 'win32' else X11()
    except OSError:
        raise DesktopError('computer_backend_missing')
    from PIL import Image
    if req.get('view') == 'status':
        require(b.name != 'x11' or getattr(Image.core, 'HAVE_XCB', False), 'backend_missing')
        return {'available': True, 'backend': b.name, 'input': b.input,
                'text': 'unicode' if b.typer else 'keyboard_layout',
                **({'unicode_batch_limit': 256} if b.name == 'x11' and b.typer else {})}
    if 'steps' not in req:
        return observe(b, req, req.get('max_edge', 1280))
    require(b.input, 'input_unavailable')
    spec = req['view_id'].split('-')[0]
    size, _, region = spec.partition('r')
    if size.endswith('a'):
        req['view'] = 'active'
    if region:
        req['region'] = dict(zip(('x','y','width','height'), map(int,region.split('_'))))
    edge = int(size.rstrip('a'))
    require(320 <= edge <= 2048, 'view_changed')
    (left, top, w, h), screen = viewport(b, req, edge)
    if screen['view_id'] != req['view_id']:
        return stopped(req, b, edge, {'view_id':req['view_id']}, 0, DesktopError('computer_view_changed'))
    plans = []
    geom = left, top, w, h
    pointer = b.cursor()
    switched = False
    initial = None
    for i, step in enumerate(req['steps']):
        switched |= step['action'] in ('focus_window', 'wait_window')
        if not switched and step['action'] in ('activate', 'fill') and not step.get('timeout_ms'):
            # Preflight against one coherent scan. Resolve again after each input.
            try:
                if initial is None:
                    initial = scan_controls(b, geom, screen)
                resolve(b, geom, screen, step, initial)
            except DesktopError as error:
                return stopped(req, b, edge, screen, i, error)
        for prefix in ('', 'to_'):
            kx, ky = prefix+'x', prefix+'y'
            if kx in step:
                require(not switched, 'view_changed')
                require(0 <= step[kx] < screen['width'] and 0 <= step[ky] < screen['height'], 'out_of_bounds')
                step[kx] = left + round(step[kx]*(w-1)/max(1, screen['width']-1))
                step[ky] = top + round(step[ky]*(h-1)/max(1, screen['height']-1))
        plans.append(b.prepare(step) if step['action'] in ('type', 'key') else None)
    require(sum(len(p) for p in plans if isinstance(p, str)) <= 256, 'text_limit')
    baseline = None
    if 'if_frame' in req or (req.get('wait_ms') and not req.get('wait_for')):
        baseline = snapshot(b, dict(req, image=False, elements=False, wait_for=None), edge)[0]['frame_id']
        if req.get('if_frame', baseline) != baseline:
            return stopped(req, b, edge, screen, 0, DesktopError('computer_frame_changed'))
    follow = None
    closing = req['steps'][-1]['action'] == 'wait_closed'
    for i, step in enumerate(req['steps']):
        action = step['action']
        if action == 'wait_closed':
            deadline = time.monotonic() + step.get('timeout_ms', 1500)/1000
            while not closed():
                if time.monotonic() >= deadline:
                    return stopped(req, b, edge, screen, i, DesktopError('computer_window_still_open'))
                time.sleep(.02)
            emit({'ready': i})
            if sys.stdin.readline().strip() != 'go':
                sys.exit(0)
            emit({'completed': i+1})
            break
        execute = None
        keyboard_focus = None
        check_typed = None
        try:
            require(b.cursor() == pointer, 'user_interrupted')
            if action == 'wait_window':
                req['view'] = 'active'
                req.pop('region', None)
                geom, screen = await_window(b, req, edge, step, pointer)
            elif action == 'focus_window':
                matches = [h for h, row in window_list(b, req) if row['ref'] == step['ref']]
                require(len(matches) == 1, 'window_missing')
            elif action in ('activate', 'fill'):
                scan = scan_controls(b, geom, screen)
                target = resolve(b, geom, screen, step, scan, pointer)
                if (action == 'activate' and i == len(req['steps'])-1 and req.get('image') == 'auto'
                        and not any(k in req for k in ('wait_for','wait_ms','after_ms','if_frame')) and scan[0]):
                    follow = observation_key(screen, (item[0] for item in scan[0][:32]))
                execute = semantic_plan(b, target, step, req, edge, screen)
            require(viewport(b, req, edge)[1] == screen, 'view_changed')
            if action in ('type', 'key'):
                if b.name == 'x11':
                    b.keyboard_state()
                keyboard_focus = b.focus()
                require(keyboard_focus and b.bounds(), 'focus_unconfirmed')
                # Preserve raw typing semantics. When typing into an empty
                # accessible field just before Enter, verify it before submitting.
                following = req['steps'][i+1] if i+1 < len(req['steps']) else {}
                if (action == 'type' and following.get('action') == 'key'
                        and following['key'].lower() == 'enter' and b.name == 'x11'
                        and not any(ch in step['text'] for ch in '\r\n\t')):
                    rows, _ = scan_controls(b, geom, screen)
                    fields = [row for row in rows if row[0].get('editable') and row[0].get('focused')]
                    if len(fields) == 1:
                        try:
                            if fields[0][1].get_character_count() == 0:
                                check_typed = fields[0]
                        except Exception:
                            raise DesktopError('computer_focus_unconfirmed')
            require(b.cursor() == pointer, 'user_interrupted')
        except DesktopError as error:
            return stopped(req, b, edge, screen, i, error)
        emit({'ready': i})
        if sys.stdin.readline().strip() != 'go':
            sys.exit(0)
        try:
            require(b.cursor() == pointer, 'user_interrupted')
            require(viewport(b, req, edge)[1] == screen, 'view_changed')
            if keyboard_focus is not None:
                require(b.focus() == keyboard_focus, 'focus_unconfirmed')
            if closing and i == len(req['steps']) - 2:
                closed = b.watch_close()
        except DesktopError as error:
            return stopped(req, b, edge, screen, i, error, before_input=True)
        try:
            if action == 'focus_window':
                handle = matches[0]
                require(window_ref(b, req, handle, b.title(handle)) == step['ref'], 'window_missing')
                b.foreground(handle)
                req['view'] = 'active'
                req.pop('region', None)
                geom, screen = await_window(b, req, edge, step, pointer, handle)
            elif execute:
                execute()
            elif action != 'wait_window':
                perform(b, step, plans[i])
                if check_typed:
                    confirm_edit(b, check_typed, step['text'], req, edge, screen)
        except DesktopError as error:
            if str(error) in ('computer_focus_unconfirmed', 'computer_fill_unconfirmed', 'computer_window_missing',
                              'computer_window_timeout', 'computer_user_interrupted'):
                return stopped(req, b, edge, screen, i, error)
            raise
        if action in ('move','drag','click','scroll','activate'):
            pointer = b.cursor()
        emit({'completed': i+1, 'text_verified': bool(check_typed)})

    if closing and req.get('view') == 'active' and not b.active_id():
        return {'window_closed': True}
    waiting = closing or req.get('wait_ms') or req.get('wait_for')
    verified = req.get('image') == 'auto' and action in ('wait_window','focus_window','fill')
    try:
        if follow is not None:
            return follow_activation(b, req, edge, follow)
        time.sleep(req.get('after_ms', 0 if waiting or verified else 150)/1000)
        return observe(b, req, edge, baseline)
    except Exception:
        return {'capture_error': 'computer_capture_failed'}


if __name__ == '__main__':
    try:
        emit(main(json.loads(sys.stdin.buffer.readline())))
    except DesktopError as error:
        emit({'error': str(error)})
    except (ImportError, FileNotFoundError):
        emit({'error': 'computer_backend_missing'})
    except Exception:
        emit({'error': 'computer_capture_failed'})
