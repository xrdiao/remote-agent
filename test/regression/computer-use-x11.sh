#!/usr/bin/env bash
# Optional real input test. Always allocate a private display and HOME.
set -euo pipefail
cd "$(dirname "$0")/../.."
umask 077
root=$(mktemp -d /tmp/.test-rd-desktop-XXXXXXXX)
trap 'rm -rf -- "$root"' EXIT
export HOME=$root USERPROFILE=$root RA_MCP_TEST_ROOT=$root XDG_SESSION_TYPE=x11
export XDG_DATA_HOME=$root/data XDG_CACHE_HOME=$root/cache XDG_CONFIG_HOME=$root/config
unset DISPLAY WAYLAND_DISPLAY XAUTHORITY RD_COMPUTER_PYTHON DBUS_SESSION_BUS_ADDRESS AT_SPI_BUS_ADDRESS
if [[ ${1:-} == --chrome || ${1:-} == --chrome-window ]]; then
  export RD_FORM_MODE=$1
  export GDK_BACKEND=x11 XDG_RUNTIME_DIR=$root GIO_USE_VFS=local
  unset NO_AT_BRIDGE
  xvfb-run -a -s '-screen 0 1600x1000x24 -nolisten tcp' dbus-run-session -- bash -ec '
    page="file://$PWD/test/regression/fixtures/computer-use-form.html"
    options=("--app=$page")
    if [[ $RD_FORM_MODE == --chrome-window ]];then options=(--force-device-scale-factor=1.5 "$page");fi
    /opt/google/chrome/chrome --user-data-dir="$HOME/chrome" --no-first-run --no-default-browser-check \
      --disable-sync --disable-extensions --disable-background-networking --password-store=basic \
      --force-renderer-accessibility --window-size=900,600 \
      "${options[@]}" >"$HOME/chrome.log" 2>&1 &
    pid=$!
    trap "kill $pid 2>/dev/null || true; wait $pid 2>/dev/null || true" EXIT
    timeout 10 xdotool search --sync --onlyvisible --name "^RD Form" windowraise windowfocus
    timeout 35 node test/regression/fixtures/computer-use-form.mjs
  '
  exit
fi
if [[ ${1:-} == --dialog || ${1:-} == --dialog-type || ${1:-} == --dialog-scale ]]; then
  export RD_DIALOG_MODE=$1
  # Xvfb has no WM. Replay the measured GNOME title bar and a mismatched
  # adjacent window independently of the real dialog submission below.
  /usr/bin/python3 -B - <<'PY'
from server.visual.computer import X11
class Client:
    def cardinals(self, handle, name, size):
        assert (handle, name, size) == (7, b'_NET_FRAME_EXTENTS', 4)
        return 0, 0, 37, 0
bounds = (863, 501, 194, 119)
frame = (863, 464, 194, 156)
assert X11.frame_transform(Client(), 7, bounds, frame) == (frame, 1)
assert X11.frame_transform(Client(), 7, bounds, (750, 464, 194, 156)) is None
PY
  # GTK gives X input focus to a 1×1 child under some window managers.
  export GDK_BACKEND=x11 XDG_RUNTIME_DIR=$root GIO_USE_VFS=local
  unset NO_AT_BRIDGE
  xvfb-run -a -s '-screen 0 1600x1000x24 -nolisten tcp' dbus-run-session -- bash -ec '
    if [[ $RD_DIALOG_MODE == --dialog-scale ]];then export GDK_SCALE=2; xdotool key Caps_Lock; fi
    zenity --entry --title="RD Entry" --text="Enter note" >"$HOME/receipt" &
    pid=$!
    trap "kill $pid 2>/dev/null || true" EXIT
    client=$(timeout 8 xdotool search --sync --onlyvisible --name "^RD Entry$" | head -1)
    child=$(xwininfo -tree -id "$client" | grep "1x1+-1+-1" | head -1 | grep -oE "0x[0-9a-f]+")
    test -n "$child"
    xdotool windowfocus --sync "$child"
    timeout 20 node test/regression/fixtures/computer-use-dialog.mjs
    wait "$pid"
    expected="RD 中文"
    if [[ $RD_DIALOG_MODE != --dialog ]];then expected="abc123中文";fi
    test "$(cat "$HOME/receipt")" = "$expected"
    echo "GTK 1x1 focus proxy, unnamed entry and confirmed submission passed"
  '
  exit
fi
if [[ ${1:-} == --calculator ]]; then
  export GDK_BACKEND=x11 XDG_RUNTIME_DIR=$root GIO_USE_VFS=local LC_ALL=C.UTF-8
  unset NO_AT_BRIDGE
  xvfb-run -a -s '-screen 0 1600x1000x24 -nolisten tcp' dbus-run-session -- bash -ec '
    zenity --entry --title="RD Journal" --text="Journal entry" >"$HOME/receipt" &
    other=$!
    timeout 8 xdotool search --sync --onlyvisible --name "^RD Journal$" windowmove 800 200
    gnome-calculator >"$HOME/calc.log" 2>&1 &
    pid=$!
    trap "kill $pid $other 2>/dev/null || true" EXIT
    w=$(timeout 9 xdotool search --sync --onlyvisible --name "Calculator"|head -1)
    test -n "$w" || { head -6 "$HOME/calc.log";exit 1; }
    xdotool windowraise "$w" windowfocus "$w"
    timeout 38 node test/regression/fixtures/computer-use-calculator.mjs
'
  exit
fi
if [[ ${1:-} == --windows ]]; then
  export GDK_BACKEND=x11 XDG_RUNTIME_DIR=$root GIO_USE_VFS=local
  unset NO_AT_BRIDGE
  xvfb-run -a -s '-screen 0 1600x1000x24 -nolisten tcp' dbus-run-session -- bash -ec '
    zenity --entry --title="RD Journal" --text="Journal entry" >"$HOME/receipt" &
    other=$!
    timeout 8 xdotool search --sync --onlyvisible --name "^RD Journal$" windowmove 800 200
    /usr/bin/python3 test/regression/fixtures/computer-use-windows.py &
    pid=$!
    trap "kill $pid $other 2>/dev/null || true" EXIT
    for i in {1..120}; do test -e "$HOME/ready" && break; sleep .03; done
    test -e "$HOME/ready"
    timeout 45 node test/regression/fixtures/computer-use-windows.mjs
  '
  exit
fi
if [[ ${1:-} == --gtk ]]; then
  export GDK_BACKEND=x11 XDG_RUNTIME_DIR=$root
  unset NO_AT_BRIDGE
  xvfb-run -a -s '-screen 0 1600x1000x24 -nolisten tcp' dbus-run-session -- bash -ec '
    /usr/bin/python3 test/regression/fixtures/computer-use-gtk.py &
    pid=$!
    trap "kill $pid 2>/dev/null || true" EXIT
    for i in {1..120}; do test -e "$HOME/ready" && break; sleep .03; done
    test -e "$HOME/ready"
    timeout 35 node test/regression/fixtures/computer-use-gtk.mjs
  '
  exit
fi
export AT_SPI_BUS_ADDRESS=unix:path=$root/no-bus
cat >"$root/app.py" <<'PY'
import json
import pathlib
import tkinter as tk

root = tk.Tk()
root.overrideredirect(True)
root.geometry('1200x800+0+0')
entry = tk.Entry(root, insertofftime=0)
entry.place(x=80, y=60, width=640, height=70)
entry.focus_force()
state = dict(clicks=0, scroll=0, drag=0)
path = pathlib.Path.home() / 'state.json'


def save():
    state['text'] = entry.get()
    temp = path.with_suffix('.tmp')
    temp.write_text(json.dumps(state))
    temp.replace(path)
    root.after(20, save)


def count(key):
    state[key] += 1
    button.configure(text=str(state['clicks']))


button = tk.Button(root, text='Click', command=lambda: count('clicks'))
button.place(x=80, y=180, width=200, height=80)
root.bind('<Button-5>', lambda event: count('scroll'))
root.bind('<B1-Motion>', lambda event: count('drag'))
root.after(100, save)
root.mainloop()
PY
xvfb-run -a -s '-screen 0 1200x800x24 -nolisten tcp' bash -ec '
  /usr/bin/python3 "$HOME/app.py" &
  pid=$!
  trap "kill $pid 2>/dev/null || true" EXIT
  for i in {1..100}; do test -s "$HOME/state.json" && break; sleep .03; done
  test -s "$HOME/state.json"
  timeout 30 node --input-type=module
' <<'JS'
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { addDevice } from './lib/auth.mjs';
import { toolPayload } from './lib/mcp-tool-result.mjs';
import { dispatchCompact } from './server/integrations/ra-mcp/compact.mjs';
import { computerUse } from './server/visual/computer.mjs';

const state = () => JSON.parse(readFileSync(process.env.HOME+'/state.json'));
import { fixtureEntryKey } from './test/regression/fixtures/hub-enrollment.mjs';

const publicKey = fixtureEntryKey().publicKey.export({type:'spki',format:'der'}).toString('base64url');
const {device} = addDevice('virtual display',{publicKey});
const access = {device,scope:'ra:read ra:control',client:'test-desktop'};
async function call(action,params,image = false) {
  const packet = await dispatchCompact(access,action === 'computer_act' ? 'ra_control' : 'ra_read',{action,params},{});
  assert.equal(packet.content[1]?.mimeType,image ? 'image/jpeg' : undefined,packet.content[0].text);
  return toolPayload(packet);
}
const status = await call('computer_observe',{view:'status'});
assert.equal(status.input,true);
const {screen} = await call('computer_observe',{max_edge:600},true);
assert.deepEqual([screen.width,screen.height],[600,400]);
const {view_id,frame_id:if_frame} = screen;
const tree = await call('computer_observe',{view:'active',max_edge:600,image:false,elements:true});
assert.equal(tree.screen.elements_status,'unavailable');
assert.equal(tree.next_call.arguments.action,'computer_observe');
const recovery=await call(tree.next_call.arguments.action,tree.next_call.arguments.params,true);
assert.equal(recovery.screen.view_id,tree.screen.view_id);
const fallback = await call('computer_observe',{max_edge:600,image:'auto'},true);
assert.ok(['none_observed','unavailable'].includes(fallback.screen.elements_status));
assert.equal((await call('computer_observe',{max_edge:600,if_frame})).unchanged,true);
const click = {action:'click',x:90,y:110};
const text = status.text === 'unicode' ? 'RD 中文测试' : 'RD Test 13!';
const steps = [{...click,x:70,y:50},{action:'type',text:'hello'},
  {action:'key',key:'shift+home'},{action:'type',text},click,
  {action:'scroll',direction:'down',ticks:2,x:420,y:250},{action:'move',x:350,y:270},
  {action:'drag',x:350,y:270,to_x:450,to_y:300,duration_ms:150},{action:'wait',ms:50}];
const batch = {client_request_id:randomUUID(),view_id,if_frame,steps};
const done = await call('computer_act',batch,true);
assert.equal(done.result.completed,steps.length);
assert.equal(state().text,text);
assert.equal(state().scroll,2);
assert.ok(state().drag > 0);
assert.equal((await call('computer_act',batch)).operation_id,done.operation_id);
const attempt = (steps,extra={}) => call('computer_act',{client_request_id:randomUUID(),view_id,steps,...extra});
assert.equal((await attempt([click],{if_frame})).error,'computer_frame_changed');
assert.equal((await attempt([click,{...click,x:600}])).error,'computer_out_of_bounds');
assert.equal((await attempt([click,{action:'key',key:'noSuchKey'}])).error,'computer_key_unavailable');
assert.equal(state().clicks,1);
const {screen:local} = await computerUse(device,{max_edge:600});
await assert.rejects(computerUse(device,{view_id:local.view_id,steps:[click]},{controllerClient:'other'}),/computer_view_changed/);
let checks = 0;
await assert.rejects(computerUse(device,{view_id:local.view_id,steps:[click,click]},
  {authorized:()=>++checks<=2}),e=>e.outcomeUnknown && e.computer.completed===1);
await delay(100);
assert.equal(state().clicks,2);
console.log('Desktop MCP passed',status,state());
JS
