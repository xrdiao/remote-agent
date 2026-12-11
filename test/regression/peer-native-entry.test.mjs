import assert from 'node:assert/strict';
import { createHash, generateKeyPair, randomUUID, sign } from 'node:crypto';
import fs from 'node:fs';
import { createServer, request } from 'node:http';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { computerId, DATA_DIR } from '../../lib/auth.mjs';
import { handleApi } from '../../server/http/api.mjs';
import { scopedClaudeOptions } from '../../server/drivers/claude/task-scope.mjs';
import { checkScopedApproval, installTaskScope } from '../../server/drivers/opencode/task-scope.mjs';

test('signed historical Peer grants cannot reach the Relay execution routes', async t => {
  assert(path.basename(os.homedir()).startsWith('.test-'));
  const root = fs.mkdtempSync(path.join(os.homedir(), 'archived-workspace-'));
  const filename = path.join(root, 'private.txt');
  fs.writeFileSync(filename, 'historical fixture');
  const { privateKey, publicKey } = await promisify(generateKeyPair)('ed25519');
  const targetKeys = await promisify(generateKeyPair)('ed25519');
  const der = publicKey.export({ type: 'spki', format: 'der' });
  const target = computerId(), source = 'aaaaaaaaaaaaaaaa', grant = randomUUID();
  const preset = randomUUID(), presetFile = path.join(root, 'preset-executed');
  const archivedKey = der.toString('base64url');
  const fingerprint = key => 'SHA256:' + createHash('sha256').update(key.export({ type: 'spki', format: 'der' })).digest('base64url');
  const historical = new Map([
    ['peer-workspace-grants.json', JSON.stringify([{ id: grant, source, root, publicKey: archivedKey }])],
    ['peer-workspace-trust/' + source + '.json', JSON.stringify(fingerprint(publicKey))],
    ['peer-key.pem', targetKeys.privateKey.export({ type: 'pkcs8', format: 'pem' })],
    ['peer-grants.json', JSON.stringify([{ id: preset, source, task: 'fixture', publicKey: archivedKey }])],
    ['peer.json', JSON.stringify({ tasks: { fixture: { name: 'historical preset', cwd: root, argv: ['/usr/bin/touch', presetFile] } } })],
  ]);
  for (const [name, content] of historical) {
    const file = path.join(DATA_DIR, name);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, content, { mode: 0o600 });
  }
  const workspace = (action, args) => [grant, randomUUID(), fingerprint(targetKeys.publicKey), action, args];
  const server = createServer((req, res) => handleApi(req, res, req.url));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  for (const [route, domain, args] of [
    ['/api/peer-workspace','ra-peer-workspace-v2',workspace('read-file',{ path:'private.txt' })],
    ['/api/peer-workspace','ra-peer-workspace-v2',workspace('save-file',{ path:'private.txt', text:'replaced' })],
    ['/api/peer-task','ra-peer-task-v1',['start', Date.now() + '-' + randomUUID(), 'fixture', preset]],
    ['/api/ra-core/invoke','ra-peer-workspace-v2',workspace('read-file',{ path:'private.txt' })],
  ]) {
    const payload=JSON.stringify([domain,source,target,Date.now(),...args]);
    const body=JSON.stringify({ payload, signature: sign(null,Buffer.from(payload),privateKey).toString('base64url') });
    const result=await new Promise((resolve,reject)=>{
      const req=request({ hostname:'127.0.0.1',port:server.address().port,path:route,method:'POST',
        headers:{'content-type':'application/json','content-length':Buffer.byteLength(body)} },res=>{
        const chunks=[];
        res.on('data',chunk=>chunks.push(chunk));
        res.on('end',()=>resolve({ code:res.statusCode,text:Buffer.concat(chunks).toString() }));
      });
      req.on('error',reject);
      req.end(body);
    });
    assert([401,403,404,405].includes(result.code), JSON.stringify(result));
    assert(!result.text.includes('historical fixture'));
  }
  assert.equal(fs.readFileSync(filename,'utf8'),'historical fixture');
  assert.equal(fs.existsSync(presetFile), false);
  for (const [name, content] of historical) assert.equal(fs.readFileSync(path.join(DATA_DIR, name), 'utf8'), content);
});

test('Core scoped drivers enforce paths and preserve explicit native approval', async () => {
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(),'driver-scope-')));
  fs.writeFileSync(path.join(root,'allowed.txt'),'original');
  fs.symlinkSync(path.join(root,'allowed.txt'),path.join(root,'shortcut'));
  const binding={ projectPath:root, threadId:'native-scope' };
  let permission;
  const driver={ runtime:{ async readProject(){return { worktree:root };} },
    settings:{ async setPermissionRules(_binding,rules){permission=rules;} },
    session:{ async readSession(){return { id:binding.threadId,permission };} },
  };
  const scope={ access:'write', paths:['allowed.txt'] };
  await installTaskScope(driver,binding,scope,{});
  assert.deepEqual(permission[0],{ permission:'*',pattern:'*',action:'deny' });
  assert(permission.some(rule=>rule.permission==='edit'&&rule.action==='ask'));
  await checkScopedApproval(driver,binding,scope,{permission:'edit',patterns:['allowed.txt']},{});
  for(const value of ['outside.txt','shortcut','../outside.txt','*.txt'])
    await assert.rejects(checkScopedApproval(driver,binding,scope,{permission:'edit',patterns:[value]},{}),/native_task_scope_unconfirmed/);
  await installTaskScope(driver,binding,{ access:'read', paths:['.'] },{});
  assert(permission.some(rule => rule.permission === 'read' && rule.pattern === root + '/*'));
  assert(permission.every(rule => !(rule.pattern === '*' && rule.permission === 'read') && rule.permission !== 'edit'));
  const options=scopedClaudeOptions({cwd:root},scope);
  const hook=options.hooks.PreToolUse[0].hooks[0];
  assert.deepEqual(options.tools,['Read','AskUserQuestion','Edit','Write']);
  assert.equal((await hook({tool_name:'Write',tool_input:{file_path:'allowed.txt'}})).hookSpecificOutput.permissionDecision,'ask');
  for(const [tool_name,file_path] of [['Bash','allowed.txt'],['Write','outside.txt'],['Read','shortcut']])
    assert.equal((await hook({tool_name,tool_input:{file_path}})).hookSpecificOutput.permissionDecision,'deny');
});
