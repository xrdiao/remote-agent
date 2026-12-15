import { Component, h } from '../vendor/preact.mjs?v=630';
import htm from '../vendor/htm.mjs?v=630';
import { drag, forceCollide, forceSimulation, forceX, forceY, select, zoom, zoomIdentity } from '../vendor/d3-overview.mjs?v=630';

const html = htm.bind(h);
const bridge = globalThis.RaBridge;
const activeStates = new Set(['wait', 'run', 'done', 'recent', 'err']);
const radii = { entry: 20, hub: 23, computer: 27, agent: 21, session: 20 };
const maxCollisionRadius = 60;
const pinLimit = 500;
const graphId = (...parts) => JSON.stringify(parts);

function buildOverviewGraph(computers, sessions, scope = '', hub = null) {
  const nodes = [], links = [], entries = new Map(), hosts = new Map(), agents = new Map(), seen = new Set();
  const connect = (parent, node, attributes = {}) => {
    links.push({ id: graphId(parent.id, node.id), source: parent.id, target: node.id, state: node.state, ...attributes });
  };
  const getEntry = (key, title) => {
    let entry = entries.get(key);
    if (!entry) {
      entry = { id: key === 'pwa' ? graphId('entry') : graphId('entry', key),
        kind: 'entry', depth: 0, title, targets: [] };
      entries.set(key, entry);
    }
    return entry;
  };
  const hubComputers = hub?.computers || [];
  const hubIds = new Set(hubComputers.map(row => row.id));
  const mailboxes = hub?.mailbox?.agents || [];
  const mailboxHosts = new Set(mailboxes.map(agent => agent.computer_id));
  const mailboxNames = new Map(mailboxes.map(agent => [agent.agent_id, agent.name]));
  const hubNode = hub && { id: graphId('hub', hub.id), kind: 'hub', depth: 1, title: hub.name,
    url: hub.url, onlineCount: hubComputers.filter(row => row.online !== false).length, targets: [] };
  if (hubNode) {
    nodes.push(hubNode);
    connect(getEntry('pwa', 'PWA'), hubNode);
  }
  const listed = new Map(computers.map(computer => [computer.id, computer]));
  for (const row of hubComputers) {
    const direct = listed.get(row.id);
    listed.set(row.id, { ...row, ...direct, online: direct?.online || row.online !== false });
  }
  for (const computer of listed.values()) {
    if ((!computer.online && !mailboxHosts.has(computer.id)) || scope && computer.id !== scope) continue;
    const underHub = hubIds.has(computer.id);
    const host = { id: graphId('computer', computer.id), kind: 'computer', depth: hubNode ? 2 : 1,
      title: computer.name, comp: computer.id, online: computer.online, targets: [], peers: Array.isArray(computer.peers) ? computer.peers : [],
      latency: Number.isFinite(computer.latencyMs) && computer.latencyMs >= 0 ? Math.round(computer.latencyMs) : null };
    const roots = new Map(underHub && !computer.direct ? [] : [['pwa', 'PWA']]);
    for (const entry of Array.isArray(computer.entries) ? computer.entries : []) {
      if (typeof entry?.id !== 'string' || !entry.id.trim()) continue;
      const id = entry.id.trim().toLowerCase();
      roots.set(id, typeof entry.name === 'string' && entry.name.trim() || roots.get(id) || entry.id.trim());
    }
    host.roots = [...roots].map(([key, title]) => {
      const entry = getEntry(key, title);
      if (underHub && key === 'pwa' && !computer.direct) return entry;
      connect(entry, host);
      return entry;
    });
    if (underHub) { connect(hubNode, host); host.roots.push(hubNode, getEntry('pwa', 'PWA')); }
    hosts.set(computer.id, host);
    nodes.push(host);
  }
  for (const row of sessions) {
    const host = hosts.get(row.comp);
    const state = row.recentDone === true && (!row.state || row.state === 'idle') ? 'recent' : row.state;
    if (!host?.online || !row.key || seen.has(row.key) || row.fusion || row.off || row.dormant || row.cachedStatusAt
        || !activeStates.has(state)) continue;
    seen.add(row.key);
    const id = graphId('agent', row.comp, row.app);
    let agent = agents.get(id);
    if (!agent) {
      agent = { id, kind: 'agent', depth: host.depth + 1, title: row.agentName || row.app, comp: row.comp, targets: [] };
      agents.set(id, agent);
      nodes.push(agent);
      connect(host, agent);
    }
    const node = { id: graphId('session', row.key), kind: 'session', depth: agent.depth + 1, comp: row.comp,
      title: row.title, state, targets: [row] };
    nodes.push(node);
    connect(agent, node);
    for (const owner of new Set([...host.roots, host, agent])) owner.targets.push(row);
  }
  const inboxNodes = new Map(), nativeSessions = new Map();
  for (const row of sessions) {
    if (!row.threadId || row.off || row.fusion) continue;
    const key = graphId(row.comp, row.app, row.threadId);
    const rows = nativeSessions.get(key) || [];
    rows.push(row);
    nativeSessions.set(key, rows);
  }
  for (const agent of mailboxes) {
    const host = hosts.get(agent.computer_id);
    if (!host) continue;
    const candidates = nativeSessions.get(graphId(host.comp, agent.app, agent.native_thread_id)) || [];
    const matches = candidates.filter(row => (!agent.native_window_id || row.windowId === agent.native_window_id)
      && (!agent.native_workspace || row.workspace === agent.native_workspace));
    const targets = matches.length === 1 ? matches : [];
    const node = { id: graphId('mailbox', agent.agent_id), kind: 'agent', depth: host.depth + 1,
      title: agent.name, comp: host.comp, mailbox: agent, computerName: host.title, targets, messages: [] };
    nodes.push(node);
    inboxNodes.set(agent.agent_id, node);
    connect(host, node);
    if (targets.length && seen.has(targets[0].key)) {
      connect(node, { id: graphId('session', targets[0].key) });
    }
  }
  const directions = new Map();
  for (const message of hub?.mailbox?.messages || []) {
    const from = inboxNodes.get(message.from_agent_id), to = inboxNodes.get(message.to_agent_id);
    const detail = { ...message, from: mailboxNames.get(message.from_agent_id), to: mailboxNames.get(message.to_agent_id) };
    if (from) from.messages.push(detail);
    if (to && from !== to) to.messages.push(detail);
    if (!from || !to || from === to) continue;
    const id = graphId('message', from.id, to.id);
    if (!directions.has(id)) directions.set(id, { id, source: from.id, target: to.id, message: true });
  }
  links.push(...directions.values());
  for (const grant of hub?.peerGrants || []) {
    const source = hosts.get(grant.source), target = hosts.get(grant.target);
    if (!source?.online || !target?.online || !hubIds.has(grant.source) || !hubIds.has(grant.target)
        || !['ra:read', 'ra:read ra:control'].includes(grant.scope)) continue;
    links.push({ id: graphId('hub-grant', grant.source, grant.target), source: source.id, target: target.id,
      peer: true, grant: grant.scope });
  }
  for (const host of hosts.values()) for (const peer of new Set(host.peers)) {
    const other = hosts.get(peer);
    // An online browser binding alone does not establish mutual computer trust.
    if (host.online && other?.online && host.comp < peer && other.peers.includes(host.comp)) links.push({
      id: graphId('peer', host.comp, peer), source: host.id, target: other.id, peer: true,
    });
  }
  const byId = (a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  const active = seen.size;
  const graphNodes = active || hubNode ? [...entries.values(), ...nodes].sort((a, b) => a.depth - b.depth || byId(a, b)) : [];
  const graphLinks = graphNodes.length ? links.sort(byId) : [];
  const topology = JSON.stringify([graphNodes.map(n => n.id), graphLinks.map(link => link.id)]);
  const layout = JSON.stringify([topology, graphNodes.map(n => n.title)]);
  const fingerprint = JSON.stringify([layout, graphNodes.map(n => [n.state, n.latency, n.onlineCount, n.mailbox?.app, n.mailbox?.status, n.online]), graphLinks.map(link => [link.state, link.grant])]);
  return { nodes: graphNodes, links: graphLinks, active, layout, fingerprint, nextRelations: hub?.mailbox?.next_before_cursor };
}

function clippedGraphEdge(a, b, peer, scale = 1) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const startRadius = radii[a.kind] + 3 / scale, endRadius = radii[b.kind] + 3 / scale;
  const distance = Math.hypot(dx, dy), clearance = startRadius + endRadius;
  if (distance <= clearance) return null;
  // Rotate the attachment direction gradually from radial to vertical as the lower node moves down.
  const t = peer ? 0 : Math.max(0, Math.min(1, dy / clearance));
  const blend = t * t * (3 - 2 * t);
  const vx = (1 - blend) * dx / distance, vy = (1 - blend) * dy / distance + blend;
  const length = Math.hypot(vx, vy), ux = vx / length, uy = vy / length;
  const sx = a.x + ux * startRadius, sy = a.y + uy * startRadius;
  const ex = b.x - ux * endRadius, ey = b.y - uy * endRadius;
  if (peer) return `M${sx},${sy}L${ex},${ey}`;
  const handle = Math.max(0, ((ex - sx) * ux + (ey - sy) * uy) / 2);
  return `M${sx},${sy}C${sx + ux * handle},${sy + uy * handle} ${ex - ux * handle},${ey - uy * handle} ${ex},${ey}`;
}

function parseGraphPins(raw) {
  let rows;
  try { rows = JSON.parse(raw || '[]'); } catch { return new Map(); }
  if (!Array.isArray(rows)) return new Map();
  return new Map(rows.slice(-pinLimit).filter(row => Array.isArray(row) && typeof row[0] === 'string'
    && ['fx', 'fy'].every(key => Number.isFinite(row[1]?.[key]) && row[1][key] >= 0 && row[1][key] <= 1e6)));
}

const graphCircleLabel = (node, limit) => {
  let title = '', units = 0;
  for (const letter of String(node.title || '—').replace(/\s+/g, ' ')) {
    // Count CJK and other wide glyphs as two before measuring the SVG label.
    units += letter >= '\u2e80' ? 2 : 1;
    if (units > limit) return title + '…';
    title += letter;
  }
  return title;
};
const graphGlyphs = {
  entry: 'M-6 -4h12v8H-6z M-3 0l2 2 4-4',
  computer: 'M-7 -5h14v9H-7z M0 4v3m-3 0h6',
  hub: 'M0 -6l6 3v6l-6 3-6-3v-6z M0 -6V0m-6 3l6-3 6 3',
  agent: 'M-6 -4h12v9H-6z M0 -4v-3m-3 7h.1m5.9 0h.1m-5.1 7h4',
  session: 'M-6 -5h12v8H0l-4 3V3h-2z M-3 -1h6',
};
const graphState = state => ({ wait: '待确认', run: '运行中', done: '已完成', recent: '最近完成', err: '执行失败' })[state];
const graphKind = kind => ({ entry: '入口', hub: 'Hub', computer: '电脑', agent: 'Agent', session: '会话' })[kind];
const graphText = label => bridge.translateOverview(label);
const mailboxState = state => ({ stored: '已存储', delivered: '已投递', read: '已读' })[state];
const clampGraph = (n, size, margin) => Math.max(margin, Math.min(size - margin, n));

class OverviewGraph extends Component {
  capture = el => { this.canvas = el; };

  componentDidMount() {
    this.pins = parseGraphPins(bridge.readGraphPins());
    this.svg = select(this.canvas);
    this.svg.append('defs').append('marker').attr('id', 'ovGraphGrantArrow').attr('viewBox', '0 0 10 10')
      .attr('refX', 9).attr('refY', 5).attr('markerWidth', 7).attr('markerHeight', 7).attr('orient', 'auto')
      .append('path').attr('class', 'ov-graph-grant-arrow').attr('d', 'M0 0L10 5L0 10Z');
    this.viewport = this.svg.append('g').attr('class', 'ov-graph-space');
    this.edges = this.viewport.append('g').attr('class', 'ov-graph-edges');
    this.labels = this.viewport.append('g').attr('class', 'ov-graph-peer-labels');
    this.circles = this.viewport.append('g').attr('class', 'ov-graph-nodes');
    this.simulation = forceSimulation().stop().alphaDecay(.13).velocityDecay(.49)
      .force('x', forceX(n => n.anchorX).strength(.34)).force('y', forceY(n => n.anchorY).strength(.8))
      .force('collision', forceCollide(n => n.collisionRadius).iterations(2)).on('tick', this.paintPositions);
    this.behavior = zoom().on('zoom', event => {
      if (event.sourceEvent) this.manuallyPositioned = true;
      const scaleChanged = this.camera?.k !== event.transform.k;
      this.camera = event.transform;
      this.viewport.attr('transform', this.camera);
      if (scaleChanged) this.paintEdges();
    });
    this.svg.call(this.behavior);
    this.dragBehavior = drag().container(() => this.viewport.node()).clickDistance(4)
      .on('start', (event, node) => { node.dragPoint = [event.x, event.y]; })
      .on('drag', (event, node) => this.dragNode(event, node))
      .on('end', (_event, node) => this.finishDrag(node));
    this.observer = new ResizeObserver(() => this.updateGraph());
    this.observer.observe(this.canvas);
    this.updateGraph();
  }

  shouldComponentUpdate(next) {
    return next.model.fingerprint !== this.props.model.fingerprint || next.language !== this.props.language;
  }

  componentDidUpdate() { this.updateGraph(); }

  componentWillUnmount() {
    this.observer.disconnect();
    this.simulation.stop();
    this.svg.on('.zoom', null);
  }

  savePins() {
    try { bridge.writeGraphPins(JSON.stringify([...this.pins].slice(-pinLimit))); } catch {}
  }

  dragNode(event, node) {
    if (!node.moving) {
      const moved = Math.hypot(event.x - node.dragPoint[0], event.y - node.dragPoint[1]) * (this.camera?.k ?? 1);
      if (moved <= 4) return;
    }
    this.manuallyPositioned = true;
    node.fx = node.x = clampGraph(event.x, this.world.width, node.collisionRadius);
    node.fy = node.y = clampGraph(event.y, this.world.height, 56);
    if (!node.moving) {
      node.moving = true;
      this.simulation.alphaTarget(.28).restart();
    }
    this.paintPositions();
  }

  finishDrag(node) {
    if (!node.moving) return;
    node.moving = false;
    node.draggedAt = performance.now();
    node.anchorX = node.fx;
    node.anchorY = node.fy;
    this.pins.delete(node.id);
    this.pins.set(node.id, { fx: node.anchorX, fy: node.anchorY });
    if (this.pins.size > pinLimit) this.pins.delete(this.pins.keys().next().value);
    node.fx = node.fy = null;
    this.savePins();
    this.nodeSelection.attr('data-pinned', n => this.pins.has(n.id) ? 'true' : null);
    const nodes = this.simulation.nodes();
    // D3 caches the per-node targets until the forces are initialized again.
    this.simulation.nodes(nodes).alphaTarget(nodes.some(n => n.moving) ? .28 : 0).alpha(.25).restart();
  }

  fitGraph() {
    const { w, h } = this.size, { width, height } = this.world;
    const scale = Math.min(1, w / width, h / height);
    const center = zoomIdentity.translate((w - scale * width) / 2, (h - scale * height) / 2).scale(scale);
    this.svg.call(this.behavior.transform, center);
  }

  resetGraph = () => {
    this.pins.clear();
    this.savePins();
    this.nodeSelection?.attr('data-pinned', null);
    this.manuallyPositioned = false;
    this.layout = null;
    this.updateGraph();
  };

  paintEdges() {
    this.edgeSelection?.attr('d', ({ source, target, peer, grant, message }) => {
      if (!grant && !message) return clippedGraphEdge(source, target, peer, this.camera?.k);
      const scale = this.camera?.k || 1, dx = target.x - source.x, dy = target.y - source.y;
      const length = Math.hypot(dx, dy), radius = radii[source.kind] + 3 / scale;
      if (length <= 2 * radius) return null;
      const x = dx / length, y = dy / length;
      return `M${source.x + x * radius},${source.y + y * radius}Q${(source.x + target.x) / 2 - y * 38},${(source.y + target.y) / 2 + x * 38} ${target.x - x * radius},${target.y - y * radius}`;
    });
  }

  paintPositions = () => {
    this.nodeSelection?.attr('transform', node => `translate(${node.x},${node.y})`);
    this.paintEdges();
    this.labelSelection?.attr('x', ({ source, target, grant }) => (source.x + target.x) / 2 -
      (grant ? (target.y - source.y) * 26 / (Math.hypot(target.x - source.x, target.y - source.y) || 1) : 0))
      .attr('y', ({ source, target, grant }) => (source.y + target.y) / 2 +
        (grant ? (target.x - source.x) * 26 / (Math.hypot(target.x - source.x, target.y - source.y) || 1) : -8));
  };

  updateGraph() {
    const { width: w, height: h } = this.canvas.getBoundingClientRect();
    if (!w || !h) { this.simulation.stop(); this.size = null; return; }
    const resized = this.size?.w !== w || this.size?.h !== h;
    const { model, language } = this.props;
    const relayout = this.layout !== model.layout || resized;
    const redraw = this.fingerprint !== model.fingerprint || this.language !== language;
    if (!relayout && !redraw) return;
    this.size = { w, h };
    this.layout = model.layout;
    this.fingerprint = model.fingerprint;
    this.language = language;

    if (redraw) this.drawGraph(model);
    if (!model.active && !model.nodes?.length) { this.simulation.stop(); return; }
    if (relayout) this.layoutGraph(w, h);
    this.paintPositions();
  }

  drawGraph({ nodes, links }) {
    const previous = new Map(this.nodeSelection?.data().map(node => [node.id, node]));
    const current = new Map(nodes.map(data => {
      const node = previous.get(data.id) || {};
      return [data.id, Object.assign(node, data)];
    }));
    const paths = links.map(link => ({ ...link, source: current.get(link.source), target: current.get(link.target) }));
    this.edgeSelection = this.edges.selectAll('path').data(paths, link => link.id).join('path')
      .attr('class', link => link.message ? 'mailbox-edge' : link.grant ? 'hub-grant-edge' : link.peer ? 'peer-edge' : 'tree-edge')
      .attr('marker-end', link => link.grant || link.message ? 'url(#ovGraphGrantArrow)' : null).attr('data-state', link => link.state || null);
    this.labelSelection = this.labels.selectAll('text').data(paths.filter(link => link.peer), link => link.id).join('text')
      .attr('class', link => link.grant ? 'hub-grant-label' : null)
      .text(link => link.grant ? graphText(link.grant === 'ra:read' ? '只读' : '可控') : graphText('跨机已连'));
    this.nodeSelection = this.circles.selectAll('g').data(current.values(), node => node.id).join(enter => {
      const group = enter.append('g').attr('class', 'ov-graph-node').attr('role', 'button').attr('tabindex', 0)
        .on('click', (event, node) => {
          if (performance.now() - (node.draggedAt ?? -Infinity) > 300) this.openDetails(node);
        })
        .on('keydown', (event, node) => {
          if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); this.openDetails(node); }
        }).call(this.dragBehavior);
      group.append('circle');
      group.append('path').attr('class', 'ov-graph-node-icon').attr('d', node => graphGlyphs[node.kind]);
      group.append('text').attr('class', 'ov-graph-node-title ovRaw');
      group.append('text').attr('class', 'ov-graph-node-caption');
      group.append('title').attr('class', 'ovRaw');
      return group;
    }).attr('data-graph-node', node => node.id).attr('data-kind', node => node.kind)
      .attr('data-mailbox', node => node.mailbox?.agent_id ?? null)
      .attr('data-state', node => node.state || null).attr('data-pinned', node => this.pins.has(node.id) ? 'true' : null)
      .attr('aria-label', node => this.nodeLabel(node));
    this.nodeSelection.select('circle').attr('r', node => radii[node.kind]);
    this.nodeSelection.select('.ov-graph-node-title').attr('y', node => node.kind === 'entry' ? -radii.entry - 8 : radii[node.kind] + 16);
    this.nodeSelection.select('.ov-graph-node-caption').attr('y', node => node.kind === 'entry' ? -radii.entry - 23 : radii[node.kind] + 30)
      .text(node => this.nodeCaption(node));
    this.nodeSelection.select('title').text(node => this.nodeLabel(node));
  }

  layoutGraph(w, h) {
    const nodes = this.nodeSelection.data(), rows = Array.from({ length: 5 }, () => []);
    const compact = w <= 480 && w < h && !nodes.some(node => node.kind === 'hub');
    this.nodeSelection.select('.ov-graph-node-title').text(node => graphCircleLabel(node, compact ? 13 : 20)).each(function (node) {
      const labelWidth = Math.max(64, this.getComputedTextLength());
      node.collisionRadius = Math.min(maxCollisionRadius, Math.hypot(labelWidth / 2 + 8, radii[node.kind] + 12));
      node.layoutWidth = Math.max(labelWidth + 16, 2 * node.collisionRadius);
      rows[node.depth].push(node);
    });
    // Use additional rows at the same depth on a narrow screen so labels
    // remain readable when the whole graph is fitted.
    const bands = [];
    // Give the portrait local graph a wider fitting surface so it uses
    // the sides of the viewport instead of shrinking a tall stack of bands.
    const fitWidth = compact ? Math.max(504, w * 1.3) : w;
    const rowLimit = Math.max(fitWidth - 32, ...nodes.map(node => node.layoutWidth));
    for (const row of rows) {
      let band;
      for (const node of row) {
        const span = node.layoutWidth;
        if (!band || band.width + span > rowLimit) {
          bands.push(band = { nodes: [], width: 0, depth: node.depth });
        }
        band.nodes.push(node);
        band.width += span;
      }
    }
    let lastY = 0;
    bands.forEach((band, index) => {
      if (index > 0) lastY += bands[index - 1].depth === band.depth ? (compact ? 70 : 83) : 94;
      band.offset = lastY;
    });
    const pinned = nodes.filter(node => this.pins.has(node.id));
    const width = Math.max(w, ...bands.map(band => band.width + 32), ...pinned.map(node => this.pins.get(node.id).fx + node.layoutWidth / 2 + 8));
    const top = compact ? 62 : 94, bottom = compact ? 60 : 75;
    const height = Math.max(h, top + bottom + lastY, ...pinned.map(node => this.pins.get(node.id).fy + 64));
    this.world = { width, height };
    const viewport = [[0, 0], [w, h]], world = [[0, 0], [width, height]];
    this.svg.attr('viewBox', `0 0 ${w} ${h}`);
    this.behavior.extent(viewport).translateExtent(world).scaleExtent([Math.min(.55, w / width, h / height), 3]);
    for (const band of bands) {
      let x = (width - band.width) / 2;
      for (const node of band.nodes) {
        const pin = this.pins.get(node.id);
        node.anchorX = pin?.fx ?? x + node.layoutWidth / 2;
        node.anchorY = pin?.fy ?? top + band.offset * (height - top - bottom) / (lastY || 1);
        if (!node.moving) {
          node.fx = node.fy = null;
          node.x = node.anchorX;
          node.y = node.anchorY;
          node.vx = node.vy = 0;
        }
        x += node.layoutWidth;
      }
    }
    // Recompute force targets on the same nodes after sizing their labels.
    this.simulation.nodes(nodes);
    if (nodes.some(node => node.moving)) this.simulation.alphaTarget(.28).restart();
    else if (pinned.length) this.simulation.alphaTarget(0).alpha(.25).restart();
    else this.simulation.alphaTarget(0).stop();
    if (!this.manuallyPositioned) this.fitGraph();
  }

  nodeCaption(node) {
    if (node.kind === 'entry') return graphText('入口');
    if (node.mailbox) return [node.mailbox.app, node.mailbox.status && graphText(node.mailbox.status === 'active' ? '活跃' : '离线')]
      .filter(Boolean).join(' · ');
    if (node.kind === 'computer' && !node.online) return graphText('离线');
    if (node.kind === 'computer' && node.latency != null) return `${node.latency}ms`;
    if (node.kind === 'hub') return `${graphText('在线')} · ${node.onlineCount}`;
    return node.state ? graphText(graphState(node.state)) : '';
  }

  nodeLabel(node) {
    return [node.title, graphText(graphKind(node.kind)), node.kind !== 'entry' && this.nodeCaption(node)].filter(Boolean).join(' · ');
  }

  messageDetails(messages) {
    const { escapeText: esc } = bridge;
    const time = stamp => new Date(stamp).toLocaleString(this.props.language);
    return messages.map(message => `<details>
      <summary class="ovRaw">${esc(message.from ?? message.from_name)} → ${esc(message.to ?? message.to_name)} · ${graphText(mailboxState(message.state))}</summary>
      <p>${graphText('已存储')} · ${esc(time(message.stored_at))}</p>
      ${message.delivered_at ? `<p>${graphText('已投递')} · ${esc(time(message.delivered_at))}</p>` : ''}
      ${message.read_at ? `<p>${graphText('已读')} · ${esc(time(message.read_at))}</p>` : ''}
      <p class="ovRaw">${esc(message.message_id)}</p>
      ${message.reply_to_message_id ? `<p>${graphText('回复消息')} · <span class="ovRaw">${esc(message.reply_to_message_id)}</span></p>` : ''}
    </details>`).join('');
  }

  bindMessagePages(sheet, fetchPage, initialCursor) {
    const button = sheet.querySelector('[data-graph-history]');
    if (!button) return;
    const list = sheet.querySelector('.ov-graph-messages');
    const status = sheet.querySelector('[data-graph-history-status]');
    let before = initialCursor, first = true;
    button.onclick = async () => {
      button.disabled = true;
      status.textContent = '';
      try {
        const page = await fetchPage(before);
        if (!sheet.contains(button)) return;
        const rows = this.messageDetails(page.messages);
        if (first) list.innerHTML = rows || `<p>${graphText('暂无消息')}</p>`;
        else list.insertAdjacentHTML('beforeend', rows);
        first = false;
        before = page.next_before_cursor;
        if (before == null) button.remove();
        else button.textContent = graphText('更多历史');
      } catch {
        if (sheet.contains(button)) status.textContent = graphText('通信记录读取失败');
      } finally {
        button.disabled = false;
      }
    };
  }

  openDetails(node) {
    // Detail text can change without invalidating the drawn nodes.
    const detail = this.props.model.nodes.find(item => item.id === node.id);
    const rows = detail?.targets || [], row = rows[0];
    const { escapeText: esc } = bridge;
    if (detail?.mailbox) {
      const { mailbox, computerName, messages } = detail;
      const receipt = this.messageDetails(messages);
      const sheet = bridge.openGraphDetails(`<div class="mainMenuHeader"><h3 class="ovRaw">${esc(detail.title)}</h3></div>
        <p class="ovRaw">${esc(computerName)} · ${esc(mailbox.app)}</p>
        <p class="ovRaw">${esc(row?.title || mailbox.native_thread_id || mailbox.agent_id)}</p>
        ${row ? `<div class="ov-graph-detail-actions"><button type="button" data-graph-open>${graphText('打开对话')}</button></div>` : ''}
        <h4>${graphText('近期通信')}</h4><div class="ov-graph-messages">${receipt || `<p>${graphText('暂无消息')}</p>`}</div>
        <div class="ov-graph-detail-actions"><button type="button" data-graph-history>${graphText('查看通信历史')}</button></div>
        <p role="status" data-graph-history-status></p>`);
      this.bindMessagePages(sheet, before => bridge.readAgentMessageHistory(mailbox.agent_id, before));
      const open = sheet.querySelector('[data-graph-open]');
      if (open) open.onclick = () => { bridge.closeGraphDetails(); this.props.open(row.key); };
      return;
    }
    if (node.kind === 'hub') {
      const cursor = this.props.model.nextRelations;
      const sheet = bridge.openGraphDetails(`<div class="mainMenuHeader"><h3>${esc(node.title)}</h3></div>
        <p>${esc(node.url)}</p><p>${graphText('在线电脑')} · ${node.onlineCount}</p>
        <div class="ov-graph-messages"></div>
        <div class="ov-graph-detail-actions"><button type="button" data-graph-hub>${graphText('打开 Hub 管理')}</button>
          ${cursor != null ? `<button type="button" data-graph-history>${graphText('更多通信关系')}</button>` : ''}</div>
        <p role="status" data-graph-history-status></p>`);
      this.bindMessagePages(sheet, async before => {
        const page = await bridge.readAgentRelations(before);
        const names = new Map(page.agents.map(agent => [agent.agent_id, agent.name]));
        return { ...page, messages: page.messages.map(message => ({ ...message,
          from: names.get(message.from_agent_id), to: names.get(message.to_agent_id) })) };
      }, cursor);
      sheet.querySelector('[data-graph-hub]').onclick = () => bridge.openHubManagement();
      return;
    }
    const status = node.state ? `<span class="ov-graph-state" data-state="${node.state}">${graphText(graphState(node.state))}</span>` : '';
    const selection = rows.length > 1 ? `<label class="ov-graph-target">${graphText('目标会话')}<select data-graph-target>${rows.map((record, index) =>
      `<option value="${index}">${esc(record.title || record.agentName)} · ${esc(record.computerName)}</option>`).join('')}</select></label>` : '';
    const outline = row?.waitText || row?.tasks?.current || row?.last || '';
    const metadata = row ? [row.computerName, row.projName, row.agentName, row.transportText].filter(Boolean).join(' · ') : '';
    const sheet = bridge.openGraphDetails(`<div class="mainMenuHeader"><h3 class="ovRaw">${esc(node.title)}</h3>${status}</div>
      ${node.kind === 'session' ? `<p class="ovRaw">${esc(metadata)}</p>${outline ? `<p class="ov-graph-detail-text ovRaw">${esc(outline)}</p>` : ''}`
        : `<p>${graphText(graphKind(node.kind))}${node.kind === 'computer' && node.latency != null ? ` · ${this.nodeCaption(node)}` : ''} · ${rows.length} ${graphText('活跃会话')}</p>${selection}${rows.length === 1 ? `<p class="ovRaw">${esc(row.title)}</p>` : ''}`}
      <div class="ov-graph-detail-actions">${rows.length ? `<button type="button" data-graph-open>${graphText('打开对话')}</button>` : ''}
        <button type="button" data-graph-locate>${graphText('在列表中定位')}</button></div>`);
    const chosen = () => rows[Number(sheet.querySelector('[data-graph-target]')?.value || 0)];
    const open = sheet.querySelector('[data-graph-open]');
    if (open) open.onclick = () => { const target = chosen(); bridge.closeGraphDetails(); this.props.open(target.key); };
    sheet.querySelector('[data-graph-locate]').onclick = () => {
      bridge.closeGraphDetails();
      this.props.locate(node.kind === 'session' || node.kind === 'agent' ? chosen()?.key : '', node.comp);
    };
  }

  render({ model }) {
    const hasMailboxes = model.nodes.some(node => node.mailbox);
    return html`<section class="ui-graph" id="ovGraph" aria-label=${graphText('图形视图')}>
      ${model.nodes.length > 0 && html`<div class="ov-graph-controls"><output class="ov-graph-badge" aria-live="polite">${hasMailboxes ? `${model.active} ${graphText('活跃会话')}` : `${graphText('仅看活跃')} · ${model.active} ${graphText('会话')}`}</output>
        <button type="button" data-graph-reset onClick=${this.resetGraph}>${graphText('重置布局')}</button></div>`}
      <svg ref=${this.capture} class="ov-graph-canvas" role="group" aria-hidden=${!model.nodes.length} aria-label=${graphText(hasMailboxes ? '图形视图' : '活跃会话图')}></svg>
      ${!model.nodes.length && html`<div class="ov-graph-empty"><strong>${graphText('当前没有活跃会话')}</strong>
        <p>${graphText('没有正在运行的会话。空闲会话仍可在列表中查看。')}</p>
        <button type="button" data-ov="view" data-v="list">${graphText('返回列表')}</button></div>`}
      <div class="ov-graph-legend">${[...activeStates].map(state => html`<span key=${state} data-state=${state}><i aria-hidden="true"></i>${graphText(graphState(state))}</span>`)}<span>${graphText('空闲留列表')}</span>${model.links.some(link => link.message) && html`<span>→ ${graphText('近期通信')}</span>`}</div>
    </section>`;
  }
}

if (typeof document !== 'undefined') bridge.registerOverviewGraph({ View: OverviewGraph, build: buildOverviewGraph });

export { OverviewGraph, buildOverviewGraph, clippedGraphEdge, parseGraphPins };
