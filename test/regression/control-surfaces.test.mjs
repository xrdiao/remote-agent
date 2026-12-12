import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { runInNewContext } from 'node:vm';

const source = name => readFileSync(new URL('../../app/' + name, import.meta.url), 'utf8');

function fixture() {
  const frames = [], mutations = [], observers = [];
  const styled = () => ({
    props: new Map(), attrs: new Set(),
    style: { setProperty(name, value) { this.owner.props.set(name, value); } },
    toggleAttribute(name, enabled) {
      if (enabled) this.attrs.add(name);
      else this.attrs.delete(name);
    },
  });
  const node = () => {
    const element = styled();
    element.style.owner = element;
    return element;
  };
  const button = (x, width, selected = false) => ({
    offsetLeft: x, offsetTop: 4, offsetWidth: width, offsetHeight: 36, selected,
    matches(selector) { return selector === 'button' || this.selected; },
  });
  const group = (...children) => Object.assign(node(), { children, closest: () => null });
  const footer = { offsetHeight: 61 }, list = node(), groups = [];
  const dock = { offsetHeight: 57, parentElement: node() };
  runInNewContext(source('js/control-surfaces.js'), {
    document: {
      querySelectorAll: selector => selector.startsWith('header,') ? [{}] : groups,
      querySelector: () => footer,
      getElementById: id => id === 'ovTabs' ? dock : list,
    },
    requestAnimationFrame(fn) { return frames.push(fn); },
    ResizeObserver: class {
      constructor(fn) { this.fn = fn; this.elements = new Set(); observers.push(this); }
      observe(element) { this.elements.add(element); }
      unobserve(element) { this.elements.delete(element); }
    },
    MutationObserver: class {
      constructor(fn) { mutations.push(fn); }
      observe() {}
    },
  });
  return { groups, group, button, list, dock, observers, change: (...types) => mutations[0](types.map(type => ({ type, target: { closest: () => true } }))),
    paint: () => { assert.equal(frames.length, 1); frames.shift()(); } };
}

test('one segment thumb follows the native selection and live button geometry', () => {
  const f = fixture();
  const left = f.button(4, 48, true), right = f.button(55, 78);
  const first = f.group(left, right);
  f.groups.push(first);
  f.paint();
  assert(first.attrs.has('data-segment-ready'));
  assert.equal(f.dock.parentElement.props.get('--ov-tab-height'), '57px');
  f.dock.offsetHeight = 67;
  assert.equal(first.props.get('--segment-x'), '4px');
  left.selected = false;
  right.selected = true;
  f.change('attributes', 'attributes');
  f.paint();
  assert.equal(first.props.get('--segment-x'), '55px');
  assert.equal(f.dock.parentElement.props.get('--ov-tab-height'), '67px');
  assert.equal(first.props.get('--segment-width'), '78px');
  right.offsetWidth = 91;
  f.observers[0].fn();
  f.paint();
  assert.equal(first.props.get('--segment-width'), '91px');
  const replacement = f.group(f.button(5, 110, true));
  f.groups.splice(0, 1, replacement);
  f.change('childList');
  f.paint();
  assert(!f.observers[0].elements.has(first));
  assert(!f.observers[0].elements.has(right));
  assert.equal(replacement.props.get('--segment-width'), '110px');
  replacement.children[0].offsetWidth = 0;
  f.observers[0].fn();
  f.paint();
  assert(!replacement.attrs.has('data-segment-ready'));

  const overview = f.group();
  const filter = f.group(f.button(2, 65, true));
  filter.closest = selector => selector === '#ovFilters' ? overview : null;
  const drawer = { dataset: { kind: 'agents' } };
  const drawerGroup = (...children) => Object.assign(f.group(...children), {
    closest: selector => selector === '#sheet.open' ? drawer : null,
    getAttribute: () => 'Sessions',
  });
  const original = drawerGroup(f.button(3, 48, true));
  f.groups.splice(0, 1, filter, original);
  f.change('childList');
  f.paint();
  assert.equal(overview.props.get('--segment-width'), '65px');
  assert(!filter.attrs.has('data-segment-ready'));
  const rerendered = drawerGroup(f.button(55, 78, true));
  f.groups.splice(1, 1, rerendered);
  f.change('childList');
  f.paint();
  assert.equal(rerendered.props.get('--segment-from-x'), '3px');
  assert.equal(rerendered.props.get('--segment-x'), '55px');
});

test('composer overlap tracks the rendered footer and the styles provide reduced effects', () => {
  const f = fixture();
  f.observers[1].fn([{ borderBoxSize: [{ blockSize: 134 }] }]);
  assert.equal(f.list.props.get('--composer-overlap'), '134px');
  f.observers[1].fn([{ borderBoxSize: [{ blockSize: 48 }] }]);
  assert.equal(f.list.props.get('--composer-overlap'), '48px');
  f.observers[1].fn([{}]);
  assert.equal(f.list.props.get('--composer-overlap'), '61px');
  assert.match(source('glass-composer.css'), /padding-bottom: calc\(20px \+ var\(--composer-overlap/);
  assert.match(source('glass-controls.css'), /prefers-reduced-motion: reduce[^}]+--segment-transition: none/);
  assert.match(source('glass-tokens.css'), /--glass-effect: none;[\s\S]+prefers-reduced-transparency: reduce/);
});

test('the shared control assets use the installed app shell version and are served by the relay', async () => {
  const { serveApp } = await import('../../server/http/static.mjs');
  const version = source('js/core.js').match(/const APP_VERSION = 'v(\d+)'/)[1];
  const html = source('index.html'), shell = source('sw.js');
  // driver-appearance.css is served dynamically by the daemon.
  const styles = Array.from(html.matchAll(/href="(css\/[^"?]+\.css)\?/g), match => match[1])
    .filter(asset => asset !== 'css/driver-appearance.css');
  assert(styles.includes('css/liquid.css') && styles.includes('css/fusion-session.css'));
  for (const asset of [...styles, 'glass-tokens.css', 'glass-fields.css', 'glass-controls.css', 'glass-composer.css', 'js/control-surfaces.js', 'vendor/liquid-glass-engine.mjs']) {
    const ref = asset + '?v=' + version;
    assert(html.includes('"' + ref + '"'), ref);
    assert(shell.includes("'" + ref + "'"), ref);
    const chunks = [];
    const response = new Writable({ write(chunk, _encoding, done) { chunks.push(chunk); done(); } });
    response.writeHead = (status, headers) => {
      assert.equal(status, 200);
      assert.match(headers['content-type'], asset.endsWith('.css') ? /text\/css/ : /text\/javascript/);
    };
    assert(serveApp(response, asset), ref);
    await finished(response);
    assert.equal(Buffer.concat(chunks).toString('utf8'), source(asset));
  }
});

test('optical enhancement preserves CSS fallback, local assets and a single WebGL context', async () => {
  const engine = source('vendor/liquid-glass-engine.mjs');
  const controller = source('js/control-surfaces.js');
  assert.match(engine, /MIT License/);
  assert.match(engine, /bd3f6213581817b8f376e4183882c1b5e5683b1c/);
  assert.equal([...engine.matchAll(/getContext\(['"]webgl2['"]/g)].length, 1);
  assert.match(controller, /CAP = 6, SAMPLE_MS = 180/);
  assert.match(controller, /motion\.matches && !transparency\.matches/);
  assert.match(controller, /if \(!engine\) \{ failOpen\(\); return; \}/);
  assert.match(controller, /drawn\(\) \{[\s\S]*?r\.sampled[\s\S]*?setAttribute\('data-glass-ready'/);
  assert.match(controller, /lost:failOpen/);
  assert.match(source('glass-controls.css'), /pointer-events: none !important/);
  assert.match(source('css/overview.css'), /\.ov-card-actions \{[^}]*gap: 8px/);
  const api = await import('../../app/vendor/liquid-glass-engine.mjs');
  assert.equal(api.getGlassEngine(), null); // no browser/WebGL in offline Node
  const spring = { x: 0, v: 0 };
  for (let frame = 0; frame < 300; frame++) api.stepSpring(spring, 100, api.SPRINGS.slide, 1 / 60);
  assert.deepEqual(spring, { x: 100, v: 0 });
});


test('disposable UI preferences recover from invalid JSON and mismatched types without writing storage', () => {
  const values = new Map([['bad','{broken'], ['null','null'], ['arr','[]'], ['obj','{"x":1}'], ['bool','false']]);
  const read = runInNewContext(source('js/ui-helpers.js') + '\nreadUiPreference', { store: { get: key => values.get(key), set() { throw Error('must not rewrite storage'); } } });
  for (const key of ['bad','null','arr','bool','missing']) assert.equal(JSON.stringify(read(key)), '{}');
  assert.equal(JSON.stringify(read('obj')), '{"x":1}');
  assert.equal(JSON.stringify(read('obj',[])), '[]');
  assert.equal(values.get('bad'), '{broken');
});
