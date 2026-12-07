const kinds = new Set(['model', 'effort', 'fast', 'permission']);

export const nativeSettingValue = ({ id, label }) => id === null ? 'default' : String(id ?? label);

export function nativeSettingChoice(kind, items, value, normalize) {
  const label = value.toLowerCase();
  const matches = items.filter(item => {
    if (item.disabled) return false;
    const native = item.value ?? nativeSettingValue(item);
    const display = typeof item.label === 'string' ? item.label : undefined;
    return native === value || display === value || kind === 'fast' && display?.toLowerCase() === label
      || normalize && (normalize(native) === normalize(value) || display && normalize(display) === normalize(value))
      || kind === 'fast' && (value === 'on' && item.icon === 'fast' || value === 'off' && item.id === null);
  });
  if (matches.length !== 1) throw nativeSettingUnavailable(kind, items);
  return matches[0];
}

export function settingFailureDetails(kind, items) {
  if (!kinds.has(kind)) return undefined;
  const details = { kind, use_native_value: true };
  if (!items) return details;
  const values = [...new Set(items.filter(item => !item.disabled && (item.value != null || item.id !== undefined || item.label != null))
    .map(item => item.value ?? nativeSettingValue(item))
    .filter(value => typeof value === 'string' && value.length > 0 && value.length <= 180 && !/[\x00-\x1f\x7f]/.test(value)))];
  return { ...details, available_values: values.slice(0, 16), available_count: values.length,
    ...(values.length > 16 && { values_truncated: true }) };
}

export function nativeSettingUnavailable(kind, items) {
  return withSettingFeedback(Object.assign(Error('native_setting_not_available'), {
    code: 'native_setting_not_available', outcomeUnknown: false,
  }), kind, items);
}

export const withSettingFeedback = (error, kind, items) => Object.assign(error, { setting_feedback: settingFailureDetails(kind, items) });
