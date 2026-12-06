// ACP can preserve the prompt verbatim, expand its line breaks, or escape
// Markdown backticks. Transform the submitted text so literal backslashes in
// native history do not become interchangeable with arbitrary input.
export function matchesDevinNativePrompt(nativeText, submitted) {
  if (typeof nativeText !== 'string' || typeof submitted !== 'string') return false;
  const multiline = submitted.replace(/\n/g, '\n\n\n');
  return [submitted, multiline].some(text => nativeText === text || nativeText === text.replace(/`/g, '\\`'));
}
