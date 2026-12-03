  const devinScroller = () => {
    const log = devinLog();
    if (!log) return null;
    let p = log;
    while (p && p !== document.body) {
      const st = getComputedStyle(p);
      if ((st.overflowY === 'auto' || st.overflowY === 'scroll') && p.scrollHeight > p.clientHeight) return p;
      p = p.parentElement;
    }
    return log;
  };

  const devinLoadEarlier = async (timeout = 2500) => {
    const sc = devinScroller();
    if (!sc) return { moved: false };
    const top = sc.scrollTop;
    const mountedMin = () => devinLog()?.matches('[data-chat-history-variant]')
      ? Math.min(...devinTranscriptRows(devinLog()).map(devinTranscriptIndex).filter(n => Number.isFinite(n)))
      : Math.min(...[...doc.querySelectorAll('[data-acp-msg-index]')].map(e => Number(e.getAttribute('data-acp-msg-index'))).filter(n => Number.isFinite(n)));
    const rowsBefore = historyRows();
    const deadline = performance.now() + timeout;
    const initialMin = mountedMin();
    let min = initialMin;
    while (performance.now() < deadline && sc.scrollTop > 1) {
      sc.scrollTop = Math.max(0, sc.scrollTop - sc.clientHeight * 3);
      const until = performance.now() + 250;
      while (performance.now() < until) {
        await new Promise(resolve => setTimeout(resolve, 30));
        const m = mountedMin();
        if (m < min) { min = m; break; }
      }
      if (min < initialMin) break;
    }
    await waitHistoryRows(rowsBefore, 200);
    return { moved: min < initialMin || sc.scrollTop <= 1, atStart: sc.scrollTop <= 1, min, top };
  };
  // While the scroller is up, Devin's virtualization never mounts streamed tail rows, so the phone
  // would miss new messages until re-attach. Restore the pre-jump position after the merge read.

  const devinScrollTop = top => { const sc = devinScroller(); if (sc && Number.isFinite(top)) sc.scrollTop = top; };

  // Cheap per-window check for notifications: is the Agent running, and is it waiting on a button?
  // "Run in background" shows up on any command running longer than ~5 s; it is not a request for approval.
