import '../app/js/shared-rules.js';
export const { desktopAction, settingCommands, parseAgentRef, parseSessionRef, isLocalFileReference, codeBlockHtml, notificationTarget, notificationKey, transferDigestBlockSize,
  titleParts, cleanWindowTitle, parseWindowTitle, normalizeReceiptText, withoutAttachmentLabels, textExtensions, documentExtensions, imageTypes, previewImageTypes, uploadAccept, uploadDocument } = globalThis.RemoteAgentRules;

// Also serialized into the editor page. The same accepted subset drives form
// projection and wire validation. Unknown validation keywords fail closed.
export function elicitationFields(schemaDefinition, fields = null) {
  const unsupported = () => { throw new Error('acp_elicitation_schema_unsupported'); };
  const record = value => value && typeof value === 'object' && !Array.isArray(value);
  const keys = (value, allowed) => record(value) && Object.keys(value).every(key => allowed.includes(key));
  const notes = ['title', 'description', 'default', 'examples', '$comment'];
  const strings = ['minLength', 'maxLength', 'pattern'];
  const numbers = ['minimum', 'maximum'];
  const sizes = ['minItems', 'maxItems'];
  const scalar = ['string', 'boolean', 'integer', 'number'];
  const validType = (type, value) => type === 'integer' ? Number.isInteger(value)
    : type === 'number' ? typeof value === 'number' && Number.isFinite(value) : typeof value === type;
  const bounds = (row, low, high, valid) => {
    if ([row[low], row[high]].some(value => value !== undefined && !valid(value)) || row[low] > row[high]) unsupported();
  };
  const count = value => Number.isSafeInteger(value) && value >= 0;
  function compile(field, nested = false) {
    if (!record(field)) unsupported();
    const type = field.type;
    if (type === 'array') {
      if (nested || !keys(field, [...notes, 'type', 'items', ...sizes])) unsupported();
      bounds(field, ...sizes, count);
      const items = compile(field.items, true);
      if (!items.options) unsupported();
      return { multiple: true, options: items.options, convert(value, label) {
        if (!Array.isArray(value) || value.length < (field.minItems ?? 0) || value.length > (field.maxItems ?? Infinity))
          throw new Error(label + ' 的选项数量不符合要求');
        return value.map(choice => items.convert(choice, label));
      } };
    }
    const variants = ['enum', 'oneOf', 'anyOf'].filter(key => Object.hasOwn(field, key));
    if (!keys(field, [...notes, 'type', 'enumNames', ...variants,
      ...(type === 'string' ? strings : ['integer', 'number'].includes(type) ? numbers : [])])
        || variants.length > 1 || type !== undefined && !scalar.includes(type) || !type && !variants.length) unsupported();
    const variant = variants[0];
    let options, pattern;
    if (variant) {
      if (!Array.isArray(field[variant]) || !field[variant].length) unsupported();
      options = field[variant].map((option, n) => {
        if (variant !== 'enum' && (!keys(option, ['const', 'title', 'description']) || !Object.hasOwn(option, 'const'))) unsupported();
        const value = variant === 'enum' ? option : option.const;
        if (!scalar.some(kind => validType(kind, value)) || value === '' || type && !validType(type, value)) unsupported();
        return { value, label: (variant === 'enum' ? field.enumNames?.[n] : option.title) ?? String(value) };
      });
      if (new Set(options.map(option => String(option.value))).size !== options.length) unsupported();
    }
    if (type === 'string') {
      bounds(field, 'minLength', 'maxLength', count);
      if (field.pattern !== undefined) {
        if (typeof field.pattern !== 'string' || field.pattern.length > 512) unsupported();
        try { pattern = new RegExp(field.pattern, 'u'); } catch { unsupported(); }
      }
    } else if (['integer', 'number'].includes(type)) bounds(field, ...numbers, Number.isFinite);

    return { options, convert(value, label) {
      if (typeof value !== 'string') throw new Error(label + ' 的回答格式不正确');
      let typed = value;
      if (options) {
        const option = options.find(option => String(option.value) === value);
        if (!option) throw new Error('请选择有效的 ' + label);
        typed = option.value;
      } else if (type === 'boolean') {
        if (!['true', 'false'].includes(value)) throw new Error(label + ' 必须为 true 或 false');
        typed = value === 'true';
      } else if (type === 'integer' || type === 'number') {
        typed = Number(value);
        if (!value.trim() || !validType(type, typed)) throw new Error(label + ' 的数值格式不正确');
      }
      if (type === 'integer' || type === 'number') {
        if (typed < (field.minimum ?? -Infinity) || typed > (field.maximum ?? Infinity))
          throw new Error(label + ' 的数值超出允许范围');
      } else if (type === 'string') {
        const length = [...typed].length;
        if (length < (field.minLength ?? 0) || length > (field.maxLength ?? Infinity))
          throw new Error(label + ' 的文本长度不符合要求');
        if (pattern && !pattern.test(typed)) throw new Error(label + ' 的文本格式不符合要求');
      }
      return typed;
    } };
  }
  if (!keys(schemaDefinition, [...notes, '$schema', 'type', 'properties', 'required', 'additionalProperties'])
      || schemaDefinition.type !== undefined && schemaDefinition.type !== 'object'
      || !record(schemaDefinition.properties)
      || schemaDefinition.additionalProperties !== undefined && typeof schemaDefinition.additionalProperties !== 'boolean') unsupported();
  const required = schemaDefinition.required ?? [];
  if (!Array.isArray(required) || required.some(key => typeof key !== 'string' || !Object.hasOwn(schemaDefinition.properties, key))) unsupported();
  const rows = Object.entries(schemaDefinition.properties).map(([name, field]) => ({ name, field, ...compile(field) }));

  if (fields === null) return rows.map(({ name, field, options, multiple }) => ({
    label: field.title || name, type: 'text',
    value: multiple ? (Array.isArray(field.default) ? field.default.map(String) : []) : field.default == null ? '' : String(field.default),
    ...(multiple && { multiple: true }),
    options: options ? [...(multiple ? [] : [{ value: '', label: '请选择' }]),
      ...options.map(option => ({ ...option, value: String(option.value) }))]
      : field.type === 'boolean' ? [{ value: '', label: '请选择' }, { value: 'true', label: 'true' }, { value: 'false', label: 'false' }] : null,
  }));

  const indexed = new Map();
  if (!Array.isArray(fields)) throw new Error('问题回答格式不正确');
  for (const row of fields) {
    if (!Number.isInteger(row?.n) || row.n < 0 || row.n >= rows.length || indexed.has(row.n))
      throw new Error('问题字段已变化，请重新查看');
    indexed.set(row.n, row.value);
  }
  return Object.fromEntries(rows.flatMap(({ name, field, multiple, convert }, n) => {
    const value = indexed.get(n);
    const missing = value == null || value === '' || multiple && Array.isArray(value) && !value.length;
    if (missing && !required.includes(name)) return [];
    if (missing && required.includes(name) && (multiple || value == null || !String(value).trim()))
      throw new Error('请完成必填项：' + (field.title || name));
    return [[name, convert(value, field.title || name)]];
  }));
}

// Keep decline and cancel available when the native schema cannot be displayed.
export function elicitationForm(schema) {
  try {
    return { fields: elicitationFields(schema), buttons: ['accept', 'decline', 'cancel'].map(label => ({ label })) };
  } catch {
    return { fields: [], buttons: [{ label: 'accept', disabled: true }, { label: 'decline' }, { label: 'cancel' }],
      unsupported: 'acp_elicitation_schema_unsupported' };
  }
}
