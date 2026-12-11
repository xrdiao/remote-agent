import { browserDebugFlags } from '../../scripts/browser-protocol.mjs';
import { toolPayload } from '../../lib/mcp-tool-result.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const root = process.argv[2], home = os.homedir(), file = path.join(home, 'project', 'edit.txt');
assert(home.startsWith('/tmp/.test-raopt-live-'));
const load = relative => import(pathToFileURL(path.join(root, relative)));
const version = /const APP_VERSION = '(v\d+)'/.exec(await fs.readFile(path.join(root, 'app/js/core.js'), 'utf8'))[1];
const waitFor = async fn => {
  for (let n = 0; n < 160; n++) {
    try { const value = await fn(); if (value) return value; } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw Error('fixture endpoint not ready');
};
async function freePort() {
  const s = net.createServer().listen(0, '127.0.0.1');
  await once(s, 'listening');
  const port = s.address().port;
  await new Promise(resolve => s.close(resolve));
  return port;
}
const port = await freePort(), origin = 'http://127.0.0.1:' + port;
const { addDevice, DATA_DIR } = await load('lib/auth.mjs');
const node = process.execPath;
const publicKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
const { device } = addDevice('Batch 1 local MCP fixture', { publicKey, origin });
const access = randomBytes(32).toString('base64url'), exp = Date.now() + 180_000;
await fs.writeFile(path.join(DATA_DIR, 'ra-mcp-oauth.json'), JSON.stringify({
  clients: [{ id: 'batch1-local', exp }], codes: [],
  tokens: [{ version: 2, kind: 'access', client: 'batch1-local', device: device.id, aud: origin + '/mcp',
    scope: 'ra:read ra:control', exp, hash: createHash('sha256').update(access).digest('hex') }],
}), { mode: 0o600 });
await fs.mkdir(path.dirname(file));
await fs.writeFile(file, 'original\n');
await fs.writeFile(path.join(home, 'project', 'big.txt'), '中'.repeat(100000) + '\nneedle-in-tail\n');
const fakeDevin = path.join(home, 'devin.mjs');
await fs.writeFile(fakeDevin, '#!' + node + '\n' + `
import { createInterface } from 'node:readline';
const send = data => console.log(JSON.stringify({ jsonrpc: '2.0', ...data }));
let promptId;
const sessionId = 'batch1-probe';
createInterface({input:process.stdin}).on('line', line => {
 const {id,method,result:answer} = JSON.parse(line);
 if (id === 41 && answer) {
  if (answer.action !== 'accept' || answer.content.verification !== 'tests' || answer.content.score !== 10) process.exit(3);
  setTimeout(() => {
   send({method:'session/update',params:{sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'fixture confirmed'},_meta:{'cognition.ai/eventId':'fixture-result'}}}});
   send({id:promptId,result:{stopReason:'end_turn',_meta:{'cognition.ai/userMessageId':promptId}}});
  }, 800);
  return;
 }
 if (method === 'session/prompt') {
  promptId=id;
  send({method:'elicitation/create',id:41,params:{sessionId,message:'Verify?',requestedSchema:{type:'object',required:['verification','score'],properties:{verification:{type:'string',minLength:5,pattern:'^[a-z]+$'},score:{type:'integer',minimum:0,maximum:10}}}}});
  return;
 }
 if (!method) return;
 let result = {};
 if (method === 'initialize') result = { protocolVersion:1, agentInfo:{name:'affogato',version:'3000.16.16'}, agentCapabilities:{loadSession:true,sessionCapabilities:{list:{},close:{}}} };
 if (method === 'session/list') result = { sessions:[{sessionId:'batch1-probe',cwd:process.env.HOME+'/project',title:'Batch 1 fixture'}] };
 send({id,result});
});
`, { mode: 0o700 });
const children = [];
const logs = {};
function launch(key, command, args, options = {}) {
  const cp = spawn(command, args, { cwd: root, stdio: ['ignore','pipe','pipe'], ...options });
  children.push(cp);
  logs[key] = '';
  for (const stream of [cp.stdout, cp.stderr]) stream.on('data', chunk => { logs[key] = (logs[key] + chunk).slice(-15000); });
  return cp;
}
let browser;
try {
  const dead = 'http://127.0.0.1:1';
  const env = { ...process.env, HOST: '127.0.0.1', PORT: String(port), RA_MCP_PUBLIC_URL: origin,
    RA_SETTINGS_BROWSER_FIXTURE: '1', CODEX_BIN: path.join(home, 'absent-codex'),
    RA_CURSOR_BIN: path.join(home, 'absent-grok'), RA_CLAUDE_BIN: path.join(home, 'absent-claude'),
    RA_AGY_BIN: path.join(home, 'absent-agy'), RA_MCP_TEST_ROOT: home, RA_DEVIN_BIN: fakeDevin, OPENCODE_URL: dead };
  launch('relay', node, ['--import', './test/regression/fixtures/settings-menu.mjs', 'server/daemon.mjs'], { env });
  await waitFor(async () => (await fetch(origin + '/url.json')).ok && /本地入口/.test(logs.relay));
  const mcp = async (side, action, params) => {
    const r = await fetch(origin + '/mcp', { method: 'POST',
      headers: { Authorization: 'Bearer ' + access, Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ra_' + side, arguments: { action, params } } }) });
    const j = await r.json();
    if (!r.ok || !j.result || j.result.isError && !(action === 'approve_task' && toolPayload(j.result)?.result?.approval_response?.state === 'UNCONFIRMED')) throw Error(action + ': ' + JSON.stringify(j.error || j.result));
    return JSON.parse(j.result.content[0].text);
  };
  const caps = await mcp('read','list_app_capabilities',{app:'devin',view:'detail',include_sessions:true});
  const cap = caps.apps ? caps.apps.devin : caps.app === 'devin' ? caps : caps;
  assert.equal(cap.actions?.send?.available, true, 'Devin ACP send available');
  assert.deepEqual(Object.keys(cap.transports), ['devin:acp']);
  assert(cap.sessions.some(row => row.transport === 'devin:acp' && row.thread_id.endsWith('/batch1-probe')));
  console.log('PASS MCP /mcp Devin catalog: backend ready, Desktop absent, session belongs to devin:acp');
  const submitted = await mcp('control','submit_task',{ app:'devin', window_id:'backend', thread_id:'acp/devin-cli/batch1-probe',
    project_path:path.dirname(file), prompt:'isolated ACP elicitation probe', client_request_id:'batch1-live-elicitation' });
  assert(submitted.task_id, JSON.stringify(submitted));
  const taskId = submitted.task_id;
  const waiting = await waitFor(async () => {
    const row = await mcp('read','get_task',{ task_id:taskId });
    return row.state === 'WAITING' && row.pending?.kind === 'question' && row;
  });
  for (const [request, answers_json] of [['invalid-length','[["a"],["5"]]'], ['invalid-pattern','[["TESTS"],["5"]]'], ['invalid-bound','[["tests"],["99"]]']]) {
    await assert.rejects(mcp('control','approve_task',{task_id:taskId,kind:'question',request_id:waiting.pending.id,
      decision:'once',answers_json,client_request_id:request}),/invalid_question_answers/);
  }
  const answer = await mcp('control','approve_task',{ task_id:taskId, kind:'question', request_id:waiting.pending.id,
    decision:'once', answers_json:'[["tests"],["10"]]', client_request_id:'batch1-live-answer' });
  assert.equal(answer.result?.approval_response?.state,'UNCONFIRMED',JSON.stringify(answer));
  const terminal = await waitFor(async () => {
    const row = await mcp('read','get_task',{ task_id:taskId });
    return row.state === 'COMPLETED' && row;
  });
  assert.equal(terminal.approval_response?.state, 'CONFIRMED', JSON.stringify(terminal));
  console.log(JSON.stringify({ case:'MCP ACP question', pass:true, taskId, operationId:answer.id, requestId:waiting.pending.id,
    rpcRequestId:waiting.pending.native.rpcRequestId, nativeSession:waiting.pending.native.nativeSessionId,
    lifecycle:[waiting.state,answer.result.approval_response.state,terminal.approval_response.state,terminal.state] }));

  const big = await mcp('read','grep_files',{ path:'project', pattern:'needle-in-tail', glob:'big.txt' });
  assert.equal(big.complete,true);
  assert.equal(big.matches[0].line,2);
  console.log('PASS MCP /mcp grep: match after 300000 UTF-8 bytes, complete=true');
  const pairing = launch('pair', node, ['cli/devices.mjs', 'pair', '--headless', '--once'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const pairLink = await waitFor(() => logs.pair.split('\n').find(line => line.startsWith(origin + '/#enroll=')));
  const profile = path.join(home, 'browser');
  launch('chrome','/opt/google/chrome/chrome',['--headless','--disable-gpu','--no-sandbox','--disable-background-networking',
    '--disable-component-update','--disable-sync','--no-first-run','--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1',
    ...browserDebugFlags(0),'--user-data-dir='+profile,'--window-size=1240,900',pairLink]);
  const debugPort = await waitFor(async () => Number((await fs.readFile(path.join(profile,'DevToolsActivePort'),'utf8')).split('\n')[0]));
  const target = await waitFor(async () => (await (await fetch('http://127.0.0.1:'+debugPort+'/json/list')).json()).find(t => t.type==='page' && t.url.startsWith(origin)));
  const { Browser } = await load('scripts/browser-tests/browser.mjs');
  browser = await Browser.connect(debugPort, target.id, home, 20000);
  try { await browser.wait(`typeof APP_VERSION !== 'undefined' && APP_VERSION === ${JSON.stringify(version)}`, version, 5000); }
  catch (error) {
    console.log('browser pre-pair diagnosis:', await browser.read("JSON.stringify([location.origin,document.title,document.readyState,typeof APP_VERSION])"));
    throw error;
  }
  await waitFor(() => /核对后允许连接\?/.test(logs.pair));
  pairing.stdin.write('y\n');
  const paired = "typeof currentComputer === 'function' && !!currentComputer()?.device && typeof pending !== 'undefined' && !pending";
  try { await browser.wait(paired, 'paired', 8000); }
  catch (error) {
    console.log('pair UI diagnosis:', await browser.read("JSON.stringify([document.readyState, typeof currentComputer, typeof pending])"));
    throw error;
  }
  if (await browser.read("document.getElementById('gate').classList.contains('open')")) {
    await browser.cdp.send('Page.navigate', { url: origin + '/' });
    await browser.wait("typeof currentComputer === 'function' && !!currentComputer()?.device && !document.getElementById('gate').classList.contains('open')",'saved pairing reconnect');
  }
  await browser.wait(`typeof openFile === 'function' && typeof APP_VERSION !== 'undefined' && APP_VERSION === ${JSON.stringify(version)}`,'file controls loaded');
  await browser.read(`void openComputerSocket(currentComputer(), ${JSON.stringify(origin)})`);
  try { await browser.wait("linkForComputerKey(currentComputer().key)?.authed === true",'signed PWA socket',8000); }
  catch (error) {
    console.log('socket diagnosis:', await browser.read("(()=>{const c=currentComputer(), l=linkForComputerKey(c.key);return {paired:!!c.device, phase:l?.phase, error:l?.error, failure:l?.failure?.stage, ready:l?.socket?.readyState}})()"));
    throw error;
  }
  await browser.read(`void openFile(${JSON.stringify(file)}, '', false, currentComputer())`);
  await browser.wait("!!viewing?.sha256 && !!document.querySelector('#vBody .code[data-complete]')",'file preview');
  await browser.click('#vEdit');
  await browser.fill('#vEditBox','unsaved browser draft');
  const original = await mcp('read','read_file',{path:'project/edit.txt'});
  const replaced = await mcp('control','save_file',{path:'project/edit.txt',content:'new from MCP\n',expected_sha256:original.sha256,client_request_id:'batch1-live-mcp-replace'});
  assert.equal(replaced.state,'SUCCEEDED');
  await browser.click('#vEdit');
  try { await browser.wait("!!document.querySelector('#vStatus.err button')",'version conflict',6000); }
  catch (error) {
    console.log('editor diagnosis:', await browser.read("JSON.stringify({status:document.querySelector('#vStatus')?.textContent, editing, saving:!!saving, socket:viewing?.source?.link()?.socket?.readyState, visible:!!document.querySelector('#vEditBox'), version:viewing?.sha256})"));
    throw error;
  }
  assert.equal(await browser.read("document.getElementById('vEditBox').value"), 'unsaved browser draft');
  assert.equal(await fs.readFile(file,'utf8'),'new from MCP\n');
  await browser.cdp.send('Page.captureScreenshot',{format:'png'}).then(result => fs.writeFile(process.argv[3], Buffer.from(result.data, 'base64')));
  console.log(JSON.stringify({ case: 'paired PWA file conflict', pass: true, appVersion: version,
    operationId: replaced.id, originalSha256: original.sha256, replacementSha256: replaced.result.sha256, preservedDraft: true }));
  await browser.wait("linkForComputerKey(currentComputer().key).socket.settingsContract === 1", 'settings contract');
  async function selectMenu(mode, refreshError = false) {
    const observed = new Promise(resolve => {
      browser.cdp.on('Network.webSocketFrameReceived', event => {
        let packet;
        try { packet = JSON.parse(event.response.payloadData); } catch { return; }
        if (packet.t === 'pong' && packet.settingsFixture && packet.sel.endsWith('|' + mode)) resolve(packet.sel);
      });
    });
    await browser.read(`(() => {
      const link = linkForComputerKey(currentComputer().key);
      ws = link.socket; authed = true; windowReady = true; currentApp = 'devin'; mode = 'chat';
      selectedConversation.navigation = null;
      link.receive = m => receiveForegroundEvent(link, m);
      link.socket.sendCommand({t:'refresh', fixtureMenu:${JSON.stringify(mode)}, refreshError:${refreshError}});
    })()`);
    const sel = await Promise.race([observed, new Promise((_, reject) => setTimeout(() => reject(Error('missing fixture binding')), 3500))]);
    await browser.read(`viewSel = ${JSON.stringify(sel)}; selectedConversation.serial++; closeSheet(); requestMenu('model', '读取模型列表…');`);
    await browser.wait("!!document.querySelector('#sheet [data-fusion=lead]') && !$('sheet').hasAttribute('aria-busy')", 'fixture model picker');
  }
  for (const variant of ['native', 'legacy']) {
    await selectMenu(variant);
    for (const [part, label] of [['lead','Lead B'], ['effort','High'], ['sidekick','Sidekick B']]) {
      await browser.click(`#sheet [data-fusion="${part}"]`);
      await browser.wait(`!!document.querySelector('[data-fusion-pick="${part}"][data-label="${label}"]')`, variant + ' ' + part);
      await browser.click(`#sheet [data-fusion-pick="${part}"][data-label="${label}"]`);
      await browser.wait(`document.querySelector('[data-fusion="${part}"] .sub')?.textContent === ${JSON.stringify(label)}`, variant + ' confirmed refresh');
    }
    console.log(JSON.stringify({ case: 'signed WS to production Fusion picker and back', variant, parts: ['lead','effort','sidekick'], pass: true }));
  }
  await selectMenu('failure');
  await browser.click('#sheet [data-fusion="sidekick"]');
  try {
    await browser.wait("!!document.querySelector('#sheet [role=alert]') && !$('sheet').hasAttribute('aria-busy')", 'scoped error ends loading', 4000);
  } catch (error) {
    console.log('sheet diagnostics:', await browser.read("JSON.stringify([$ ('sheet').textContent, menuSheetKind, sheetEpoch, activeSettingsRequest?.epoch])"));
    throw error;
  }
  await selectMenu('native', true);
  await browser.click('#sheet [data-fusion="lead"]');
  await browser.wait(`!!document.querySelector('[data-fusion-pick=lead][data-label="Lead B"]')`, 'lead for failure refresh');
  await browser.click('#sheet [data-fusion-pick=lead][data-label="Lead B"]');
  await browser.wait("document.querySelector('#sheet [role=alert]')?.textContent.includes('fixture refresh failed')", 'independent refresh failure');
  await browser.read("requestMenu('model', '读取模型列表…')");
  await browser.wait("document.querySelector('[data-fusion=lead] .sub')?.textContent === 'Lead B'", 'native mutation still applied');
  console.log(JSON.stringify({ case: 'scoped read error and failed refresh after successful mutation', pass: true }));

  await selectMenu('native');
  await browser.read(`(() => {
    document.querySelector('[data-fusion=lead]').click();
    closeSheet(); openSheet('settings-fixture', '<h3>Replacement surface</h3>');
  })()`);
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.equal(await browser.read("document.querySelector('#sheet h3').textContent"), 'Replacement surface');
  console.log(JSON.stringify({ case: 'late signed WS reply cannot replace a reopened sheet', pass: true }));

  const { receiveAcpElicitation, acpQuestionCards } = await load('server/drivers/shared/acp-elicitation.mjs');
  const client = { generation: 1 }, questionTurn = { client, requestId: 'fixture-turn', pending: new Map(),
    binding: { threadId: 'fixture-thread' } };
  receiveAcpElicitation(client, { id: 42, method: 'elicitation/create', params: { sessionId: 'fixture-thread',
    message: 'Greeting\nMore native context', requestedSchema: { type: 'object', required: ['note', 'tags'], properties: {
      choice: { type: 'string', title: 'Choice', oneOf: [{ const: 'a', title: 'Alpha', description: 'Primary' }, { const: 'b', title: 'Beta' }] },
      note: { type: 'string', title: 'Note', minLength: 4 },
      tags: { type: 'array', title: 'Tags', minItems: 1, items: { enum: ['one', 'two'], enumNames: ['One', 'Two'] } },
    } } } }, () => questionTurn, () => {});
  const question = acpQuestionCards(questionTurn, 'devin').requests[0];
  const mirrors = await browser.read(`(() => {
    closeSheet();
    // Mount the production Fusion main-card and detail-card renderers side by side.
    const run = {id:'browser-run', computer:currentComputer().id};
    const question = ${JSON.stringify(question)};
    const attempt = {id:'attempt',attemptId:'attempt',bindingId:'binding',native:{threadId:'fixture-thread',turnId:'fixture-turn'},
      app:'devin',requests:[question], items:[{btnItem:'permission:fixture',title:'Approval',buttons:[{label:'Allow',n:0}]}]};
    const testRoot = document.createElement('div');
    testRoot.style.cssText = 'position:fixed;inset:8px;z-index:9999;overflow:auto;background:var(--bg);display:grid;gap:12px;grid-template-columns:1fr 1fr';
    const main = document.createElement('section'), detail = document.createElement('section');
    testRoot.append(main,detail); document.body.append(testRoot);
    const input = (root, value) => root.querySelector('[value="'+value+'"]');
    const note = root => root.querySelector('[data-field="1"] [data-question-value]');
    main.append(fusionNativeNode(run, attempt));
    main.querySelector('.fusion-native-details').open = true;
    input(main,'a').click();
    note(main).value = 'draft 🙂'; note(main).dispatchEvent(new Event('input',{bubbles:true}));
    input(main,'one').click();
    fusionNativeNode(run, attempt, detail);
    if (!input(main,'a').checked || !input(detail,'a').checked) throw Error('mirror mount lost choice A');
    if (input(main,'a').name === input(detail,'a').name) throw Error('mirrors share a browser radio group');
    input(detail,'b').click();
    for (const root of [main,detail]) {
      if (!input(root,'b').checked || input(root,'a').checked) throw Error('mirrored B not selected');
    }
    input(main,'a').click();
    if (!input(detail,'a').checked) throw Error('choice from main did not sync');
    input(detail,'b').click(); input(detail,'two').click();
    note(detail).focus(); note(detail).setSelectionRange(1,4,'backward');
    const refreshed = {...attempt,goal:'refreshed'};
    fusionNativeNode(run, refreshed, detail);
    const focus = document.activeElement === note(detail) && note(detail).selectionStart === 1 && note(detail).selectionEnd === 4
      && note(detail).selectionDirection === 'backward';
    main.querySelector('.fusion-native-details').open = false;
    main.querySelector('.fusion-native-details').open = true;
    detail.replaceChildren(); fusionNativeNode(run, refreshed, detail);
    const fields = [];
    const submit = sendFusion;
    sendFusion = (computer, message) => {
      fields.push(message.action.fields);
      fusionPending.set(message.requestId,{ computer }); return true;
    };
    fusionBoards.set(fusionStateKey(run.computer,run.id), {...run,nativeInteractions:[refreshed]});
    const optional = main.querySelector('[data-field="0"] [data-question-option][value=""]');
    optional.click();
    if (!detail.querySelector('[data-field="0"] [data-question-option][value=""]').checked || input(detail,'b').checked)
      throw Error('optional choice could not be cleared across mirrors');
    input(detail,'b').click();
    for (const root of [main,detail]) {
      root.querySelector('[data-fusion-native="codexRequest"][data-n="0"]').click();
      const [id,pending] = Array.from(fusionPending).find(([, row]) => row.nativeKey);
      settleFusionNative(pending,{ok:false,message:'请修正测试答案'});
      fusionPending.delete(id);
    }
    sendFusion = submit;
    if (!note(detail).value.includes('draft') || !detail.querySelector('[data-native-status][data-status=error]'))
      throw Error('validation feedback or draft lost');
    const approval = !!detail.querySelector('[data-fusion-native="button"]');
    fusionNativeNode(run,{...attempt,requests:[{...question,id:'new-browser-request'}]},detail);
    return {focus,fields,approval,newNote:note(detail).value,newRadio:input(detail,'a').checked || input(detail,'b').checked};
  })()`);
  const expected = [{n:0,value:'b'},{n:1,value:'draft 🙂'},{n:2,value:['one','two']}];
  assert.deepEqual(mirrors, {focus:true,fields:[expected,expected],approval:true,newNote:'',newRadio:false});
  console.log(JSON.stringify({ case: 'Chrome main/detail mirrored field identity, validation feedback, focus and both submit paths', pass: true, ...mirrors }));

  const { rpcQuestionActions, rpcQuestionFields } = await load('server/drivers/codex/app-server/questions.mjs');
  const rpcQuestions = [{ id: 'scope', question: '中文草稿', isOther: true,
    options: [{ label: 'Alpha', value: 'a', description: 'Explanation' }, { label: 'Beta', value: 'b' }] }];
  const rpcCard = { id: 'async:browser-composer', clientRequestId: 'browser-question-stable', kind: 'question', submitOnly: true,
    text: rpcQuestions[0].question, fields: rpcQuestionFields(rpcQuestions), buttons: rpcQuestionActions(rpcQuestions) };
  const composer = await browser.read(`(() => {
    document.querySelector('.fusion-native-card')?.closest('[style*="position: fixed"]')?.remove();
    const request = ${JSON.stringify(rpcCard)};
    const prior = send, packets = [];
    send = packet => { if (packet.t === 'codexRequest') packets.push(packet); return true; };
    try {
      viewSel = 'codex|backend|browser-composer';
      currentApp = 'codex'; mode = 'chat'; authed = true; windowReady = true; chatStale = false;
      selectedConversation.navigation = null;
      lastChat = { thread: 'browser-composer', questions: { codex: true, src: 'codex', requests: [request] } };
      restoreDraft();
      text.value = 'ordinary message'; saveDraft();
      renderQuestions(chatQuestionState(lastChat, false, 'codex'));
      const card = $('qnBar').querySelector('[data-native-card]');
      const custom = card.querySelector('[data-question-custom]');
      const role = () => [...card.querySelectorAll('.qnAct button')].map(button => button.dataset.questionRole).sort().join(',');
      if (role() !== 'skip,submit' || card.querySelectorAll('legend').length !== 1 || card.querySelector('.qnQ'))
        throw Error('duplicate question or non-action in footer');
      const input = (node, value) => { node.value = value; node.dispatchEvent(new Event('input', { bubbles: true })); };
      const event = type => new CompositionEvent(type, { bubbles: true });
      const enter = node => node.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      input(custom, '问卡草稿');
      card.querySelector('[data-question-compose]').click();
      if (text.value !== '问卡草稿') throw Error('Composer did not restore native card draft');
      text.dispatchEvent(event('compositionstart'));
      input(text, '中文回答');
      enter(text);
      if (packets.length || custom.value !== text.value) throw Error('IME submitted or lost mirrored input');
      text.dispatchEvent(event('compositionend'));
      if (packets.length) throw Error('compositionend submitted the answer');
      const answer = { submit: card.querySelector('[data-question-role="submit"]').dataset.action,
        draft: custom.value, ordinary: '' };
      card.querySelector('[data-question-compose]').click();
      answer.ordinary = text.value;
      custom.dispatchEvent(event('compositionstart'));
      enter(custom);
      if (packets.length) throw Error('question card submitted during composition');
      custom.dispatchEvent(event('compositionend'));
      return answer;
    } finally { send = prior; }
  })()`);
  assert.deepEqual(composer, { submit: '3', draft: '中文回答', ordinary: 'ordinary message' });
  const composerAnswer = await browser.read(`(() => {
    const card = $('qnBar').querySelector('[data-native-card]'), prior = send, packets = [];
    send = packet => { if (packet.t === 'codexRequest') packets.push(packet); return true; };
    try {
      card.querySelector('[data-question-compose]').click();
      text.dispatchEvent(new KeyboardEvent('keydown', {key:'Enter', bubbles:true, cancelable:true}));
      const [packet] = packets;
      if (!packet || packets.length !== 1 || !card.querySelector('[data-native-controls]').disabled || !$('send').disabled)
        throw Error('valid Enter did not submit and lock both surfaces');
      finishQuestion({ requestId: packet.requestId, unknown: true });
      if (!card.querySelector('[data-native-controls]').disabled || !$('send').disabled) throw Error('UNKNOWN was unlocked');
      return { requestId: packet.requestId, n: packet.n, fields: packet.fields };
    } finally { send = prior; }
  })()`);
  assert.deepEqual(composerAnswer, { requestId: "browser-question-stable", n: 3, fields: [{ n: 0, value: '中文回答' }] });
  console.log(JSON.stringify({ case: 'PWA and Composer reuse native JSON fields, draft, IME, Enter and UNKNOWN', pass: true, ...composerAnswer }));

  const { claudeUsageWindows } = await load('server/drivers/claude/quota.mjs');
  const { normalizeQuota } = await load('server/agent/quota.mjs');
  const at = Date.now();
  const account = { source: 'claude-sdk/get_usage', provider: 'anthropic', account: 'fixture-a',
    entitlement: 'max', accountScope: 'machine' };
  const sample = (utilization, scope = account, expiresAt = at + 30_000) => normalizeQuota({ ...claudeUsageWindows({
    rate_limits_available: true, subscription_type: 'max',
    rate_limits: { five_hour: { utilization, resets_at: null } },
  }), observedAt: at, expiresAt }, scope);
  const old = sample(13), latest = sample(29.875);
  const switched = sample(0, { ...account, account: 'fixture-b' });
  const expired = sample(70, { ...account, account: 'fixture-b' }, at - 1);
  const quota = await browser.read(`(() => {
    const computer = currentComputer().id;
    const run = { id: 'quota-fixture', computer };
    const key = quotaKey(computer, viewSel);
    const binding = 'quota-fixture-binding';
    const fusionKey = fusionQuotaScope(computer, run.id, binding);
    const remember = (key, accountQuota) => rememberQuota(key, { accountQuota }, ws);
    const pwa = accountQuota => renderQuota({ accountQuota, automatic: true }, ws);
    const overview = () => ovUsageHtml('quota-fixture', key);
    const fusion = () => fusionQuotaHtml(run, binding);
    const all = value => [$('quotaMeters').innerHTML, overview(), fusion()].every(html => html.includes(value));
    const snapshots = ${JSON.stringify({ old, latest, switched, expired })};
    pwa(snapshots.latest);
    remember(fusionKey, snapshots.latest);
    const oldDiscarded = !remember(key, snapshots.old) && !remember(fusionKey, snapshots.old);
    const accurate = all('70.125%');
    pwa(snapshots.switched);
    const isolation = !cachedQuotaSnapshot(fusionKey) && overview().includes('100%');
    remember(fusionKey, snapshots.switched);
    pwa(snapshots.expired);
    const expiry = all('额度已过期') && !overview().includes('30%') && !fusion().includes('30%');
    const legacy = 'quota-fixture-legacy';
    rememberQuota(legacy, { quota: [], bars: [{ label: 'original bar', pct: false }] }, ws);
    const legacyOnly = quotaMetersHtml(cachedQuotaSnapshot(legacy));
    return { oldDiscarded, accurate, isolation, expiry, legacyBar: legacyOnly.includes('original bar') && !legacyOnly.includes('0%') };
  })()`);
  assert.deepEqual(quota, { oldDiscarded: true, accurate: true, isolation: true, expiry: true, legacyBar: true });
  console.log(JSON.stringify({ case: 'Chrome quota projection across PWA, Overview and Fusion', pass: true, ...quota }));

  if (pairing.exitCode === null) await once(pairing,'exit');
} catch (error) {
  // Do not print pair or OAuth secrets.
  console.error(error.stack);
  console.error('relay:', logs.relay);
  console.error('chrome:', (logs.chrome || '').slice(-850));
  process.exitCode=1;
} finally {
  browser?.cdp.close();
  await Promise.all(children.map(async child => {
    if (child.exitCode !== null || child.signalCode) return;
    const ended=once(child,'exit');
    child.kill();
    await Promise.race([ended,new Promise(resolve=>setTimeout(resolve,1500))]);
    if (child.exitCode===null && !child.signalCode) child.kill('SIGKILL');
  }));
}
