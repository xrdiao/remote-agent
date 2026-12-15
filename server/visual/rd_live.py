"""RD local visual controller. Only for agents already allowed to run local code."""
import ctypes as c
import importlib.util
import json
import os
from pathlib import Path
import queue
import signal
import subprocess
import sys
import threading
import time
from typing import NamedTuple

spec = importlib.util.spec_from_file_location('_rd_desktop', Path(__file__).with_name('computer.py'))
desktop = importlib.util.module_from_spec(spec)
spec.loader.exec_module(desktop)
require = desktop.require
DesktopError = desktop.DesktopError


def backend():
    return desktop.Windows() if sys.platform == 'win32' else desktop.X11()


def window(b):
    focus = b.focus()
    if b.name == 'x11':
        return (focus, *(b.client_window(focus) or (None, None)))
    return (focus, focus, b.bounds(focus))


class Frame(NamedTuple):
    seq: int
    at: float
    image: object
    captured: float


class _XImage(c.Structure):
    _fields_ = [('width', c.c_int), ('height', c.c_int), ('xoffset', c.c_int),
                ('format', c.c_int), ('data', c.c_void_p), ('byte_order', c.c_int),
                ('unit', c.c_int), ('bit_order', c.c_int), ('pad', c.c_int),
                ('depth', c.c_int), ('stride', c.c_int), ('bits', c.c_int),
                ('red', c.c_ulong), ('green', c.c_ulong), ('blue', c.c_ulong)]


def pixels(b, box):
    from PIL import Image, ImageGrab
    x, y, w, h = box
    if b.name == 'win32':
        return ImageGrab.grab(bbox=(x, y, x+w, y+h), all_screens=True).convert('RGB')
    # Read only the requested rectangle over the same X connection every frame.
    b.x.XGetImage.restype = c.POINTER(_XImage)
    ptr = b.x.XGetImage(b.d, b.root, x, y, w, h, c.c_ulong(-1), 2)
    require(ptr, 'capture_failed')
    try:
        image = ptr.contents
        if (image.bits, image.byte_order, image.red, image.green, image.blue) == (32, 0, 0xff0000, 0xff00, 0xff):
            return Image.frombytes('RGB', (w,h), c.string_at(image.data, image.stride*h),
                                   'raw', 'BGRX', image.stride)
    finally:
        b.x.XDestroyImage(ptr)
    return b.grab().crop((x, y, x+w, y+h))


def _input_worker():
    # This process owns all injected input. Client exit closes the pipe even
    # when a local policy crashes or is killed without running its finally.
    init = json.loads(sys.stdin.buffer.readline())
    b = backend()
    require(b.input, 'input_unavailable')
    expected = window(b)
    require(expected[0] and expected[1] and expected[2] and b.title() == init['title'], 'focus_unconfirmed')
    origin = expected[2]
    x, y, w, h = init['region'] or [0,0,origin[2],origin[3]]
    require(all(type(v) is int for v in (x,y,w,h)) and 0 <= x < x+w <= origin[2]
            and 0 <= y < y+h <= origin[3], 'out_of_bounds')
    x, y = x+origin[0], y+origin[1]
    sx, sy, sw, sh = b.geometry()
    require(sx <= x and x+w <= sx+sw and sy <= y and y+h <= sy+sh, 'out_of_bounds')
    if b.name == 'x11':
        b.keyboard_state()
    pointer = b.cursor()
    held = desktop.HeldInput(b)
    inbox = queue.Queue()

    def reader():
        try:
            pipe = os.fdopen(os.dup(0), 'rb')
            while True:
                line = pipe.readline()
                if not line:
                    return
                inbox.put(json.loads(line))
        finally:
            inbox.put(None)

    threading.Thread(target=reader, daemon=True).start()
    signal.signal(signal.SIGTERM, lambda *_: inbox.put(None))
    deadline = None
    desktop.emit({'window':expected, 'box':[x,y,w,h]})
    try:
        while True:
            try:
                cmd = inbox.get(timeout=.01 if deadline is None else max(0, min(.01, deadline-time.monotonic())))
            except queue.Empty:
                cmd = {}
            if cmd is None:
                return
            require(window(b) == expected, 'view_changed')
            require(b.cursor() == pointer, 'user_interrupted')
            now = time.monotonic()
            require(not deadline or now < deadline, 'live_timeout')
            if not cmd:
                continue
            require(now-cmd['at'] <= init['watchdog'], 'live_timeout')
            keys = desktop.held_codes(b, cmd['keys'])
            buttons = cmd['buttons']
            tap = cmd['click']
            require(len(set(buttons)) == len(buttons) and all(k in ('left','middle','right') for k in buttons)
                    and (tap is None or tap in ('left','middle','right') and tap not in buttons), 'invalid_button')
            if cmd['point'] is not None:
                dx, dy = cmd['point']
                require(type(dx) is int and type(dy) is int and 0 <= dx < w and 0 <= dy < h, 'out_of_bounds')
                b.move(x+dx, y+dy)
                b.sync()
                pointer = b.cursor()
                require(pointer == (x+dx, y+dy), 'user_interrupted')
            if buttons or tap:
                require(x <= pointer[0] < x+w and y <= pointer[1] < y+h, 'out_of_bounds')
            if tap:
                require(tap not in held.buttons, 'invalid_button')
                held.update(keys, buttons+[tap])
            held.update(keys, buttons)
            deadline = now + init['watchdog'] if keys or buttons else None
            desktop.emit({'ok':True})
    finally:
        held.release()


class LiveDesktop:
    """One local foreground window. Coordinates are relative to region in pixels."""

    def __init__(self, title, *, fps=60, region=None, watchdog_ms=350):
        require(title and 1 <= fps <= 120 and 50 <= watchdog_ms <= 2000, 'invalid_live_options')
        self._config = dict(title=title, region=region, watchdog=watchdog_ms/1000)
        self._period = 1/fps
        self._stop = threading.Event()
        self._cv = threading.Condition()
        self._latest = self._error = self._worker = self._producer = None
        self._seq = 0

    def _rpc(self, cmd):
        proc = self._worker
        try:
            proc.stdin.write(json.dumps(cmd).encode()+b'\n')
            proc.stdin.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass
        line = proc.stdout.readline()
        require(line, 'live_closed')
        data = json.loads(line)
        if data.get('error'):
            raise DesktopError(data['error'])
        return data

    def __enter__(self):
        require(self._worker is None and not self._stop.is_set(), 'live_closed')
        self._worker = subprocess.Popen([sys.executable,'-I','-B',os.path.abspath(__file__),'--input'],
                                        start_new_session=sys.platform != 'win32',
                                        stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                        creationflags=subprocess.CREATE_NO_WINDOW if sys.platform == 'win32' else 0)
        try:
            hello = self._rpc(self._config)
            self._window = (*hello['window'][:2], tuple(hello['window'][2]))
            self.box = tuple(hello['box'])
            self._producer = threading.Thread(target=self._stream, daemon=True)
            self._producer.start()
            return self
        except BaseException:
            self.close()
            raise

    def _stream(self):
        b = None
        try:
            b = backend()
            seq = 0
            while not self._stop.is_set() and self._worker.poll() is None:
                at = time.monotonic()
                require(window(b) == self._window, 'view_changed')
                image = pixels(b, self.box)
                captured = time.monotonic()
                require(window(b) == self._window, 'view_changed')
                seq += 1
                with self._cv:
                    self._latest = Frame(seq, at, image, captured)
                    self._cv.notify_all()
                # XGetImage can block the entire display server for several
                # refreshes. On overrun leave time for the policy and XTest
                # instead of immediately queuing another blocking read.
                self._stop.wait(max(min(.006, self._period/2), at+self._period-time.monotonic()))
            with self._cv:
                self._cv.notify_all()
        except Exception as error:
            with self._cv:
                self._error = error
                self._cv.notify_all()
        finally:
            if b and b.name == 'x11':
                b.x.XCloseDisplay(b.d)

    def frame(self, timeout=2):
        """Wait for a newer frame, skipping any superseded frames."""
        with self._cv:
            require(self._worker is not None, 'live_closed')
            ready = self._cv.wait_for(lambda: self._stop.is_set() or self._error or self._worker.poll() is not None or
                                      self._latest and self._latest.seq > self._seq, timeout)
            require(ready, 'capture_timeout')
            if self._error:
                raise self._error
            require(not self._stop.is_set(), 'live_closed')
            if self._worker.poll() is not None:
                self._rpc({})
            self._seq = self._latest.seq
            return self._latest

    def wait_change(self, before, region=None, *, timeout=2):
        """Wait for different RGB pixels after an action, not just an input ACK."""
        from PIL import ImageChops
        w, h = before.image.size
        box = (0, 0, w, h)
        if region is not None:
            x, y, width, height = region
            require(0 <= x < x+width <= w and 0 <= y < y+height <= h, 'out_of_bounds')
            box = (x, y, x+width, y+height)
        start = time.monotonic()
        reference = before.image.crop(box)
        while True:
            remaining = start+timeout-time.monotonic()
            require(remaining > 0, 'capture_timeout')
            f = self.frame(remaining)
            if f.at >= start and ImageChops.difference(reference, f.image.crop(box)).getbbox():
                return f

    def act(self, *, keys=(), buttons=(), point=None, click=None, frame=None):
        """Send full desired state. Omitted keys/buttons are released."""
        require(self._worker and not self._stop.is_set(), 'live_closed')
        if self._error:
            raise self._error
        if isinstance(keys, str):
            keys = keys.split('+') if keys else ()
        if isinstance(buttons, str):
            buttons = [buttons]
        self._rpc(dict(keys=list(keys), buttons=list(buttons), point=point, click=click,
                       at=frame.at if frame else time.monotonic()))

    def close(self):
        if self._stop.is_set():
            return
        self._stop.set()
        with self._cv:
            self._cv.notify_all()
        if self._worker:
            try:
                self._worker.stdin.close()
            except (BrokenPipeError, ConnectionResetError):
                pass
            self._worker.wait(timeout=2)
            self._worker.stdout.close()
        if self._producer:
            self._producer.join(timeout=2)

    def __exit__(self, *_):
        self.close()


if __name__ == '__main__' and sys.argv[1:] == ['--input']:
    try:
        _input_worker()
    except DesktopError as exc:
        desktop.emit({'error':str(exc)})
