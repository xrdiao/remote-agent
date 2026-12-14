import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import {spawn,spawnSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {createInterface} from 'node:readline/promises';
import {setTimeout as sleep} from 'node:timers/promises';
const root=path.join(os.homedir(),'.ra-trial'), data=path.join(root,'data'), here=process.cwd();
const win=process.platform==='win32', ext=win?'.exe':'';
const read=file=>JSON.parse(fs.readFileSync(file,'utf8'));
const state=path.join(root,'settings.json'), current=path.join(root,'current');
const {build}=read('version.json'), folder=path.join(root,'versions',build);
if(!/^v[0-9]+(?:[.][0-9]+){2,3}$/.test(build))throw Error('版本格式异常');
const [action='open',...args]=process.argv.slice(2);
process.umask(0o077);
for(const name of Object.keys(process.env))if(/^(RD_|RA_|CR_|NODE_OPTIONS|NODE_PATH|ELECTRON_RUN_AS_NODE|GH_TOKEN|GITHUB_TOKEN)/i.test(name)&&!/^RA_(CLAUDE|AGY|CURSOR|DEVIN)_BIN$/.test(name))delete process.env[name];
process.env.PATH=path.join(here,'bin')+path.delimiter+process.env.PATH;
const options=['--experimental-vm-modules','--no-lazy','--no-flush-bytecode','--no-warnings'];
function atomic(file,value){
  const tmp=file+'.'+randomUUID();
  fs.writeFileSync(tmp,value,{mode:0o600});
  fs.renameSync(tmp,file);
}
function verify(location) {
  const files=read(path.join(location,'checksums.json'));
  for(const [name,hash] of files){
    if(name.includes('\\')||name.includes(':')||name.split('/').some(x=>!x||x==='.'||x==='..'))throw Error('清单路径异常');
    const file=path.join(location,name);
    if(!fs.lstatSync(file).isFile()||createHash('sha256').update(fs.readFileSync(file)).digest('hex')!==hash)throw Error('校验失败 '+name);
  }
  return files;
}
function run(where,command){
  const child=spawnSync(path.join(where,'bin/node'+ext),[...options,'cli/launch.mjs',command,...args],{cwd:where,stdio:'inherit'});
  if(child.error)throw child.error;
  process.exit(child.status??1);
}
function install(){
  const prev=fs.existsSync(current)?fs.readFileSync(current,'utf8'):'';
  if(prev&&build.localeCompare(prev,'en',{numeric:true})<0)throw Error('当前版本更新，请使用已安装的启动入口 '+root);
  if(!fs.existsSync(folder)){
    const files=verify(here);
    fs.mkdirSync(path.dirname(folder),{recursive:true});
    const tmp=fs.mkdtempSync(path.join(root,'versions','.install-'));
    try{
      for(const name of [...files.map(x=>x[0]),'checksums.json']){
        fs.mkdirSync(path.dirname(path.join(tmp,name)),{recursive:true});
        fs.copyFileSync(name,path.join(tmp,name));
      }
      verify(tmp);
      fs.renameSync(tmp,folder);
    }finally{fs.rmSync(tmp,{recursive:true,force:true});}
  }else verify(folder);
  const entry=win?'RD.cmd':'RD.sh';
  atomic(path.join(root,entry),win?'@echo off\r\ncall "%~dp0versions\\'+build+'\\RD.cmd" %*\r\n':
    '#!/bin/sh\nexec sh "$(dirname "$0")/versions/'+build+'/RD.sh" "$@"\n');
  fs.chmodSync(path.join(root,entry),0o700);
  // Existing shortcuts should follow the selected version after the rename.
  const old=path.join(root,win?'RA.cmd':'RA.sh');
  if(fs.existsSync(old)){
    atomic(old,fs.readFileSync(path.join(root,entry)));
    fs.chmodSync(old,0o700);
  }
  atomic(current,build);
  console.log('已安装 RallyDeck (RD)',build,path.join(root,entry));
}
function settings(input){
  const {port,url,workspace}=input;
  if(!Number.isInteger(port)||port<1024||port>65535||port===3939)throw Error('请选择 1024–65535 之间的独立端口，避开 3939');
  if(url!=='quick'&&url!=='local'&&(new URL(url).protocol!=='https:'||new URL(url).origin!==url))throw Error('只填写 HTTPS 源地址，不带 /mcp 或末尾斜杠');
  if(!path.isAbsolute(workspace)||!fs.statSync(workspace).isDirectory())throw Error('需要现有工作目录的绝对路径');
  return {url,port,workspace:fs.realpathSync(workspace)};
}
async function setup(){
  const project=path.join(root,'workspace');
  fs.mkdirSync(project,{recursive:true});
  const old=fs.existsSync(state)?read(state):{workspace:project,url:'quick',port:13939};
  let cfg;
  if(args.length)cfg=settings({url:args[0],workspace:args[1]||old.workspace,port:Number(args[2]||old.port)});
  else {
    const rl=createInterface({input:process.stdin,output:process.stdout});
    const ask=async(label,value)=>(await rl.question(label+' ['+value+'] ')).trim()||value;
    try{
      console.log('回车使用默认值。quick 会建立临时公网隧道，local 仅本机。');
      cfg=settings({workspace:await ask('工作目录',old.workspace),url:await ask('quick / local / 自有 HTTPS 域名',old.url),port:Number(await ask('本机端口',old.port))});
    }finally{rl.close();}
  }
  atomic(state,JSON.stringify(cfg));
}
async function tunnel(origin){
  const child=spawn(path.join(here,'bin/cloudflared'+ext),['tunnel','--no-autoupdate','--protocol','http2','--url',origin],{stdio:['ignore','ignore','pipe'],windowsHide:true});
  process.once('exit',()=>child.kill());
  let log='';
  child.stderr.on('data',chunk=>{log=(log+chunk).slice(-16384);});
  for(let i=0;i<150&&child.exitCode===null;i++){
    const url=log.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/)?.[0];
    if(url&&log.includes('Registered tunnel connection'))return url;
    await sleep(300);
  }
  child.kill();
  throw Error('临时隧道不可用。检查网络，运行 RD.cmd config 或 ./RD.sh config 改用 local 或固定 HTTPS。');
}
async function start(){
  if(!fs.existsSync(state))await setup();
  const cfg=settings(read(state)), local='http://127.0.0.1:'+cfg.port;
  const probe=net.createServer();
  await new Promise((ok,fail)=>probe.once('error',()=>fail(Error('端口占用。已启动时用 pair，或停止后用 config 更改端口'))).listen(cfg.port,'127.0.0.1',()=>probe.close(ok)));
  const conf=path.join(data,'config.json');
  const config=fs.existsSync(conf)?read(conf):{};
  config.mcp={...config.mcp,workspaceRoot:cfg.workspace};
  atomic(conf,JSON.stringify(config));
  const url=cfg.url==='quick'?await tunnel(local):cfg.url==='local'?local:cfg.url;
  Object.assign(process.env,{HOST:'127.0.0.1',PORT:String(cfg.port),RD_MCP_PUBLIC_URL:url});
  await import('../server/daemon.mjs');
  for(let i=0;i<60;i++){
    if(await fetch(local+'/url.json').then(r=>r.ok).catch(()=>false))break;
    await sleep(100);
  }
  atomic(path.join(root,'endpoint.json'),JSON.stringify({url,port:cfg.port}));
  console.log('MCP '+url+'/mcp','工作区',cfg.workspace);
  console.log('保持窗口开启。Ctrl+C 停止。另开终端运行 pair 可再次申请。');
  if(url!==local)void (async()=>{
    for(let i=0;i<18;i++){
      try{
        const r=await fetch(url+'/.well-known/oauth-authorization-server',{signal:AbortSignal.timeout(4000),redirect:'error'});
        if(r.ok&&(await r.json()).issuer===url){console.log('公网 OAuth 入口可用');return;}
      }catch{}
      await sleep(4000);
    }
    console.warn('本机未能回访公网地址。若客户端无法连接，检查 DNS、网络代理和域名转发。');
  })();
  void import('../server/core/native-apps.mjs').then(async({discoverNativeApps})=>{
    const {apps}=await discoverNativeApps('trial-local',()=>false,undefined,undefined,{view:'summary',includeSessions:false});
    console.log('原生 Agent',Object.entries(apps).map(([id,row])=>id+' '+(row.service_available===true?'已就绪':row.service_available===false?'不可用':'待确认')).join(' / '));
  }).catch(()=>console.warn('原生探测未完成，配对后使用 list_app_capabilities 查询。'));
  const {listDevices}=await import('../lib/auth.mjs');
  if(!listDevices().length||cfg.url==='quick')await pair();
}
async function pair(){
  const {url,port}=read(path.join(root,'endpoint.json'));
  const {createPairing}=await import('../lib/auth.mjs');
  const {runPairingTerminal}=await import('../lib/pairing-terminal.mjs');
  const enrollment=createPairing(url,{headless:true,relay:url});
  console.log('请在 MCP 客户端填写 '+url+'/mcp，选择 OAuth 并申请授权。有效期 3 分钟，仅批准自己发起的连接。');
  await runPairingTerminal(enrollment,port);
}
async function update(){
  const repo='xrdiao/rd-release';
  const gh=(...a)=>{
    const r=spawnSync('gh',a,{encoding:'utf8',windowsHide:true,timeout:600000});
    if(r.error||r.status!==0)throw Error('需要已登录且能读取 rd-release 的 GitHub CLI。也可手动从 Releases 下载新包。');
    return r.stdout;
  };
  const json=gh('api','repos/'+repo+'/contents/latest.json','-H','Accept: application/vnd.github.raw+json');
  const latest=JSON.parse(json);
  if(!/^v[0-9]+\.[0-9]+\.[0-9]+$/.test(latest.build))throw Error('无效版本');
  const installed=fs.existsSync(current)?fs.readFileSync(current,'utf8'):build;
  if(latest.build.localeCompare(installed,'en',{numeric:true})<=0){console.log('已是最新版本',installed);return;}
  const name='RD-'+latest.build+(win?'-windows-x64.zip':'-linux-x64.tar.gz');
  const pkg=latest.packages.find(p=>p.archive===name);
  if(!pkg)throw Error('未找到适用的平台包');
  const tmp=fs.mkdtempSync(path.join(root,'.update-'));
  try{
    console.log('下载并核验',name);
    gh('release','download',latest.build,'-R',repo,'-p',name,'-D',tmp);
    const archive=path.join(tmp,name);
    if(createHash('sha256').update(fs.readFileSync(archive)).digest('hex')!==pkg.sha256)throw Error('下载校验失败');
    const result=spawnSync('tar',['-xf',archive,'-C',tmp],{stdio:'inherit'});
    if(result.status!==0||read(path.join(tmp,'version.json')).build!==latest.build)throw Error('解压或版本校验失败');
    const installed=spawnSync(path.join(tmp,'bin/node'+ext),[...options,'cli/launch.mjs','install'],{cwd:tmp,stdio:'inherit'});
    if(installed.status!==0)throw Error('升级失败');
    console.log('已升级，请从 .ra-trial 重新启动');
  }finally{fs.rmSync(tmp,{recursive:true,force:true,maxRetries:4});}
}
fs.mkdirSync(data,{recursive:true,mode:0o700});
if(action==='verify'){verify(here);console.log('校验通过',build);}
else if(action==='install'||action==='open'&&here!==folder){install();if(action==='open')run(folder,'start');}
else if(action==='update')await update();
else if(action==='config')await setup();
else if(action==='pair')await pair();
else if(action==='devices'){process.argv.splice(2,1);await import('./devices.mjs');}
else if(action==='start'||action==='open')await start();
else throw Error('install | start | config | pair | devices | update | verify');
