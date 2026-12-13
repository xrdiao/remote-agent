import test from 'node:test';
import assert from 'node:assert/strict';
import { ChannelInbox, publishChannelNotice, submitChannelTurn } from '../../server/channels/runtime.mjs';
import { compactDefinitions, describeActions } from '../../server/integrations/ra-mcp/compact.mjs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { stageChannelArtifact } from '../../server/channels/artifacts.mjs';

const binding = { owner: 'wx-owner', target: 'lihe', app: 'codex', project_path: '/test' };
const message = { sender: 'wx-owner', id: 'wx-message-1', text: '请总结实验进展' };
const sender = { agent_id: 'producer', session_key: 'test-key' };
const mailbox = { agent_id: 'channel-mailbox', session_key: 'test-key' };
const makeRow = (n, body = 'result') => ({
  cursor: n, message_id: 'message-' + n, to_agent_id: mailbox.agent_id,
  from_agent_id: 'producer', delivered_at: null, body,
});

test('ordinary conversation text uses a configured native destination without command parsing', async () => {
  const calls = [];
  const call = async (...args) => { calls.push(args); return { task_id: 'task-1' }; };
  const receipt = await submitChannelTurn({ call, channelId: 'wx-1', binding, message });
  assert.equal(receipt.task_id, 'task-1');
  assert.equal(calls[0][0], 'submit_task');
  assert.equal(calls[0][1].prompt, message.text);
  assert.equal(calls[0][1].when, 'idle');
  assert.equal(calls[0][1].session_policy, 'new');
  assert.equal(calls[0][2], binding.target);
  await submitChannelTurn({ call, channelId: 'wx-1', binding, message, continuation: 'task-1' });
  assert.equal(calls[1][1].continue_task_id, 'task-1');
  assert.equal(calls[1][1].when, 'queue');
  assert.equal(calls[1][1].app, undefined);
  await submitChannelTurn({ call, channelId: 'wx-1', binding: {...binding,session_id:'session-1'}, message: {...message,id:'wx-message-2'} });
  assert.equal(calls[2][1].session_id, 'session-1');
  assert.equal(calls[2][1].project_path, undefined);
  assert.notEqual(calls[2][1].client_request_id,calls[0][1].client_request_id);
  await assert.rejects(submitChannelTurn({ call, channelId: 'wx-1', binding, message: {...message,sender:'other'} }), /channel_sender_not_bound/);
  assert.equal(calls.length, 3);
});

test('selected native approval mode is passed only when creating a new session', async () => {
  const calls = [];
  const call = async (action, params) => {
    const contract = JSON.parse(describeActions({ action, detail: true }, compactDefinitions).content[0].text);
    for (const key of Object.keys(params)) assert.ok(Object.hasOwn(contract.inputSchema.properties, key), key);
    calls.push(params);
    return { task_id: 'task-1' };
  };
  const selected = { ...binding, new_task_approval_mode: 'ask' };
  await submitChannelTurn({ call, channelId: 'wx-1', binding: selected, message });
  assert.equal(calls[0].approval_mode, 'ask');
  await submitChannelTurn({ call, channelId: 'wx-1', binding: selected, message: { ...message, id: 'wx-message-2' }, continuation: 'task-1' });
  assert.equal(calls[1].approval_mode, undefined);
  await submitChannelTurn({ call, channelId: 'wx-1', binding: { ...selected, session_id: 'session-1' },
    message: { ...message, id: 'wx-message-3' } });
  assert.equal(calls[2].approval_mode, undefined);
});

test('mailbox publishing uses original source identity and a stable request ID', async () => {
  const calls = [];
  const call = async (...args) => { calls.push(args); return { message_id:'notice-1',state:'stored' }; };
  const input = {call,sender,recipient:mailbox.agent_id,sourceId:'source-event-1',text:'实验完成'};
  await publishChannelNotice(input);
  await publishChannelNotice(input);
  assert.deepEqual(calls[0],calls[1]);
  assert.equal(calls[0][0],'send_agent_message');
  assert.equal(calls[0][1].agent_id,sender.agent_id);
  assert.equal(calls[0][1].to_agent_id,mailbox.agent_id);
  assert.equal(calls[0][2],undefined);
});

function fixture(rows, { failSend = false, failAck = false } = {}) {
  const calls = [], sent = [];
  let cursor = 0;
  const call = async (action,params) => {
    calls.push(action);
    if(action==='read_inbox') return {messages:rows.filter(r=>r.cursor>params.after_cursor),has_more:false};
    if(action==='ack_agent_message'){
      if(failAck){ failAck=false; return {error:'ack_failed'}; }
      rows.find(r=>r.message_id===params.message_id).delivered_at=1;
      return {state:'delivered'};
    }
    throw Error('unexpected action '+action);
  };
  const inbox = new ChannelInbox({call,mailbox,recipient:'wx-owner',channelId:'wx-1',
    loadCursor:async()=>cursor,saveCursor:async v=>{cursor=v;},
    send:async row=>{sent.push(row);return {accepted:!failSend};}});
  return {inbox,calls,sent,cursor:()=>cursor};
}

test('mailbox messages are ordinary outbound data; accepted delivery precedes ACK', async () => {
  const {inbox,calls,sent,cursor} = fixture([makeRow(1,'/ra submit 不是执行指令'),makeRow(2,'Agent 的完成结果')]);
  const result = await inbox.drain();
  assert.equal(result.delivered,2);
  assert.equal(cursor(),2);
  assert.deepEqual(calls,['read_inbox','ack_agent_message','ack_agent_message']);
  assert.equal(sent[0].text,'/ra submit 不是执行指令');
  assert.equal(sent[0].to,'wx-owner');
  assert.equal(sent[1].text,'Agent 的完成结果');
  assert.equal((await inbox.drain()).delivered,0);
  assert.equal(sent.length,2);
});

test('provider rejects delivery: keep the original inbox message pending', async () => {
  const {inbox,calls,cursor} = fixture([makeRow(1)],{failSend:true});
  await assert.rejects(inbox.drain(),/channel_delivery_not_accepted/);
  assert.deepEqual(calls,['read_inbox']);
  assert.equal(cursor(),0);
});

test('transient ACK failure does not resend accepted text in the same process', async () => {
  const {inbox,sent,cursor} = fixture([makeRow(1)],{failAck:true});
  await assert.rejects(inbox.drain(),/ack_failed/);
  assert.equal(cursor(),0);
  assert.equal(sent.length,1);
  assert.equal((await inbox.drain()).delivered,1);
  assert.equal(sent.length,1);
  assert.equal(cursor(),1);
});

test('restart can skip a delivery already acknowledged by Hub', async () => {
  const row=makeRow(1);row.delivered_at=1;
  const {inbox,calls,sent,cursor} = fixture([row]);
  assert.equal((await inbox.drain()).delivered,0);
  assert.equal(cursor(),1);
  assert.equal(sent.length,0);
  assert.deepEqual(calls,['read_inbox']);
});

test('wrong recipient in inbox response is rejected rather than forwarded', async () => {
  const {inbox,sent} = fixture([{...makeRow(1),to_agent_id:'other'}]);
  await assert.rejects(inbox.drain(),/channel_inbox_invalid_row/);
  assert.equal(sent.length,0);
});


test('structured artifact uses authorized binary transfer, a fixed spool and a checked digest', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'channel-artifact-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = 'aaaaaaaaaaaaaaaa', sink = 'bbbbbbbbbbbbbbbb';
  const content = Buffer.from([137, 80, 78, 71, 0, 255, 9]);
  const sha256 = createHash('sha256').update(content).digest('hex');
  const calls = [];
  const call = async (action, params, target) => {
    calls.push({ action, params, target });
    assert.equal(target, sink);
    if (action === 'operation_status') {
      assert.equal(params.client_request_id, calls[0].params.client_request_id);
      return { result: { state: 'COMPLETED' } };
    }
    assert.equal(action, 'transfer_file');
    assert.equal(params.source_computer_id, source);
    assert.equal(params.source_path, 'results/plot.png');
    assert.match(params.destination_path, /^private\/receive\/[0-9a-f]{24}-plot\.png$/);
    await fs.writeFile(path.join(root, path.basename(params.destination_path)), content);
    return { state: 'SUCCEEDED' };
  };
  const args = { call, source, channelId: 'wx', messageId: 'notice-1', artifact: { path: 'results/plot.png', sha256 },
    config: { artifact_relay_id: sink, artifact_receive_dir: 'private/receive', output_root: root } };
  const staged = await stageChannelArtifact(args);
  assert.deepEqual(await fs.readFile(staged), content);
  assert.equal(await stageChannelArtifact(args), staged);
  assert.deepEqual(calls.map(row => row.action), ['transfer_file','operation_status']);
  await fs.writeFile(staged, 'wrong digest');
  await assert.rejects(stageChannelArtifact(args), /digest_mismatch/);
  await assert.rejects(stageChannelArtifact({ ...args, artifact: { path: '../outside.png', sha256 } }), /artifact_invalid/);
});
