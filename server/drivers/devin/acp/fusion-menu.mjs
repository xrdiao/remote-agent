const efforts = ['none', 'minimal', 'low', 'medium', 'mid', 'high', 'xhigh', 'max', 'ultra', 'standard'];
const effortSuffix = new RegExp('-(' + efforts.join('|') + ')$');
const effortWord = new RegExp('\\s+(' + efforts.join('|') + ')(?:\\s+Thinking)?$', 'i');
const title = value => value ? value[0].toUpperCase() + value.slice(1) : '';

function combination(item) {
  const id = item.value ?? item.id;
  const parts = /^fusion-(.+)-sidekick-(.+)$/.exec(id);
  if (!parts) return null;
  const leadVariant = parts[1].replace(/-fast$/, '');
  const sidekickId = parts[2].replace(/-fast$/, '');
  const effortId = effortSuffix.exec(leadVariant)?.[1] || '';
  const labels = /^Fusion\s*\((.+)\s*\+\s*(.+)\)$/i.exec(item.label || '');
  const leadId = leadVariant.replace(effortSuffix, '');
  return { id, leadId, effortId, sidekickId, fast: leadVariant !== parts[1] || sidekickId !== parts[2],
    lead: labels?.[1].trim().replace(effortWord, '') || leadId, effort: title(effortId),
    sidekick: labels?.[2].trim() || sidekickId };
}

const choices = setting => (setting.items || []).map(combination).filter(Boolean);
const current = (setting, rows) => rows.find(row => row.id === setting.value);
const fields = { lead: 'leadId', effort: 'effortId', sidekick: 'sidekickId' };
const candidates = (rows, active, part) => rows.filter(row => part === 'lead' ||
  row.leadId === active.leadId && (part === 'effort' || row.effortId === active.effortId));
const fastPeer = (rows, active) => rows.find(row => row.leadId === active.leadId
  && row.effortId === active.effortId && row.sidekickId === active.sidekickId && row.fast !== active.fast);
function summary(rows, active) {
  return active && { lead: active.lead, effort: active.effort, sidekick: active.sidekick, fast: active.fast,
    fastSupported: Boolean(fastPeer(rows, active)) };
}
function prefer(active, left, right) {
  const score = row => 4 * (row.sidekickId === active.sidekickId)
    + 2 * (row.effortId === active.effortId) + Number(row.fast === active.fast);
  return score(right) - score(left);
}

export const devinFusionMenu = {
  project(setting) {
    const rows = choices(setting), active = current(setting, rows);
    if (!rows.length) return { items: setting.items };
    const fusionIds = new Set(rows.map(row => row.id));
    return { items: [...setting.items.filter(row => !fusionIds.has(row.value ?? row.id)),
      { id: 'fusion', label: 'Fusion', checked: Boolean(active) }], fusion: summary(rows, active) };
  },
  select(setting) {
    const rows = choices(setting);
    return current(setting, rows)?.id ?? rows[0]?.id;
  },
  options(setting, part) {
    const rows = choices(setting), active = current(setting, rows), field = fields[part];
    if (!active || !field) throw Error('先把模型切换到 Fusion');
    const unique = new Map();
    for (const row of candidates(rows, active, part)) {
      if (row[field] && !unique.has(row[field]))
        unique.set(row[field], { id: row[field], label: row[part], checked: row[field] === active[field] });
    }
    return { items: [...unique.values()], fusion: summary(rows, active) };
  },
  pick(setting, part, value) {
    const rows = choices(setting), active = current(setting, rows);
    if (!active) throw Error('先把模型切换到 Fusion');
    if (part === 'fast') return fastPeer(rows, active)?.id;
    const field = fields[part];
    if (!field) return;
    return candidates(rows, active, part)
      .filter(row => row[field] === value || row[part] === value)
      .sort((left, right) => prefer(active, left, right))[0]?.id;
  },
};
