import { parseOffice } from 'officeparser';

export async function parseDocument(file) {
  const ast = await parseOffice(file, { ocr: false, extractAttachments: false });
  if (!ast.toText().trim()) return '';
  if (ast.type === 'xlsx') ast.content = ast.content.flatMap(sheet => [
    { type: 'paragraph', children: [{ type: 'text', text: `工作表：${sheet.metadata.sheetName}` }] }, sheet,
  ]);
  return (await ast.to('md', { includeImages: false })).value;
}
