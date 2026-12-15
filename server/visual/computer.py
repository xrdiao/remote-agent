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
        return window.value

    def bounds(self):
        focus = self.focus()
        if focus <= 1:
            return None
        window = c.c_ulong(focus)
        parent = c.c_ulong()
        args = [c.c_int() for _ in range(6)]
        if not self.x.XGetGeometry(self.d, window, c.byref(parent), *map(c.byref, args)):
            return None
        x, y, width, height = args[:4]
        if not self.x.XTranslateCoordinates(self.d, window, self.root, 0, 0,
                                            c.byref(x), c.byref(y), c.byref(parent)):
            return None
        return x.value, y.value, width.value, height.value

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
        import pyatspi as at
        from gi.repository import Atspi
        Atspi.set_timeout(150, 350)
        stop = time.monotonic() + .45
        desktop = at.Registry.getDesktop(0)
        bounds = self.bounds()
        if not bounds:
            return
        # Match the focused window, not an arbitrary application on the session bus.
        for app in desktop:
            if time.monotonic() >= stop:
                self.truncated = True
                return
            for frame in app:
                if not frame.getState().contains(at.STATE_ACTIVE):
                    continue
                box = list(frame.queryComponent().getExtents(at.DESKTOP_COORDS))
                if any(abs(x-y) > 12 for x, y in zip(bounds, box)):
                    continue
                from collections import deque
                pending = deque([frame])
                budget = 240
                while pending and budget and time.monotonic() < stop:
                    node = pending.popleft()
                    budget -= 1
                    if not node:
                        continue
                    states = node.getState()
                    if not states.contains(at.STATE_SHOWING):
                        continue
                    role = node.getRoleName()
                    if role in ('push button', 'toggle button', 'radio button', 'check box', 'text',
                                'entry', 'link', 'combo box', 'menu item', 'menu', 'page tab',
                                'list item', 'label', 'static', 'switch', 'slider', 'spin button'):
                        name = node.name
                        if name or role in ('entry', 'text'):
                            rect = list(node.queryComponent().getExtents(at.DESKTOP_COORDS))
                            enabled = role not in ('label', 'static') and states.contains(at.STATE_ENABLED)
                            editable = role in ('text', 'entry') and states.contains(at.STATE_EDITABLE)
                            yield role, name, rect, enabled, node, editable
                    count = node.childCount
                    if count > budget - len(pending):
                        self.truncated = True
                    for i in range(min(count, budget - len(pending))):
                        pending.append(node[i])
                self.truncated |= bool(pending)
                return

    def cursor(self):
        args = [c.c_ulong(), c.c_ulong()] + [c.c_int() for _ in range(5)]
        self.x.XQueryPointer(self.d, self.root, *map(c.byref, args))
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

    def prepare(self, step):
        if step['action'] == 'key':
            names = dict(ctrl='Control_L', alt='Alt_L', shift='Shift_L', meta='Super_L',
                         enter='Return', esc='Escape', backspace='BackSpace', pageup='Prior',
                         pagedown='Next', space='space')
            return [self.code(names.get(k, k.capitalize())) if len(k) > 1 else self.code(k)
                    for k in shortcut(step['key'])]
        plan = []
        for char in step['text']:
            sym = {'\n': 0xff0d, '\t': 0xff09}.get(char, ord(char))
            code = self.x.XKeysymToKeycode(self.d, sym) if sym < 128 or char in '\n\t' else 0
            if code and self.x.XKeycodeToKeysym(self.d, code, 0) == sym:
                plan.append([code])
            elif code and self.x.XKeycodeToKeysym(self.d, code, 1) == sym:
                plan.append([self.code('Shift_L'), code])
            else:
                require(self.typer and '\0' not in step['text'], 'text_unavailable')
                return step['text']
        return plan

    def type_text(self, plan):
        if isinstance(plan, str):
            subprocess.run([self.typer, 'type', '--delay', '18', '--file', '-'], input=plan.encode(),
                           stdout=subprocess.DEVNULL, check=True, timeout=6)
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


def resolve(b, geom, screen, step):
    end = time.monotonic() + step.get('timeout_ms', 0)/1000
    while True:
        rows, status = scan_controls(b, geom, screen)
        require(status != 'unavailable', 'elements_unavailable')
        if 'ref' in step:
            matches = [r for r in rows if r[0].get('ref') == step['ref']]
            require(matches, 'element_changed')
        else:
            require(status != 'truncated', 'elements_incomplete')
            matches = [r for r in rows if 'ref' in r[0] and r[3] == step['name']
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


def confirm_edit(node, expected):
    # Check only the field we just wrote. Never return its text or append it to a receipt.
    limit = time.monotonic() + .45
    try:
        text = node.queryText()
        while True:
            size = text.characterCount
            if 0 < size <= 2048 and text.getText(0, size) == expected:
                return
            if time.monotonic() >= limit:
                break
            time.sleep(.03)
    except Exception:
        pass
    raise DesktopError('computer_fill_unconfirmed')


def semantic_plan(b, target, step):
    row, node, (x, y), _ = target
    if step['action'] == 'fill':
        require(node is not None, 'fill_unavailable')
        try:
            editable = node.queryEditableText()
        except (NotImplementedError, AttributeError):
            editable = None
        if editable is not None:
            def set_value():
                require(editable.setTextContents(step['text']), 'fill_unconfirmed')
                confirm_edit(node, step['text'])
            return set_value
        # Some renderers only expose focus and keyboard input. Never type into an
        # unverified window or replay through a second path after an uncertain edit.
        require(not any(c in step['text'] for c in '\r\n\t'), 'fill_unavailable')
        plan = b.prepare(step)
        require(not isinstance(plan, str) or len(plan) <= 256, 'text_limit')
        select_all = b.prepare({'action':'key', 'key':'ctrl+a'})
        def replace():
            import pyatspi as at
            window = b.focus()
            try:
                node.queryComponent().grabFocus()
            except Exception:
                raise DesktopError('computer_focus_unconfirmed')
            end = time.monotonic()+.35
            while not node.getState().contains(at.STATE_FOCUSED):
                require(time.monotonic() < end, 'focus_unconfirmed')
                time.sleep(.025)
            require(window == b.focus() and node.getState().contains(at.STATE_EDITABLE), 'focus_unconfirmed')
            chord(b, select_all)
            b.type_text(plan)
            b.sync()
            confirm_edit(node, step['text'])
        return replace
    if node is not None and 'name' in step and row['role'] in ('push button','toggle button','link'):
        try:
            api = node.queryAction()
            for i in range(api.nActions):
                if api.getName(i) in ('click','press','jump'):
                    return lambda: require(api.doAction(i), 'input_unconfirmed')
        except (NotImplementedError, AttributeError):
            pass
    return lambda: perform(b, {'action':'click','x':x,'y':y}, None)



def snapshot(b, req, edge):
    from PIL import Image
    geom, screen = viewport(b, req, edge)
    left, top, w, h = geom
    auto = req.get('image') == 'auto'
    if auto or req.get('elements') or req.get('wait_for'):
        screen.update(controls(b, geom, screen, req.get('wait_for')))
    if auto and not req.get('if_frame') and not (req.get('wait_ms') and not req.get('wait_for')):
        # A complete accessible answer needs no desktop pixels at all.
        useful = any('ref' in item or item['name'] == req.get('wait_for')
                     for item in screen.get('elements', []))
        if useful and not screen.get('elements_status') and not screen.get('more_elements'):
            require(viewport(b, req, edge)[1]['view_id'] == screen['view_id'], 'view_changed')
            return screen, None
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
    return screen, img


def observe(b, req, edge, baseline=None):
    label = req.get('wait_for')
    timeout = req.get('wait_ms', 2500 if label else 0)
    start = time.monotonic()
    limit = start + timeout/1000
    previous = baseline or req.get('if_frame')
    while True:
        screen, img = snapshot(b, req, edge)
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
        time.sleep(min(.09, limit-now))
    if img is None:
        if screen.get('wait') == 'timeout':
            screen, img = snapshot(b, dict(req, image=True, elements=True), edge)
            screen.update(wait='timeout', waited_ms=round((time.monotonic()-start)*1000))
        else:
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
        time.sleep(step['ms']/1000)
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


def stopped(req, b, edge, screen, index, error):
    result = {'error':str(error), 'stopped':index}
    if req.get('image') == 'auto':
        try:
            frame = observe(b, dict(req, image=True, elements=True, wait_ms=0, wait_for=None), edge)
            if frame['screen']['view_id'] == screen['view_id']:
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
    require(screen['view_id'] == req['view_id'], 'view_changed')
    plans = []
    geom = left, top, w, h
    for i, step in enumerate(req['steps']):
        if step['action'] in ('activate', 'fill') and not step.get('timeout_ms'):
            # Validate all immediate selectors before sending any input.
            try:
                resolve(b, geom, screen, step)
            except DesktopError as error:
                return stopped(req, b, edge, screen, i, error)
        for prefix in ('', 'to_'):
            kx, ky = prefix+'x', prefix+'y'
            if kx in step:
                require(0 <= step[kx] < screen['width'] and 0 <= step[ky] < screen['height'], 'out_of_bounds')
                step[kx] = left + round(step[kx]*(w-1)/max(1, screen['width']-1))
                step[ky] = top + round(step[ky]*(h-1)/max(1, screen['height']-1))
        plans.append(b.prepare(step) if step['action'] in ('type', 'key') else None)
    require(sum(len(p) for p in plans if isinstance(p, str)) <= 256, 'text_limit')
    baseline = None
    if 'if_frame' in req or (req.get('wait_ms') and not req.get('wait_for')):
        baseline = snapshot(b, dict(req, image=False, elements=False, wait_for=None), edge)[0]['frame_id']
        require(req.get('if_frame', baseline) == baseline, 'frame_changed')
    for i, step in enumerate(req['steps']):
        semantic = step['action'] in ('activate', 'fill')
        execute = None
        try:
            if semantic:
                target = resolve(b, geom, screen, step)
                execute = semantic_plan(b, target, step)
            if not i or semantic or req.get('view') == 'active':
                require(viewport(b, req, edge)[1] == screen, 'view_changed')
        except DesktopError as error:
            return stopped(req, b, edge, screen, i, error)
        # Resolve dynamic targets before asking the Relay to authorize this input.
        emit({'ready': i})
        if sys.stdin.readline().strip() != 'go':
            sys.exit(0)
        if not i or semantic or req.get('view') == 'active':
            require(viewport(b, req, edge)[1] == screen, 'view_changed')
        if execute:
            try:
                execute()
            except DesktopError as error:
                if str(error) == 'computer_focus_unconfirmed':
                    return stopped(req, b, edge, screen, i, error)
                raise
        else:
            perform(b, step, plans[i])
        emit({'completed': i+1})

    waiting = req.get('wait_ms') or req.get('wait_for')
    time.sleep(req.get('after_ms', 0 if waiting else 150)/1000)
    try:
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
