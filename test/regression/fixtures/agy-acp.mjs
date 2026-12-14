import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';

if (process.env.PROXY_FIXTURE !== 'wrapper-kept-original-env') process.exit(21);
if (process.argv[2] === 'models') {
  console.log('gemini-fixture-high      Gemini Fixture (High)');
  console.log('gemini-fixture-low       Gemini Fixture (Low)');
  process.exit(0);
}
if (process.argv[2] !== 'acp') process.exit(22);
const maps = new Map(), ongoing = new Map();
const cursors = new Map();
function emit(row) { console.log(JSON.stringify({ jsonrpc: '2.0', ...row })); }
const update = (sessionId, sessionUpdate, fields) => emit({ method: 'session/update', params: { sessionId, update: { sessionUpdate, ...fields } } });
const answer = (id, result) => emit({ id, result });
const options = (id, category, currentValue, choices) => ({
  id, category, currentValue, options: choices.map(value => ({ value, name: value })),
});
function newRows(directory) {
  return { cwd: directory, rows: [], configOptions: [
    options('model','model','gemini-fixture',['gemini-fixture','other-model']),
    options('thought_level','thought_level','high',['low','high']),
    options('mode','mode','default',['default','plan']),
  ] };
}
async function openToolServer(config) {
  if (config.name !== 'ra-fusion') process.exit(26);
  const socketEnv = Object.fromEntries(config.env.map(({name,value}) => [name,value]));
  const child = spawn(config.command, config.args, { stdio:['pipe','pipe','inherit'], env:{...process.env,...socketEnv} });
  const lines = readline.createInterface({input:child.stdout,crlfDelay:Infinity})[Symbol.asyncIterator]();
  const call = async (id, method, params = {}) => {
    child.stdin.write(JSON.stringify({ jsonrpc:'2.0', id, method, params }) + '\n');
    const frame = JSON.parse((await lines.next()).value);
    if (frame.id !== id) process.exit(27);
    return frame;
  };
  const discover = await call(1,'server/discover',{ _meta:{ 'io.modelcontextprotocol/protocolVersion':'2026-07-28' } });
  if (!discover.result?.supportedVersions?.includes('2026-07-28')) process.exit(28);
  const catalog = await call(2,'tools/list');
  const names = catalog.result?.tools.map(tool => tool.name);
  if (!names?.includes('rd_fusion_read') && !names?.includes('rd_fusion_collaborate')) process.exit(29);
  return { call, names, close:() => child.stdin.end() };
}
function complete(sessionId, request, reason = 'end_turn') {
  const { id, prompt } = request;
  const row = maps.get(sessionId);
  const content = { type:'text', text:'synthetic reply' };
  row.rows.push(...prompt.map(block => ['user_message_chunk', block]), ['agent_message_chunk', content]);
  update(sessionId, 'agent_message_chunk', { content });
  answer(id, { stopReason: reason });
  ongoing.delete(sessionId);
}
for await (const line of readline.createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  const { id, method, params = {}, result } = JSON.parse(line);
  const row = maps.get(params.sessionId);
  switch (method) {
    case 'initialize':
      answer(id, { protocolVersion: 1, agentInfo: { version: '1.5.23' }, agentCapabilities: {
        loadSession: true, sessionCapabilities: { list: {}, close: {} },
        promptCapabilities: { image: true, embeddedContext: true },
      } }); break;
    case 'session/new': {
      const sessionId = randomUUID();
      const session = newRows(params.cwd);
      if (params.mcpServers.length) session.mcp = await openToolServer(params.mcpServers[0]);
      maps.set(sessionId, session);
      answer(id, { sessionId, configOptions: session.configOptions });
      break;
    }
    case 'session/list':
      answer(id, { sessions: [{ sessionId: 'unrelated-fixture', cwd: process.env.AGY_FIXTURE_OTHER, title:'synthetic excluded' },
        ...[...maps].map(([sessionId, entry]) => ({ sessionId, cwd: entry.cwd, title: 'synthetic title' }))] });
      break;
    case 'session/load':
      if (!row || row.cwd !== params.cwd) process.exit(23);
      for (const [type, content] of row.rows) {
        if (type === 'tool_call') update(params.sessionId, type, content);
        else update(params.sessionId, type, { content });
      }
      if (params.mcpServers.length) row.mcp = await openToolServer(params.mcpServers[0]);
      answer(id, { sessionId: params.sessionId, configOptions: row.configOptions }); break;
    case 'session/close':
      row.mcp?.close();
      row.mcp = null;
      answer(id, {}); break;
    case 'session/set_config_option':
      row.configOptions.find(option => option.id === params.configId).currentValue = params.value;
      answer(id, { configOptions: row.configOptions }); break;
    case 'session/prompt': {
      const first = params.prompt[0]?.text;
      const request = { id, prompt: params.prompt };
      if (first === 'auth fixture') { emit({ id, error: { code: -32000, message: 'Authentication required' } }); break; }
      if (first === 'exit fixture') { process.exit(11); }
      ongoing.set(params.sessionId, request);
      if (first === 'fusion round-trip fixture' || first === 'unbound tool fixture') {
        const args = { action:'create_work',input:'{}' };
        const tool = { toolCallId:'call_13383432806311205799', name:'mcp_ra-fusion_rd_fusion', kind:'other',
          args:{ ...args,toolSummary:'inline native summary' }, status:'in_progress' };
        update(params.sessionId,'tool_call',tool);
        const reply = await row.mcp.call(3,'tools/call',{ name:'rd_fusion',
          arguments:first === 'unbound tool fixture' ? { ...args,input:'different inputs' } : args });
        if (first === 'fusion round-trip fixture') {
          if (reply.result?.content[0]?.text !== 'isolated workbench tool result') process.exit(30);
          update(params.sessionId,'tool_call',{ ...tool, status:'completed', rawOutput:reply.result.content[0].text,
            content:reply.result.content.map(content => ({type:'content',content})) });
        } else if (reply.error?.code !== -32603) process.exit(31);
        complete(params.sessionId,request);
      } else if (first === 'worker collaboration fixture') {
        const name = 'rd_fusion_collaborate', args = { op: 'read', ack: ['sample-message'] };
        if (row.mcp.names.length !== 1 || row.mcp.names[0] !== name) process.exit(34);
        update(params.sessionId,'tool_call',{ toolCallId:'worker-read', name:'mcp_ra-fusion_' + name,
          kind:'other', args, status:'in_progress' });
        const reply = await row.mcp.call(4,'tools/call',{ name, arguments:args });
        if (reply.result?.content[0]?.text !== 'isolated inbox') process.exit(35);
        complete(params.sessionId,request);
      } else if (first === 'permission fixture') {
        cursors.set(42, params.sessionId);
        emit({ id:42, method:'session/request_permission', params:{ sessionId:params.sessionId,
          toolCall:{ toolCallId:'fixture-tool', title:'synthetic permission', kind:'execute', status:'pending',
            rawInput:{ CommandLine:"printf 'RA_AGY_PERMISSION_FIXTURE'", WaitMsBeforeAsync:1000, toolSummary:'fixture' } }, options:[
            { optionId:'allow',name:'Allow once',kind:'allow_once' },
            { optionId:'native-always',name:'Allow always',kind:'allow_always' },
            { optionId:'deny',name:'Reject once',kind:'reject_once' },
          ] } });
      } else if (first === 'native replay fixture') {
        const uri = 'file://' + row.cwd + '/synthetic-source.txt';
        row.rows.push(['user_message_chunk', { type:'resource_link', uri, name:'synthetic-source.txt', mimeType:'text/plain' }],
          ['tool_call', { toolCallId:'call_13812095973153810846', kind:'execute', status:'completed', title:'Ran synthetic fixture',
            rawInput:{ CommandLine:"printf 'fixture'" }, rawOutput:{ output:'fixture' },
            content:[{ type:'content',content:{ type:'text',text:'fixture' } }] }]);
        complete(params.sessionId,request);
      } else if (first === 'hold fixture') update(params.sessionId, 'agent_message_chunk', { content: { type:'text',text:'busy' } });
      else if (first === 'late fixture') setTimeout(() => complete(params.sessionId, request), 150);
      else complete(params.sessionId, request);
      break;
    }
    case 'session/cancel':
      if (!ongoing.has(params.sessionId) || id !== undefined) process.exit(24);
      complete(params.sessionId, ongoing.get(params.sessionId), 'cancelled'); break;
    case undefined: {
      const sessionId = cursors.get(id);
      if (!sessionId || result?.outcome?.optionId !== 'allow') process.exit(25);
      complete(sessionId, ongoing.get(sessionId)); break;
    }
    default: emit({ id, error: { code: -32601, message: 'Unsupported fixture method' } });
  }
}
