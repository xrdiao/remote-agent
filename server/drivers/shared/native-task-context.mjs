import fs from 'node:fs';
import { failDesktopTask as fail } from './desktop-task-errors.mjs';
import { IS_WIN } from '../../../lib/platform.mjs';
import { sameWindowsRealProject } from '../../../lib/platform/windows.mjs';
export { failDesktopTask as fail } from './desktop-task-errors.mjs';

const str = value => value == null ? '' : String(value);
export const samePath = (a, b) => {
  if (IS_WIN) return sameWindowsRealProject(a, b);
  if (!a || !b) return false;
  try { return fs.realpathSync(a) === fs.realpathSync(b); } catch { return false; }
};

export function assertNativeProject(context, project, threadId) {
  if (!context || context.host || str(context.threadId) !== str(threadId)
      || !samePath(context.cwd, project) || context.roots?.some(root => root.host))
    fail('native_project_context_mismatch');
}

export function nativeQuestionAnswers(answers, questions) {
  if (!Array.isArray(answers) || answers.length !== questions.length) fail('invalid_question_answers');
  return answers.map((entry, i) => {
    const values = typeof entry === 'string' ? [entry] : entry, question = questions[i];
    if (!Array.isArray(values) || !values.length || values.length > 20
        || !question.allowMultiple && values.length !== 1
        || values.some(value => typeof value !== 'string' || !value.trim() || value.length > 4000 || value.includes('\0')
          || !value.isWellFormed()) || new Set(values).size !== values.length) fail('invalid_question_answers');
    let free = 0;
    for (const value of values) {
      const matches = question.options.filter(option => option === value).length;
      if (matches > 1) fail('native_question_option_ambiguous');
      if (!matches && (!question.allowCustom || ++free > 1)) fail('native_question_option_not_exact');
    }
    return values;
  });
}
