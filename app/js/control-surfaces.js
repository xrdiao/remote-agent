(() => {
  const groups = '#ovTabs, #ovView, .ov-view-switch, .ov-filter-buttons, header .seg, .agentSessionFilter, .transferTabs';
  const selected = 'button:is(.on, [aria-pressed="true"], [aria-selected="true"], [aria-current="page"])';
  const observed = new Set();
  let frame = 0, previousDrawer;

  function placeThumb(element, prefix, box) {
    for (const [index, name] of ['x', 'y', 'width', 'height'].entries())
      element.style.setProperty(prefix + name, box[index] + 'px');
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
    if (dockHeight) dock.parentElement.style.setProperty('--ov-tab-height', dockHeight + 'px');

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
    list.style.setProperty('--composer-overlap', (entry.borderBoxSize?.[0]?.blockSize ?? footer.offsetHeight) + 'px');
  }).observe(footer, { box: 'border-box' });
})();
