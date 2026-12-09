import { Component, h, render } from '../vendor/preact.mjs?v=614';
import htm from '../vendor/htm.mjs?v=614';

const html = htm.bind(h);
const bridge = globalThis.RaBridge;

// The expanded session still owns its live textarea, attachments, and held
// microphone. Preact owns the card, and the composer keeps its existing DOM.
class CardBody extends Component {
  capture = node => { this.node = node; };
  componentDidMount() { this.paint(); }
  componentDidUpdate() { this.paint(); }
  paint() {
    if (this.previous !== this.props.content) {
      bridge.patchOverviewCard(this.node, this.props.content);
      this.previous = this.props.content;
    }
  }
  render() { return html`<div class="ov-card" ref=${this.capture}></div>`; }
}

function Markup({ as = 'span', content, ...attrs }) {
  // Used for existing escaped fragments and static SVG. Text and data from
  // the relay are passed directly as Preact children and attributes elsewhere.
  return h(as, { ...attrs, dangerouslySetInnerHTML: { __html: content } });
}

function SectionHeading({ label, count, detail, tone = '' }) {
  return html`<div class="ov-section-heading" data-ov-status-group=${tone}>
    <h2>${label}</h2>${count != null && html`<span class="ov-section-count">${count}</span>`}
    ${detail && html`<span class="ov-section-detail">${detail}</span>`}
  </div>`;
}

function StatusPills({ items, selected }) {
  return items.map(({ value, label, count, color }) => html`
    <button key=${value} type="button" data-ov="status" data-v=${value}
      aria-pressed=${selected === value} style=${ { '--stat-color': color } }>
      <em>${label}</em><b>${count}</b>
    </button>`);
}

function OverviewTabs({ active, tabs }) {
  return tabs.map(({ id, label, icon, count }) => html`
    <button key=${id} type="button" class=${'ov-lv' + (active === id ? ' on' : '')}
      data-ov="level" data-v=${id} aria-current=${active === id ? 'page' : null}>
      <i><${Markup} content=${icon} class="ov-tab-icon"/>
        ${count > 0 && html`<span class="ov-dot" data-count=${count} aria-label=${String(count)}></span>`}
      </i><span>${label}</span>
    </button>`);
}

function OverviewFilters({ items, active, query, label, search }) {
  return html`<div class="ov-filter-buttons" role="group" aria-label=${label}>
    ${items.map(({ id, value, name, icon }) => html`<button key=${id} type="button" data-ov="filter"
      data-v=${value} aria-pressed=${active === id}>${icon && html`<${Markup} content=${icon} class="ov-tab-icon"/>`}${name}</button>`)}
  </div><input data-ov-search="" type="search" aria-label=${search} placeholder=${search} value=${query} autocomplete="off"/>`;
}

function ViewSwitch({ view, list, graph }) {
  return ['list', 'graph'].map(value => html`
    <button key=${value} type="button" data-ov="view" data-v=${value}
      aria-pressed=${view === value}>${value === 'list' ? list : graph}</button>`);
}

bridge.registerOverviewViews({ html, render, CardBody, Markup, SectionHeading, StatusPills, OverviewTabs, OverviewFilters, ViewSwitch });
