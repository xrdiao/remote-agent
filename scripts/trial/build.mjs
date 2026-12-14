import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFileSync as exec} from 'node:child_process';
import {expectedRustBuild} from '../../lib/rust-provenance.mjs';
const git=(...args)=>exec('git',args,{encoding:'utf8'}).trim();
const win=process.platform==='win32', ext=win?'.exe':'', os=win?'windows':'linux';
const sha=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const run=(bin,args,opts={})=>exec(bin,args,{stdio:'inherit',...opts});
const dir=path.resolve('_shots/payload'), out=path.resolve('_shots/out');
const commit=git('rev-parse','HEAD'), v=fs.readFileSync('app/js/core.js','utf8').match(/const APP_VERSION = '(v\d+)'/)[1];
const build=v+'.'+Number(process.env.GITHUB_RUN_NUMBER||0)+'.'+Number(process.env.GITHUB_RUN_ATTEMPT||1);
const base='RD-'+build+'-'+os+'-x64', archive=base+(win?'.zip':'.tar.gz');
if(process.arch!=='x64'||!['win32','linux'].includes(process.platform)||process.version!=='v22.23.3')throw Error('requires x64 Node 22.23.3');
if(git('status','--porcelain','--untracked-files=all','--','app','server','lib','cli','schemas','crates','scripts/trial','package*.json'))throw Error('clean build required');
for(const d of [dir,out]){fs.rmSync(d,{recursive:true,force:true});fs.mkdirSync(d,{recursive:true});}
const dest=name=>path.join(dir,name);
const put=(name,data,mode=0o644)=>{fs.mkdirSync(path.dirname(dest(name)),{recursive:true});fs.writeFileSync(dest(name),data,{mode});};
const copy=(src,name,mode)=>put(name,fs.readFileSync(src),mode);
const target=path.resolve('_shots/target');
const env={...process.env,CARGO_TARGET_DIR:target,CARGO_PROFILE_RELEASE_STRIP:'symbols',
  RUSTFLAGS:'--remap-path-prefix='+process.cwd()+'=/src --remap-path-prefix='+(process.env.CARGO_HOME||path.join(process.env.HOME||process.env.USERPROFILE,'.cargo'))+'=/cargo'};
run(process.execPath,['scripts/build-hub-native.mjs'],{env});
run(process.execPath,['--experimental-vm-modules','--no-lazy','--no-flush-bytecode','scripts/trial/compile.mjs',dir]);
copy('bin/ra-hub.node','bin/ra-hub.node',0o755);
if(win)run('powershell.exe',['-NoProfile','-NonInteractive','-Command',"$ErrorActionPreference='Stop'; Add-Type -Path (Resolve-Path server/integrations/ra-mcp/platform/windows-secure-files.cs).Path -ReferencedAssemblies System.Web.Extensions.dll -OutputAssembly (Join-Path $pwd '_shots/payload/bin/files.exe') -OutputType ConsoleApplication"]);
put('package.json',JSON.stringify({type:'module',name:'rallydeck-trial',version:build.slice(1)}));
put('package-lock.json',JSON.stringify({lockfileVersion:3,build:sha('package-lock.json')}));
const list=()=>fs.readdirSync(dir,{recursive:true,withFileTypes:true}).filter(e=>e.isFile()).map(e=>path.relative(dir,path.join(e.parentPath,e.name)).split(path.sep).join('/')).sort();
const files=list().filter(f=>!f.startsWith('bin/')).map(f=>[f,sha(dest(f))]);
put('ra-release.json',JSON.stringify({schema:1,commit,files})+'\n');
env.RA_CORE_RELEASE_MANIFEST_SHA256=sha(dest('ra-release.json'));
run('cargo',['build','--locked','--release','--manifest-path','crates/ra-core/Cargo.toml'],{env});
const core='bin/ra-core'+ext;
copy(path.join(target,'release','ra-core'+ext),core,0o755);
await expectedRustBuild(dir,dest(core));
if(exec(dest(core),['--build-commit'],{encoding:'utf8'}).trim()!==commit)throw Error('commit mismatch');
copy(process.execPath,'bin/node'+ext,0o755);
const tunnel='cloudflared-'+os+'-amd64'+ext;
const hash=win?'d0e5ea55d46d0d28e5b55029f5a960b08751594634eb75e43652aeeb0082bcba':'55a73f40dfac9bee4a3bde83d8e8ff9364ba35816c4921adca949dc4fb9ba3ef';
if(!fs.existsSync('_shots/'+tunnel))run('curl',['-fsSL','--retry','3','-o','_shots/'+tunnel,'https://github.com/cloudflare/cloudflared/releases/download/2026.12.0/'+tunnel]);
if(sha('_shots/'+tunnel)!==hash)throw Error('cloudflared digest mismatch');
copy('_shots/'+tunnel,'bin/cloudflared'+ext,0o755);
const modules=path.resolve('node_modules');
if(fs.lstatSync(modules).isSymbolicLink())throw Error('use a clean npm ci installation');
fs.cpSync(modules,dest('node_modules'),{recursive:true,filter:file=>{
  const name=path.relative(modules,file).split(path.sep).join('/');
  return !fs.lstatSync(file).isSymbolicLink()&&!/(^|\/)(\.bin|\.git|\.cache|\.env.*|tests?|docs?|examples?|coverage|\.package-lock.json)$|\.(map|ts|mts|cts|cc|rs|h|cpp|py|log|pdb|pem|key|sqlite|db|jsonl)$|^@anthropic-ai\/claude-agent-sdk-|^node-pty\/(src|deps|third_party|scripts|typings)|^node-pty\/build\/(?!Release)|^node-pty\/build\/Release\/(?!pty.node)|^node-pty\/prebuilds\/(?!win32-x64)/i.test(name);
}});
copy('LICENSE','LICENSE');
copy('scripts/trial/README.md','README.md');
put('version.json',JSON.stringify({build,os,arch:'x64',commit}));
const cmd=win?'RD.cmd':'RD.sh';
put(cmd,win?'@echo off\r\nsetlocal\r\ncd /d "%~dp0"\r\n"bin\\node.exe" --experimental-vm-modules --no-lazy --no-flush-bytecode --no-warnings cli\\launch.mjs %*\r\nif errorlevel 1 (\r\n  if "%~1"=="" pause\r\n  exit /b 1\r\n)\r\n':
  '#!/bin/sh\nset -eu\ncd "$(dirname "$0")"\nexec ./bin/node --experimental-vm-modules --no-lazy --no-flush-bytecode --no-warnings cli/launch.mjs "$@"\n',0o755);
const entries=list();
for(const file of entries){
  if(/(^|\/)(\.git|\.env.*|_shots|.*\.(map|rs|py|cs|ps1|ts|db|sqlite|key|pem|log|jsonl))$|^app\/url\.json$|^(crates|docs|test|scripts|deploy)\//i.test(file))throw Error('forbidden file '+file);
  if(/^(cli|server|lib)\/.*\.mjs$/.test(file)&&file!=='server/load.mjs'&& !/^import "[./]*(server\/)?load.mjs";\n$|^import "\.\/load.mjs";\n$/.test(fs.readFileSync(dest(file),'utf8')))throw Error(file);
}
put('checksums.json',JSON.stringify(entries.map(f=>[f,sha(dest(f))])));
if(win)run('python',['-c','import shutil,sys;shutil.make_archive(sys.argv[1],"zip",sys.argv[2])',path.join(out,base),dir]);
else run('tar',['-czf',path.join(out,archive),'-C',dir,'.']);
const record={build,os,arch:'x64',commit,archive,sha256:sha(path.join(out,archive)),bytes:fs.statSync(path.join(out,archive)).size};
fs.writeFileSync(path.join(out,os+'.json'),JSON.stringify(record)+'\n');
console.log(record);
