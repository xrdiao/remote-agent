import { attr, by } from './context.mjs';

export function makeOverviewObserver(c, target, card = by('data-ov-session', target.key)) {
  const { b } = c, snapshots = [];
  const query = `(() => {
    const directory=ovSt.get(${attr(target.comp)})?.data, key=${attr(target.key)};
    const native=directory?.sessions.find(row=>ovNativeKey(${attr(target.comp)},row)===key && row.app===${attr(target.app)}
      && row.threadId===${attr(target.thread)} && (row.host||'')===${attr(target.host || '')});
    const row=ovRecs().find(r=>r.key===key && r.app===${attr(target.app)});
    const tile=document.querySelector(${attr(card)}), style=tile&&getComputedStyle(tile), badge=tile?.querySelector('.ov-badge');
    const count=name=>Number(document.querySelector('#ovSummary [data-ov=status][data-v="'+name+'"] b')?.textContent ?? -1);
    const fold=tile?.closest('section.ov-inactive')?.querySelector('[data-ov=group]');
    let divider=null; for(let el=tile?.previousElementSibling;el&&!divider;el=el.previousElementSibling)
      if(el.classList.contains('ov-div')) divider=el.textContent;
    const token={run:'--accent',wait:'--ov-amber',done:'--ok',err:'--err',idle:'--ov-idle'};
    const state=tile&&[...tile.classList].find(name=>name.startsWith('ov-st-'))?.slice(6), accent=token[state]||'--fg-4';
    return {scope:ovS.proj, level:ovS.level,filter:ovS.status,conversation:document.body.classList.contains('conv'),
      visibility:document.visibilityState,directoryAt:directory?.now,opened:ovS.open===key,
      native:native&&{known:native.statusKnown,run:native.run,busy:native.busy,waiting:native.waiting, favorite:native.favorite,
        lastActivityAt:native.lastActivityAt,lastMessageAt:native.lastMessageAt,lastUsed:native.lastUsed,observedAt:native.observedAt},
      card:tile&&{state,badge:badge?.textContent,visible:tile.getClientRects().length>0,group:fold?.dataset.id?.split('|').at(-1),
        divider,background:style.backgroundColor,border:style.borderTopColor,borderWidth:style.borderTopWidth,
        pulse:style.animationName,accent:style.getPropertyValue('--sc').trim(),contractAccent:style.getPropertyValue(accent).trim(),
        chromeSurface:tile.querySelector('.ov-card-surface')?.getClientRects().length>0,
        badgeColor:badge&&getComputedStyle(badge).color,unknownStyle:state==='unknown'&&style.getPropertyValue('--sc').trim()},
      common:row?.common,bucket:row&&ovBucket(row),unread:ovDone[key]||null,
      runningCount:count('run'),waitingCount:count('wait'),totalCount:count('total')};
  })()`;
  const read = () => b.read(query);
  const observe = (stage, nativeMatches, cardMatches, timeout = b.timeout) => b.wait(async () => {
    const state = await read();
    if (!nativeMatches(state.native, state) || !cardMatches(state)) return null;
    snapshots.push({ stage, at: Date.now(), ...state });
    b.steps.push({ action: 'overview-native-and-rendered', ...snapshots.at(-1) });
    return state;
  }, `原生状态及实际总览 ${stage}`, timeout);
  return { read, observe, snapshots };
}

export function assertOverviewPaint(c, snapshot, state = snapshot.card?.state) {
  const card = snapshot.card;
  c.check(card?.visible && card.chromeSurface && card.state === state && !!card.badge,
    `状态 ${state} 在实际卡片上渲染且有徽标`);
  c.check(card.background && card.border && card.badgeColor && parseFloat(card.borderWidth) > 0,
    `状态 ${state} 有实际样式计算结果和边框`);
  if (['run', 'wait', 'done', 'err', 'idle'].includes(state))
    c.equal(card.accent, card.contractAccent, `状态 ${state} 使用真实颜色变量`);
}
