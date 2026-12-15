"""Play RD Pulse from visible RGB pixels only. Read the score after the round."""
import statistics
import sys
import time
from PIL import ImageChops
from rd_live import LiveDesktop, desktop


def center(box):
    return (box[0]+box[2])//2, (box[1]+box[3])//2


def play(mode):
    b = desktop.X11()
    assert b.title() == 'RD Pulse 630', 'unexpected foreground'
    window = b.active_id()
    points, delays, samples = [], [], []
    speeds = []
    misses = 0
    moving_until = settle = sent = 0
    period = 1/60
    direction = None
    with LiveDesktop('RD Pulse 630', fps=75) as d:
        first = d.frame()
        start = time.monotonic()
        d.act(keys='space', frame=first)
        time.sleep(.04)
        d.act()
        previous = d.wait_change(first, timeout=1).captured
        while time.monotonic()-start < 8.1:
            f = d.frame()
            red, green, _ = f.image.split()
            target = ImageChops.subtract(red, green).point(lambda v:255 if v>145 else 0).getbbox()
            paddle = ImageChops.subtract(green, red).point(lambda v:255 if v>140 else 0).getbbox()
            if not target or not paddle:
                continue
            x, y = center(target)
            now = time.monotonic()
            if mode == 'keys':
                dx = x-center(paddle)[0]
                period = .7*period + .3*(f.captured-previous)
                previous = f.captured
                # Let the previous motion become visible before correcting the aim.
                if now >= settle and abs(dx)>min(39,max(24,period*465)):
                    direction = 'right' if dx>0 else 'left'
                    # Round to the closest input interval even when GPU load
                    # has reduced observation to a fraction of the display rate.
                    moving_until = now+max(.001,abs(dx)/930-period/2)
                    settle = moving_until+.135
                d.act(keys=['up',direction] if now<moving_until else ['up'], frame=f)
            else:
                # Calibrate on visible responses to Start and successful clicks.
                t = (f.at+f.captured)/2
                if not points and abs(x-f.image.width//2)<2:
                    continue
                if not points or abs(y-points[-1][2])>2 or abs(x-points[-1][1])>100:
                    delay = t-(sent or start)
                    if sent and .015 < delay < .155:
                        delays.append(delay)
                    misses = 0
                    points.clear()
                if not points or (x,y)!=points[-1][1:]:
                    points.append((t,x,y))
                    points = points[-6:]
                if now-sent>.155 and len(points)>=4:
                    # Fit horizontal speed, ignoring repeated frames. Wait at edges.
                    mt = statistics.mean(v[0] for v in points)
                    vx = sum((a-mt)*(u-x) for a,u,_ in points)/sum((a-mt)**2 for a,_,_ in points)
                    if abs(vx)<450 or (x-points[-2][1])*vx<=0:
                        continue
                    speeds.append(abs(vx))
                    velocity = statistics.median(speeds[-12:]) * (1 if vx>0 else -1)
                    # Startup lag is often much higher than subsequent input lag.
                    # After misses try shorter and longer leads until a hit is observed.
                    lag = statistics.median(delays[-5:])-.010 if delays else .062
                    if misses >= 2:
                        lag = (.045,.085,.115,.065)[(misses-2)%4]
                    aim = round(x+velocity*(lag+now-points[-1][0]))
                    if 35<aim<f.image.width-35:
                        d.act(point=(aim,y), click='left', frame=f)
                        sent = now
                        misses += 1
            samples.append(f.seq)
        d.act()
    for _ in range(40):
        if b.active_id() == window and b.title().startswith('RESULT '+mode+'/'):
            break
        time.sleep(.025)
    else:
        raise AssertionError('missing score')
    _, score, attempts, multi, longest, frames, turns = b.title().split('/')
    print(mode, score+'/'+attempts, 'combined ms',multi,'longest ms',longest,
          'direction changes',turns,'game frames',frames,'samples',len(samples))
    assert int(frames)>0 and int(attempts)>0 and int(score)*2>=int(attempts), 'missed most targets'
    if mode == 'keys':
        assert int(multi)>0


play(sys.argv[1])
