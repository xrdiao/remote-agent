import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawn,execFileSync} from 'node:child_process';
import {createHash,randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {setTimeout as wait} from 'node:timers/promises';
import net from 'node:net';
import assert from 'node:assert/strict';
const win=process.platform==='win32', platform=win?'windows':'linux';
const tmp=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'ra trial ')));
const home=path.join(tmp,'user'), work=path.join(home,'project'), unpack=path.join(tmp,'package');
const root=path.join(home,'.ra-trial');
const record=JSON.parse(fs.readFileSync('_shots/out/'+platform+'.json'));
const archive=path.resolve('_shots/out',record.archive);
const env={PATH:process.env.PATH,HOME:home,USERPROFILE:home,APPDATA:path.join(home,'Roaming'),LOCALAPPDATA:path.join(home,'Local'),TEMP:tmp,TMP:tmp};
for(const key of ['SystemRoot','WINDIR','COMSPEC','PATHEXT','ProgramFiles','ProgramFiles(x86)','ProgramData'])if(process.env[key])env[key]=process.env[key];
for(const d of [work,unpack,env.APPDATA,env.LOCALAPPDATA])fs.mkdirSync(d,{recursive:true});
fs.writeFileSync(path.join(work,'trial.txt'),'trial-ok');
const probe=net.createServer().listen(0,'127.0.0.1');
await once(probe,'listening');
const port=probe.address().port, origin='http://127.0.0.1:'+port;
await new Promise(ok=>probe.close(ok));
const cmd=win?'cmd.exe':'bash', args=(...values)=>win?['/d','/c','RD.cmd',...values]:['RD.sh',...values];
const call=(cwd,...values)=>execFileSync(cmd,args(...values),{cwd,env,timeout:120000,encoding:'utf8',stdio:['ignore','pipe','inherit']});
let child,exit,output='';
async function stop(){
  if(child&&child.exitCode===null){
    if(win)execFileSync('taskkill',['/PID',String(child.pid),'/T','/F'],{stdio:'ignore'});
    else child.kill('SIGTERM');
  }
  if(exit)await exit;
}
async function start(first){
  output='';
  child=spawn(cmd,args('start'),{cwd:root,env,stdio:'pipe'});
  exit=once(child,'exit');
  for(const stream of [child.stdout,child.stderr])stream.on('data',chunk=>{output+=chunk;});
  for(let i=0;i<300;i++){
    if(output.includes(first?'3 分钟':'MCP '+origin))return;
    if(child.exitCode!==null)break;
    await wait(100);
  }
  throw Error('startup failed: '+output.slice(-1800));
}
async function request(route,body,headers={},expected=200){
  const r=await fetch(origin+route,{method:body?'POST':'GET',headers:{...(body&&{'content-type':'application/json'}),...headers},
    body:body instanceof URLSearchParams?body:JSON.stringify(body),signal:AbortSignal.timeout(20000)});
  assert.equal(r.status,expected,route+' '+r.status);
  return r;
}
async function authorize(){
  const redirect_uri='http://127.0.0.1:65530/oauth-callback';
  const {client_id}=await (await request('/oauth/register',{client_name:'Trial QA',redirect_uris:[redirect_uri]}, {},201)).json();
  const code_verifier=randomBytes(32).toString('base64url'),code_challenge=createHash('sha256').update(code_verifier).digest('base64url');
  const r=await request('/oauth/authorize?'+new URLSearchParams({client_id,redirect_uri,response_type:'code',scope:'ra:read ra:control',code_challenge,code_challenge_method:'S256',state:'trial-isolated'}));
  assert((await r.text()).includes('RallyDeck'));
  const cookie=r.headers.get('set-cookie').split(';')[0],tx=cookie.split('=')[1];
  await request('/oauth/consent',{tx},{cookie},202);
  for(let i=0;i<80&&!output.includes('[y/N]');i++)await wait(100);
  assert(output.includes('[y/N]'),'approval missing');
  child.stdin.write('y\n');
  let redirect;
  for(let i=0;i<40&&!redirect;i++){
    await wait(150);
    redirect=(await (await request('/oauth/status?tx='+encodeURIComponent(tx),undefined,{cookie})).json()).redirect;
  }
  const form=new URLSearchParams({grant_type:'authorization_code',client_id,redirect_uri,code_verifier,code:new URL(redirect).searchParams.get('code')});
  const token=await (await request('/oauth/token',form,{'content-type':'application/x-www-form-urlencoded'})).json();
  assert(token.access_token);
  return token.access_token;
}
async function read(token,action,params={}){
  if(action==='read_file'){
    const list=await request('/mcp',{jsonrpc:'2.0',id:2,method:'tools/list',params:{}},
      {authorization:'Bearer '+token,accept:'application/json, text/event-stream'});
    assert.deepEqual((await list.json()).result.tools.map(t=>t.name),['rd_read','rd_control']);
  }
  const response=await request('/mcp',{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'rd_read',arguments:{action,params}}},
    {authorization:'Bearer '+token,accept:'application/json, text/event-stream'});
  const {result}=await response.json();
  const data=result.structuredContent||JSON.parse(result.content[0].text);
  assert(!result.isError,action+': '+data.error);
  return data;
}
try{
  if(win)execFileSync('python',['-m','zipfile','-e',archive,unpack]);
  else execFileSync('tar',['-xzf',archive,'-C',unpack]);
  const webapp=JSON.parse(fs.readFileSync(path.join(unpack,'app/manifest.webmanifest')));
  assert.equal(webapp.name,'RallyDeck');
  assert.equal(webapp.short_name,'RD');
  assert(fs.readFileSync(path.join(unpack,'app/index.html'),'utf8').includes('<title>RallyDeck</title>'));
  console.log(call(unpack,'install').trim());
  call(root,'config','local',work,String(port));
  await start(true);
  const metadata=await (await request('/.well-known/oauth-authorization-server')).json();
  assert.equal(metadata.issuer,origin);
  const token=await authorize();
  assert(JSON.stringify(await read(token,'read_file',{path:'trial.txt'})).includes('trial-ok'));
  const {apps}=await read(token,'list_app_capabilities',{detail:true});
  assert(Object.keys(apps).length>=6);
  console.log('OAuth, PKCE, MCP read and discovery passed',Object.keys(apps));
  await stop();
  const version=path.join(unpack,'version.json'), checksum=path.join(unpack,'checksums.json');
  const old=JSON.parse(fs.readFileSync(version));
  old.build+='.1';
  fs.writeFileSync(version,JSON.stringify(old));
  assert.throws(()=>execFileSync(cmd,args('install'),{cwd:unpack,env,timeout:120000,stdio:'pipe'}),e=>e.stderr?.toString().includes('version.json'));
  assert.equal(fs.readFileSync(path.join(root,'current'),'utf8'),record.build);
  const checks=JSON.parse(fs.readFileSync(checksum));
  checks.find(([name])=>name==='version.json')[1]=createHash('sha256').update(fs.readFileSync(version)).digest('hex');
  fs.writeFileSync(checksum,JSON.stringify(checks));
  const legacy=path.join(root,win?'RA.cmd':'RA.sh');
  fs.writeFileSync(legacy,'legacy launcher');
  call(unpack,'install');
  assert.deepEqual(fs.readFileSync(legacy),fs.readFileSync(path.join(root,win?'RD.cmd':'RD.sh')));
  assert.equal(fs.readFileSync(path.join(root,'current'),'utf8'),old.build);
  await start(false);
  assert(JSON.stringify(await read(token,'read_file',{path:'trial.txt'})).includes('trial-ok'));
  assert(!fs.existsSync(path.join(home,'.agent-remote')));
  console.log('Corruption rejection, simulated version change, workspace, identity and token persistence passed');
}finally{
  await stop();
  fs.rmSync(tmp,{recursive:true,force:true,maxRetries:5,retryDelay:300});
}
