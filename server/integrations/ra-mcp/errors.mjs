import { publicErrorCode as sharedErrorCode } from '../../agent/operation-errors.mjs';

const mcpCodes = new Set(['parent_not_found', 'invalid_include_capacity', 'invalid_exclude_glob', 'invalid_old_text', 'invalid_new_text',
  'patch_text_not_found', 'patch_text_ambiguous']);

export function publicErrorCode(error) {
  for (const code of [error?.code, error?.message]) if (mcpCodes.has(code)) return code;
  return sharedErrorCode(error);
}

export const fail = (code, status = 400) => Object.assign(new Error(code), { status });
