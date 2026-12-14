import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';

const sessions = new Map();
const initial = { model: 'grok-4.7', effort: 'high', mode: 'default' };
const toolCallId = 'command\nfixture-tool';
const packet = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
const update = (sessionId, event) => packet({ method: 'session/update', params: { sessionId, update: event } });
const opts = (id, category, currentValue, choices) => ({ id, category, currentValue,
  options: choices.map(value => ({ value, name: value })) });
const config = row => [opts('model', 'model', row.model, ['grok-4.7','default']),
  { id: 'reasoning_effort', category: 'thought_level', currentValue: row.effort,
    options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] }];
const state = row => ({ configOptions: config(row), modes: { currentModeId: row.mode,
  availableModes: ['default','plan','ask'].map(id => ({ id, name: id })) } });
const content = text => ({ type: 'text', text });
function sendAssistant(turn, text) {
  const event = { sessionUpdate: 'agent_message_chunk', content: content(text) };
  turn.row.replay.push(event);
  update(turn.row.sessionId, event);
}
function finish(turn, stopReason) {
  delete turn.row.turn;
  packet({ id: turn.id, result: { stopReason, _meta: {
    sessionId: turn.wrong ? randomUUID() : turn.row.sessionId, requestId: turn.promptId, promptId: turn.promptId,
  } } });
}

let permission;
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params, result } = JSON.parse(line);
  if (id === 0 && !method && permission) {
    const turn = permission;
    permission = null;
    if (result?.outcome?.optionId === 'allow-once') {
      update(turn.row.sessionId, { sessionUpdate: 'tool_call_update', toolCallId, status: 'in_progress' });
      const done = { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', content: [
        { type: 'content', content: content('fixture tool output') },
      ] };
      turn.row.replay.push(done);
      update(turn.row.sessionId, done);
      sendAssistant(turn, 'permission allowed');
      return finish(turn, 'end_turn');
    }
    if (result?.outcome?.optionId === 'reject-once') return finish(turn, 'cancelled');
    return finish(turn, 'refusal');
  }
  const reply = result => packet({ id, result });
  const fail = (code, message) => packet({ id, error: { code, message } });
  const row = sessions.get(params?.sessionId);
  switch (method) {
    case 'initialize':
      return reply({ protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true }, sessionCapabilities: { list: {}, close: {} } },
        authMethods: [{ id: 'grok.com' }] });
    case 'session/new': {
      const next = { ...initial, cwd: params.cwd, sessionId: randomUUID(), replay: [], mcpServers: params.mcpServers, open: true };
      sessions.set(next.sessionId, next);
      return reply({ sessionId: next.sessionId, ...state(next) });
    }
    case 'session/list':
      if (process.env.GROK_FIXTURE_AUTH === 'missing') return fail(-32000, 'Authentication required');
      return reply({ sessions: [...sessions.values()].filter(item => item.replay.length)
        .map(item => ({ sessionId: item.sessionId, cwd: item.cwd, title: 'fixture' })) });
    case 'session/load':
      if (!row || row.cwd !== params.cwd) return fail(-32602, 'wrong project');
      row.open = true;
      row.mcpServers = params.mcpServers;
      for (const event of row.replay) update(row.sessionId, event);
      return reply(state(row));
    case 'session/close': {
      if (!row) return fail(-32602, 'unknown session');
      const closeOutcome = row.open ? 'closed' : 'notResident';
      row.open = false;
      return reply({ _meta: { 'x.ai/closeOutcome': closeOutcome } });
    }
    case 'session/set_config_option':
      row[params.configId === 'reasoning_effort' ? 'effort' : params.configId] = params.value;
      return reply({ configOptions: config(row) });
    case 'session/set_mode':
      row.mode = params.modeId;
      update(row.sessionId, { sessionUpdate: 'current_mode_update', currentModeId: row.mode });
      return reply({});
    case 'session/prompt': {
      if (!row?.open) return fail(-32602, 'wrong session');
      if (row.turn) return fail(-32015, 'already open');
      const text = params.prompt[0]?.text;
      if (text === 'refuse') return fail(-32000, 'Authentication required');
      const turn = { id, row, promptId: randomUUID(), wrong: text === 'wrong terminal' };
      row.turn = turn;
      row.replay.push({ sessionUpdate: 'user_message_chunk', content: content(text), _meta: { messageId: turn.promptId } });
      if (text === 'picture history') row.replay.push({ sessionUpdate: 'user_message_chunk',
        content: { type: 'image', mimeType: 'image/png', data: 'Zml4dHVyZQ==' }, _meta: { messageId: turn.promptId } });
      if (text === 'permission' || text === 'deny') {
        const toolCall = { sessionUpdate: 'tool_call', toolCallId, title: 'Run fixture', kind: 'execute',
          status: 'pending', rawInput: { command: 'printf example' } };
        row.replay.push(toolCall);
        update(row.sessionId, toolCall);
        permission = turn;
        return packet({ id: 0, method: 'session/request_permission', params: {
          sessionId: row.sessionId, toolCall, options: [
            { optionId: 'allow-once', kind: 'allow_once' }, { optionId: 'reject-once', kind: 'reject_once' },
            { optionId: 'allow-all', kind: 'allow_always' },
          ],
        } });
      }
      if (text === 'native refusal') {
        sendAssistant(turn, 'fixture refusal');
        return finish(turn, 'refusal');
      }
      if (text === 'fusion tools') {
        const tool = { sessionUpdate: 'tool_call', toolCallId: 'native-mcp-tool', status: 'in_progress',
          _meta: { 'x.ai/toolName': 'mcp__ra-fusion__rd_fusion' }, rawInput: { action: 'list_work' } };
        update(row.sessionId, tool);
        const rpc = (id, method, params) => fetch(row.mcpServers[0].url, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        }).then(response => response.json()).then(frame => {
          if (frame.error) throw Error(frame.error.message);
          return frame.result;
        });
        return rpc(1, 'initialize', { protocolVersion: '2025-03-26' })
          .then(() => rpc(2, 'tools/list', {}))
          .then(({ tools }) => rpc(3, 'tools/call', { name: tools[0].name, arguments: tool.rawInput }))
          .then(result => { sendAssistant(turn, result.content[0].text); finish(turn, 'end_turn'); },
            () => finish(turn, 'refusal'));
      }
      if (text === 'cancel me') return sendAssistant(turn, 'partial');
      if (text === 'late') {
        return setTimeout(() => { sendAssistant(turn, 'eventual'); finish(turn, 'end_turn'); }, 170);
      }
      sendAssistant(turn, 'fixture response');
      return finish(turn, 'end_turn');
    }
    case 'session/cancel':
      if (row?.turn) finish(row.turn, 'cancelled');
      return;
    default:
      return fail(-32601, 'unsupported');
  }
});
