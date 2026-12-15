"""Opt-in real display input and interruption checks for RD Pulse."""
import ctypes as c
import os
import subprocess
import sys
import tempfile
import time
from rd_live import LiveDesktop, desktop, DesktopError

b = desktop.X11()
original = b.active_id()
assert b.title() == 'RD Pulse 630'
right = b.code('Right')
up = b.code('Up')


def down(key):
    keys = (c.c_ubyte*32)()
    b.x.XQueryKeymap(b.d, keys)
    return bool(keys[key//8] & (1 << (key % 8)))


def released():
    return not down(right) and not down(up) and not (b.pointer()[-1].value & 256)


def until(predicate, timeout=2):
    start = time.monotonic()
    while not predicate():
        assert time.monotonic()-start < timeout, 'condition timed out'
        time.sleep(.005)
    return round((time.monotonic()-start)*1000)


def target():
    assert original == b.active_id() and b.title().startswith('RESULT hold/')
    assert released()
    return b.title()


def stopped(d, code):
    try:
        d.act()
    except DesktopError as error:
        assert str(error) == 'computer_'+code, error
    else:
        raise AssertionError('input still running')


assert released()
with tempfile.TemporaryDirectory(prefix='.test-rd-desktop-',dir='/tmp') as home:
    env = dict(os.environ, XAUTHORITY=os.environ.get('XAUTHORITY',os.path.expanduser('~/.Xauthority')))
    for key in ('HOME','USERPROFILE','XDG_RUNTIME_DIR','RA_MCP_TEST_ROOT','XDG_DATA_HOME','XDG_CACHE_HOME','XDG_CONFIG_HOME'):
        env[key] = home
    subprocess.run(['node','--input-type=module','-e',"""
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ui } from './test/regression/fixtures/computer-use-client.mjs';
const read = await ui({view:'status'},false,false,'ra:read');
assert.equal(read.available,true);
assert.equal(read.local_live,undefined);
const status = await ui({view:'status'},false,false);
assert.equal(status.local_live?.module,'rd_live',JSON.stringify(status));
const {screen} = await ui({view:'active',image:false},false,false);
assert.equal(screen.window_title,'RD Pulse 630');
const p = {view_id:screen.view_id,steps:[{action:'hold',key:'up+right',duration_ms:350}],
           image:false,client_request_id:randomUUID()};
const r = await ui(p,true,false);
assert.equal(r.result?.completed,1,JSON.stringify(r));
assert.equal(r.result.keyboard,'sent_unverified');
assert.ok(r.operation_id);
assert.equal((await ui(p,true,false)).operation_id,r.operation_id);
console.log('MCP discovery, hold, replay',r.state);
"""],env=env,check=True)
until(lambda: original == b.active_id() and b.title().startswith('RESULT hold/'))
result = target().split('/')
print('actual game hold', result[3:5])
assert 200 < int(result[3]) < 530 and 220 < int(result[4]) < 510, result

with LiveDesktop(target(),region=(50,100,320,240),watchdog_ms=150) as d:
    f = d.frame()
    assert f.image.size == (320,240)
    d.act(keys='right',point=(160,120),buttons='left',frame=f)
    assert down(right) and b.pointer()[-1].value & 256
    elapsed = until(released)
    time.sleep(.12)
    stopped(d,'live_timeout')
    print('stall released button and key in',elapsed,'ms')
    assert 80 <= elapsed < 400

child = subprocess.Popen([sys.executable,'-B','-c',"""
import time,sys
from rd_live import LiveDesktop
with LiveDesktop(sys.argv[1]) as d:
    d.act(keys='up+right')
    print('pressed',flush=True)
    time.sleep(3)
""",target()],stdout=subprocess.PIPE)
try:
    assert child.stdout.readline() == b'pressed\n' and down(right) and down(up)
    child.kill()
    print('controller killed, released in',until(released),'ms')
finally:
    child.wait(timeout=5)
time.sleep(.15)

with LiveDesktop(target()) as d:
    d.act(keys='up',point=(180,200))
    assert down(up)
    b.move(d.box[0]+200,d.box[1]+220)
    b.sync()
    print('external pointer, released in',until(released),'ms')
    stopped(d,'user_interrupted')
time.sleep(.1)

with LiveDesktop(target(),watchdog_ms=1400) as d:
    d.act(keys='right')
    assert down(right)
    app = subprocess.Popen(['zenity','--info','--title=RD-FocusTest','--text=RD focus switch','--timeout=5'])
    try:
        until(lambda:b.title() == 'RD-FocusTest')
        print('focus switch, released in',until(released),'ms')
        stopped(d,'view_changed')
    finally:
        app.terminate()
        app.wait(timeout=5)
assert released()
