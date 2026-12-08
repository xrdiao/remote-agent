import fs from 'node:fs';
import vm from 'node:vm';

const read = file => fs.readFileSync(new URL('../../../app/js/' + file, import.meta.url), 'utf8');
const core = read('core.js');
const catalog = read('agent-catalog.js');
export const agentFlag = vm.runInNewContext(catalog + '\n'
  + core.slice(core.indexOf('const agentNames'), core.indexOf('const store')) + '\nagentFlag');
