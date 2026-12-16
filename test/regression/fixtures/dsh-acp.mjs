import readline from 'node:readline';
import { randomUUID } from 'node:crypto';

if (!process.env.RA_DSH_FIXTURE_OTHER) process.exit(21);
const sessions = new Map();
const requests = new Map();
let nextWire = 40;
const emit = row => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...row }) + '\n');
const answer = (id, result) => emit({ id, result });
const fail = (id, code, message) => emit({ id, error: { code, message } });
const update = (sessionId, sessionUpdate, fields) => emit({ method: 'session/update', params: { sessionId, update: { sessionUpdate, ...fields } } });
const MODEL_A = '["deepseek","fixture-a"]';
const MODEL_B = '["deepseek","fixture-b"]';

function newSession(cwd) {
  return { id: randomUUID(), cwd, created: false, pending: undefined, rows: [],
    config: [
      { id: 'model', category: 'model', currentValue: MODEL_A,
        options: [{ group: 'deepseek', name: 'DeepSeek', options: [
          { value: MODEL_A, name: 'Fixture A' }, { value: MODEL_B, name: 'Fixture B' },
        ] }] },
      { id: 'reasoning_effort', category: 'thought_level', currentValue: 'high',
        options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
      { id: 'permission', category: 'mode', currentValue: 'ask',
        options: [{ value: 'ask', name: 'Ask' }, { value: 'auto', name: 'Auto' }] },
    ] };
}

function complete(row, stopReason = 'end_turn') {
  row.rows.push({ role: 'assistant', text: 'synthetic reply' });
  update(row.id, 'agent_message_chunk', { content: { type: 'text', text: 'synthetic reply' } });
  if (row.pending) answer(row.pending.promptId, { stopReason });
  row.pending = undefined;
}

function handleResponse(frame) {
  const entry = requests.get(frame.id);
  if (!entry) return;
  requests.delete(frame.id);
  const row = sessions.get(entry.sessionId);
  if (!row?.pending) return;
  if (row.pending.kind === 'permission') {
    const outcome = frame.result?.outcome;
    if (outcome?.outcome === 'selected' && ['allow-once', 'reject'].includes(outcome.optionId)) complete(row);
    else if (outcome?.outcome === 'cancelled') complete(row, 'cancelled');
    else process.exit(25);
  } else if (row.pending.kind === 'question') {
    const result = frame.result;
    if (result?.action === 'accept' && ['alpha', 'beta'].includes(result.content?.choice)) complete(row);
    else if (result?.action === 'decline' || result?.action === 'cancel') complete(row, 'cancelled');
    else process.exit(30);
  }
}

for await (const line of readline.createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  let frame;
  try { frame = JSON.parse(line); } catch { continue; }
  if (frame.method === undefined) {
    if (frame.id !== undefined) handleResponse(frame);
    continue;
  }
  const { id, method, params = {} } = frame;
  if (method === 'session/cancel') {
    const row = sessions.get(params.sessionId);
    if (row?.pending) { answer(row.pending.promptId, { stopReason: 'cancelled' }); row.pending = undefined; }
    continue;
  }
  switch (method) {
    case 'initialize':
      answer(id, { protocolVersion: 1, agentInfo: { name: 'agents-anywhere-dsh', title: 'DeepSeek Harness', version: '1.1.0' },
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, audio: false, embeddedContext: true },
          mcpCapabilities: { http: false, sse: false },
          sessionCapabilities: { list: {}, resume: {}, close: {}, delete: {}, fork: {}, title: {} },
          _meta: { claudeCode: { promptQueueing: true } },
        }, authMethods: [], _meta: { steering: { supported: true } } });
      break;
    case 'session/new': {
      const row = newSession(params.cwd);
      sessions.set(row.id, row);
      answer(id, { sessionId: row.id, configOptions: row.config });
      break;
    }
    case 'session/list':
      answer(id, { sessions: [
        { sessionId: 'session-unrelated', cwd: process.env.RA_DSH_FIXTURE_OTHER, title: 'synthetic excluded' },
        ...[...sessions.values()].filter(row => row.created)
          .map(row => ({ sessionId: row.id, cwd: row.cwd, title: 'Fixture Session', updatedAt: new Date().toISOString() })),
      ] });
      break;
    case 'session/load': {
      const row = sessions.get(params.sessionId);
      if (!row || !row.created || row.cwd !== params.cwd) { fail(id, -32002, 'unknown session'); break; }
      for (const item of row.rows) update(row.id, item.role === 'user' ? 'user_message_chunk' : 'agent_message_chunk',
        { content: { type: 'text', text: item.text } });
      answer(id, { configOptions: row.config });
      break;
    }
    case 'session/close':
      answer(id, {});
      break;
    case 'session/delete':
      sessions.delete(params.sessionId);
      answer(id, {});
      break;
    case 'session/set_title': {
      const row = sessions.get(params.sessionId);
      if (!row) { fail(id, -32002, 'unknown session'); break; }
      row.title = params.title;
      answer(id, { title: params.title });
      break;
    }
    case 'session/set_config_option': {
      const row = sessions.get(params.sessionId);
      const option = row?.config.find(item => item.id === params.configId);
      const values = option?.options.flatMap(item => item.options || [item]);
      if (!row || !option || !values?.some(item => item.value === params.value)) { fail(id, -32602, 'invalid config'); break; }
      option.currentValue = params.value;
      answer(id, { configOptions: row.config });
      break;
    }
    case 'session/prompt': {
      const row = sessions.get(params.sessionId);
      if (!row) { fail(id, -32002, 'unknown session'); break; }
      row.created = true;
      const text = params.prompt.filter(block => block.type === 'text').map(block => block.text).join('\n');
      row.rows.push({ role: 'user', text });
      update(params.sessionId, 'user_message_chunk', { content: { type: 'text', text } });
      if (text.includes('permission fixture')) {
        update(params.sessionId, 'tool_call', { toolCallId: 'fixture-tool', name: 'fixture', kind: 'execute',
          status: 'pending', title: 'synthetic permission', rawInput: { command: "printf 'ok'" } });
        const wireId = nextWire++;
        requests.set(wireId, { kind: 'permission', sessionId: params.sessionId });
        row.pending = { kind: 'permission', promptId: id, wireId };
        emit({ id: wireId, method: 'session/request_permission', params: { sessionId: params.sessionId,
          toolCall: { toolCallId: 'fixture-tool', title: 'synthetic permission', kind: 'execute', status: 'pending',
            rawInput: { command: "printf 'ok'" } },
          options: [
            { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject', name: 'Reject once', kind: 'reject_once' },
          ] } });
      } else if (text.includes('question fixture')) {
        const wireId = nextWire++;
        requests.set(wireId, { kind: 'question', sessionId: params.sessionId });
        row.pending = { kind: 'question', promptId: id, wireId };
        emit({ id: wireId, method: 'elicitation/create', params: { sessionId: params.sessionId, mode: 'form',
          message: 'Pick one', requestedSchema: { type: 'object', properties: {
            choice: { type: 'string', title: 'Choice', oneOf: [
              { const: 'alpha', title: 'Alpha' }, { const: 'beta', title: 'Beta' },
            ] },
            note: { type: 'string', title: 'Note' },
          }, required: ['choice'] } } });
      } else if (text.includes('cancel fixture')) {
        row.pending = { kind: 'cancel', promptId: id };
        update(params.sessionId, 'agent_message_chunk', { content: { type: 'text', text: 'working' } });
      } else if (text.includes('exit fixture')) {
        process.exit(11);
      } else {
        update(params.sessionId, 'agent_message_chunk', { content: { type: 'text', text: 'synthetic reply' } });
        row.rows.push({ role: 'assistant', text: 'synthetic reply' });
        answer(id, { stopReason: 'end_turn' });
      }
      break;
    }
    default:
      fail(id, -32601, 'Unsupported fixture method');
  }
}
