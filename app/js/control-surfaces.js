(() => {
  const groups = '#ovTabs, #ovView, .ov-view-switch, .ov-filter-buttons, header .seg, .agentSessionFilter, .transferTabs';
  const selected = 'button:is(.on, [aria-pressed="true"], [aria-selected="true"], [aria-current="page"])';
  const observed = new Set();
  let frame = 0, previousDrawer, optics;

  function placeThumb(element, prefix, box) {
    for (const [index, name] of ['x', 'y', 'width', 'height'].entries()) {
      if (element.style.getPropertyValue?.(prefix + name) !== box[index] + 'px')
        element.style.setProperty(prefix + name, box[index] + 'px');
    }
  }

  function refresh() {
    frame = 0;
    const controls = document.querySelectorAll(groups), next = new Set();
    const geometry = Array.from(controls, group => {
      next.add(group);
      const buttons = [...group.children].filter(child => child.matches('button'));
      buttons.forEach(button => next.add(button));
      const active = buttons.find(button => button.matches(selected));
      if (!active || !active.offsetWidth || !active.offsetHeight) return [group, null];
      return [group, [active.offsetLeft, active.offsetTop, active.offsetWidth, active.offsetHeight]];
    });

    for (const element of observed) if (!next.has(element)) resize.unobserve(element);
    for (const element of next) if (!observed.has(element)) resize.observe(element);
    observed.clear();
    for (const element of next) observed.add(element);

    const dock = document.getElementById('ovTabs');
    const dockHeight = dock?.offsetHeight;
    if (dockHeight && dock.parentElement.style.getPropertyValue?.('--ov-tab-height') !== dockHeight + 'px')
      dock.parentElement.style.setProperty('--ov-tab-height', dockHeight + 'px');

    let drawer;
    for (const [group, box] of geometry) {
      // The overview patches the filter group in place, including its attributes.
      const host = group.closest('#ovFilters') || group;
      host.toggleAttribute('data-segment-ready', Boolean(box));
      if (!box) continue;
      const sheet = group.closest('#sheet.open');
      if (sheet) {
        const key = sheet.dataset.kind + ':' + group.getAttribute('aria-label');
        if (key === previousDrawer?.key && group !== previousDrawer.group)
          placeThumb(group, '--segment-from-', previousDrawer.box);
        drawer = { key, group, box };
      }
      placeThumb(host, '--segment-', box);
    }
    previousDrawer = drawer;
    optics?.refresh(geometry);
  }

  function schedule() {
    if (!frame) frame = requestAnimationFrame(refresh);
  }

  const resize = new ResizeObserver(schedule);
  const mutation = new MutationObserver(changes => {
    if (changes.some(change => change.type === 'childList' || change.target.id === 'sheet' || change.target.closest(groups))) schedule();
  });
  for (const root of document.querySelectorAll('header, .ov-top, #ovTabs, #ovFilters, #sheet, #transfer')) {
    mutation.observe(root, { childList: true, subtree: true, attributes: true,
      attributeFilter: ['aria-pressed', 'aria-selected', 'aria-current', 'class', 'hidden'] });
  }
  schedule();

  const footer = document.querySelector('body > footer');
  const list = document.getElementById('listWrap');
  new ResizeObserver(([entry]) => {
    const height = (entry.borderBoxSize?.[0]?.blockSize ?? footer.offsetHeight) + 'px';
    if (list.style.getPropertyValue?.('--composer-overlap') !== height) list.style.setProperty('--composer-overlap', height);
    if (optics) schedule();
  }).observe(footer, { box: 'border-box' });

  // CSS owns every control. Optics only enhances stable, high-value hosts.
  // Scrollable sheets, transient cards, and ordinary buttons never own a canvas.
  if (typeof window === 'undefined' || !window.matchMedia) return;
  const preload = document.querySelector('link[rel="modulepreload"][href*="liquid-glass-engine.mjs"]');
  if (!preload) return;
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const transparency = matchMedia('(prefers-reduced-transparency: reduce)');
  const opticalGroups = '#ovTabs, #ovView, .ov-view-switch, header .seg';
  const CAP = 6, SAMPLE_MS = 180;
  const overview = document.getElementById('overview');
  const board = overview.querySelector('.ov-main');
  const chat = document.getElementById('list');
  const composer = document.querySelector('.composerBox');
  const records = new Map();
  let engine, api, loading = false, failed = false;
  const enabled = () => !failed && !motion.matches && !transparency.matches && !document.hidden;
  const intersects = (a,b) => a && b && a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
  const rectKey = r => r ? [r.left,r.top,r.width,r.height].map(n=>Math.round(n*10)/10).join(':') : '';
  function remove(r) {
    clearTimeout(r.timer);
    engine?.remove(r.view);
    r.host.removeAttribute('data-glass-ready');
    r.host.removeAttribute('data-ra-glass-host');
    r.host.removeAttribute('data-ra-glass-position');
    r.canvas.remove();
    records.delete(r.host);
  }
  function suspend() { for (const r of [...records.values()]) remove(r); }
  function failOpen() {
    if (failed) return;
    failed = true;
    for (const r of records.values()) {
      r.host.removeAttribute('data-glass-ready');
      r.canvas.hidden = true;
    }
    Promise.resolve().then(suspend);
  }
  async function start() {
    if (!enabled() || loading) return;
    if (engine) { schedule(); return; }
    loading = true;
    try {
      api = await import(preload.href);
      if (!enabled()) return;
      engine = api.getGlassEngine();
      if (!engine) { failOpen(); return; }
      schedule();
    } catch { failOpen(); }
    finally { loading = false; }
  }
  function modeChanged() { if (!enabled()) suspend(); else start(); }
  for (const preference of [motion, transparency]) preference.addEventListener('change', modeChanged);
  document.addEventListener('visibilitychange', modeChanged);
  function measure(host, box) {
    if (!host.isConnected || host.closest('[hidden],[inert]') ||
        host.checkVisibility && !host.checkVisibility({checkOpacity:true,checkVisibilityCSS:true})) return null;
    const rect = host.getBoundingClientRect(), w = host.offsetWidth, h = host.offsetHeight;
    if (w < 2 || h < 2 || w*h > 650000 || rect.right <= 0 || rect.bottom <= 0 ||
        rect.left >= innerWidth || rect.top >= innerHeight) return null;
    const style = getComputedStyle(host);
    if (style.visibility !== 'visible' || Number(style.opacity) < .05) return null;
    const hit = document.elementFromPoint(Math.max(0,Math.min(innerWidth-1,rect.left+rect.width/2)),
      Math.max(0,Math.min(innerHeight-1,rect.top+rect.height/2)));
    if (hit && !host.contains(hit) && !hit.contains(host)) return null;
    const source = host.closest('#overview') ? board : chat;
    const bounds = source?.getBoundingClientRect();
    const backdrop = intersects(rect,bounds) ? source : null;
    // A landscape composer outside the scroll plane already has the correct CSS material.
    if (host === composer && !backdrop) return null;
    const radius = value => Math.min(w/2,h/2,value.endsWith('%') ? parseFloat(value)*Math.min(w,h)/100 : parseFloat(value)||0);
    const corners = [style.borderTopLeftRadius,style.borderTopRightRadius,style.borderBottomRightRadius,style.borderBottomLeftRadius].map(radius);
    const seg = box?.map((n,i)=>i===0?n+host.clientLeft:i===1?n+host.clientTop:n);
    const theme = document.documentElement.dataset.theme || 'dark';
    return {rect,w,h,seg,corners,theme,backdrop,bounds:backdrop?bounds:null,
      left:-host.clientLeft,top:-host.clientTop,positioned:style.position!=='static'};
  }
  const shapeKey = g => [g.w,g.h,g.left,g.top,...g.corners,...(g.seg||[]),g.theme].join('|');
  const sampleKey = g => [g.w,g.h,g.theme,rectKey(g.rect),rectKey(g.bounds)].join('|');
  function colors(g) {
    const style=getComputedStyle(document.documentElement);
    const rgb=key=>engine.resolveColor(style.getPropertyValue(key).trim()).slice(0,3);
    return {base:rgb('--ra-lens'),color:rgb(g.seg?'--ra-lens-selected':'--ra-lens-surface'),panel:rgb('--ra-lens-surface')};
  }
  function markBackground(r) {
    if (!r.g.backdrop || !enabled()) return;
    r.backgroundDirty = true;
    schedule();
  }
  function wakeSample(r) {
    if (!r.backgroundDirty) return;
    const delay = r.host === composer ? Math.max(0,SAMPLE_MS-(performance.now()-r.lastSample)) : 0;
    if (delay > 0 && r.sampled) {
      if (!r.timer) r.timer = setTimeout(()=>{
        r.timer=0;
        if (records.get(r.host)===r && enabled()) schedule();
      },Math.ceil(delay));
    } else {
      clearTimeout(r.timer); r.timer=0;
      r.view.repaint=true;
      engine.wake();
    }
  }
  function samePixels(a,b) {
    if (!a || a.length !== b.length) return false;
    for (let i=0;i<b.length;i++) if (a[i]!==b[i]) return false;
    return true;
  }
  function create(host,g) {
    const canvas=document.createElement('canvas');
    canvas.setAttribute('aria-hidden','true');
    canvas.setAttribute('data-ra-glass-canvas',g.seg?'segment':'surface');
    canvas.hidden=true;
    const ctx=canvas.getContext('2d');
    if (!ctx) return;
    const r={host,canvas,g,palette:colors(g),sampled:false,backgroundDirty:true,lastSample:-Infinity,timer:0,
      pixels:null,pixelSize:'',dims:g.seg?.map(x=>({x,v:0}))};
    host.setAttribute('data-ra-glass-host',g.seg?'segment':'surface');
    if (!g.positioned) host.setAttribute('data-ra-glass-position','');
    host.appendChild(canvas);
    const view={
      canvas,ctx,dirty:true,visible:true,choices:false,
      step(dt) {
        if (!r.dims) return false;
        let moving=false;
        r.dims.forEach((s,i)=>{ if(api.stepSpring(s,r.g.seg[i],api.SPRINGS.slide,dt)) moving=true; });
        return moving;
      },
      lens() {
        const {g,palette:p}=r, {w,h,rect}=g;
        const [x,y,sw,sh]=r.dims?r.dims.map(s=>s.x):[0,0,w,h];
        return {left:g.left,top:g.top,width:w,height:h,unit:Math.max(24,Math.min(sh,100))/api.DESIGN_HEIGHT,
          cx:x+sw/2,cy:y+sh/2,hx:Math.max(1,sw/2-.5),hy:Math.max(1,sh/2-.5),
          radius:g.seg?Math.min(sw,sh)/2:g.corners[0],corners:g.seg?undefined:g.corners,bodyX:0,bevel:40,band:15,
          shadow:0,shadowSoftness:1,shadowOffset:0,strength:.82,color:p.color,surface:p.base,edgeClear:.18,
          border:g.theme==='light'?[.4,.4,.43]:[1,1,1],borderAlpha:g.theme==='light'?.12:.17,borderWidth:.7,
          cursorLight:false,pointerLight:false,screenX:rect.left+x+sw/2,screenY:rect.top+y+sh/2,
          tune:{rim:.65,rimWidth:.85,fresnel:.55,reflection:.5,caustic:.25,mirror:0,saturation:1.05},
          refraction:{refract:13,magnify:.035,dispersion:.15,blurCenter:1.2,blurEdge:2,
            frost:g.seg?.76:.69,blur:g.seg?4:11,
            paint(back) {
              const size=[back.canvas.width,back.canvas.height,g.theme].join('|');
              if (r.sampled && r.pixelSize===size &&
                  (!r.backgroundDirty || host===composer && performance.now()-r.lastSample<SAMPLE_MS)) return false;
              try {
                back.fillStyle='rgb('+(g.backdrop?p.base:p.panel).map(v=>Math.round(v*255)).join(',')+')';
                back.fillRect(0,0,w,h);
                if (g.backdrop) {
                  const b=g.bounds;
                  back.save();
                  try {
                    back.beginPath();back.rect(b.left-rect.left,b.top-rect.top,b.width,b.height);back.clip();
                    api.drawDom(back,g.backdrop,{origin:rect,region:rect,cacheKey:g.theme,
                      skip:el=>el.hasAttribute('data-ra-glass-canvas') ||
                        el.matches('input,textarea,select,[contenteditable],iframe,video,#taskChip,#turnNav,#toBottom,.ov-graph-controls,.ov-toast'),
                      onStale:()=>{if(records.get(host)===r)markBackground(r);}});
                  } finally { back.restore(); }
                }
                // Actual sampled pixels, not a document-wide revision, determine uploads.
                // A conservative dirty signal may request a sample without changing the texture.
                const image=back.getImageData(0,0,back.canvas.width,back.canvas.height);
                const pixels=new Uint32Array(image.data.buffer,image.data.byteOffset,image.data.byteLength/4);
                const changed=r.pixelSize!==size||!samePixels(r.pixels,pixels);
                if (changed) r.pixels=pixels;
                r.pixelSize=size;r.sampled=true;r.backgroundDirty=false;r.lastSample=performance.now();
                return changed;
              } catch { failOpen(); return false; }
            }},
        };
      },
      drawn() {
        if (!enabled() || !r.sampled || canvas.parentElement!==host) return;
        canvas.hidden=false;
        host.setAttribute('data-glass-ready',g.seg?'segment':'surface');
      },
      lost:failOpen,
    };
    r.view=view;records.set(host,r);engine.add(view);
  }
  optics={refresh(geometry) {
    if (!enabled() || !engine) return;
    try {
      const covered=document.querySelector('#gate.open,#sheet.open,#viewer.open,#transfer:not([hidden]),#scanner:not([hidden])');
      const choices=covered?[]:geometry.filter(([host,box])=>box&&host.matches(opticalGroups)&&!host.closest('#sheet'));
      if (!covered && composer) choices.push([composer,null]);
      const candidates=choices.flatMap(([host,box])=>{const g=measure(host,box);return g?[[host,g]]:[];}).slice(0,CAP);
      const chosen=new Set(candidates.map(([host])=>host));
      for(const r of [...records.values()])if(!chosen.has(r.host)||r.canvas.parentElement!==r.host)remove(r);
      for(const [host,g] of candidates){
        const r=records.get(host);
        if(!r){create(host,g);continue;}
        const shapeChanged=shapeKey(g)!==shapeKey(r.g);
        if(sampleKey(g)!==sampleKey(r.g)||g.backdrop!==r.g.backdrop)r.backgroundDirty=true;
        if(g.theme!==r.g.theme)r.palette=colors(g);
        r.g=g;
        if(shapeChanged){r.view.dirty=true;engine.wake();}
        wakeSample(r);
      }
    } catch { failOpen(); }
  }};
  // Only the two real background planes can dirty a texture. Ignore invisible
  // mutations, unchanged values and our own paint nodes. CSS layout stays immediate.
  const contentObserver=new MutationObserver(changes=>{
    const candidates=changes.flatMap(c=>{
      const target=c.target.nodeType===1?c.target:c.target.parentElement;
      if(!target||target.closest('[inert],[data-ra-glass-canvas]'))return [];
      if(c.type==='attributes'&&target.getAttribute(c.attributeName)===c.oldValue)return [];
      // A visibility/layout change can remove pixels from the previously visible
      // element; use its containing box when it no longer has a rectangle.
      if(target.closest('[hidden]')){
        if(c.type==='attributes'&&c.attributeName==='hidden'&&!target.parentElement?.closest('[hidden]'))
          return target.parentElement?[target.parentElement]:[];
        return [];
      }
      if(c.type==='characterData'&&c.target.data===c.oldValue)return [];
      if(c.type==='childList'){
        const added=[...c.addedNodes].filter(n=>n.nodeType!==1||!n.hasAttribute('data-ra-glass-canvas'));
        const removed=[...c.removedNodes].filter(n=>n.nodeType!==1||!n.hasAttribute('data-ra-glass-canvas'));
        if(added.length===removed.length&&added.every((n,i)=>n.isEqualNode(removed[i])))return [];
      }
      return [target.getClientRects().length?target:target.parentElement].filter(Boolean);
    });
    for(const r of records.values()) {
      const source=r.g.backdrop;
      if(source&&candidates.some(el=>source.contains(el)&&intersects(el.getBoundingClientRect(),r.g.rect)))markBackground(r);
    }
  });
  for(const plane of [board,chat])if(plane)contentObserver.observe(plane,{subtree:true,childList:true,characterData:true,characterDataOldValue:true,attributes:true,attributeOldValue:true,attributeFilter:['class','style','hidden','src']});
  const layoutObserver=new MutationObserver(changes=>{
    if(changes.some(c=>c.target.getAttribute(c.attributeName)!==c.oldValue))schedule();
  });
  for(const el of [document.body,document.documentElement,...document.querySelectorAll('#gate,#sheet,#viewer,#transfer,#scanner')])
    layoutObserver.observe(el,{attributes:true,attributeOldValue:true,attributeFilter:['class','hidden','inert','data-theme']});
  const layoutSize=new ResizeObserver(schedule);
  for(const el of [composer,board,chat])if(el)layoutSize.observe(el);
  window.addEventListener('resize',schedule,{passive:true});
  window.visualViewport?.addEventListener('resize',schedule,{passive:true});
  // Closing a modal may leave its fading shade over a host until the transition ends.
  for (const event of ['transitionend','transitioncancel']) document.addEventListener(event,e=>{
    if(e.target.matches('#shade,#sheet,#viewer,#gate,#transfer,#scanner'))schedule();
  });
  document.addEventListener('scroll',event=>{
    for(const r of records.values())if(r.g.backdrop?.contains(event.target))markBackground(r);
    schedule();
  },{passive:true,capture:true});
  start();
})();
