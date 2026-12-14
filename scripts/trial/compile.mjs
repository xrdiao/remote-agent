import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {brotliCompressSync,constants} from 'node:zlib';
import {transformSync} from '../../_shots/tool/node_modules/esbuild/lib/main.js';
import {hubSourceDigest} from '../../server/hub/native.mjs';
const out=process.argv[2], digest=hubSourceDigest(), packed={};
function put(file,bytes){
  fs.mkdirSync(path.dirname(path.join(out,file)),{recursive:true});
  fs.writeFileSync(path.join(out,file),bytes);
}
function replace(code,from,to){
  if(!code.includes(from))throw Error('runtime contract changed: '+from);
  return code.replace(from,to);
}
function compile(file,code) {
  // Keep all native driver homes intact, isolate RA's own per-user state.
  code=code.replaceAll('.agent-remote','.ra-trial/data');
  if(file==='server/hub/native.mjs'){
    const at=code.indexOf('export function hubSourceDigest()'), end=code.indexOf('export function hubNative()');
    if(at<0||end<=at)throw Error('hub contract changed');
    code=code.slice(0,at)+'export function hubSourceDigest(){return "'+digest+'"}\n'+code.slice(end);
  }
  if(file==='server/autostart.mjs')code='export async function relayAutostart(){return {enabled:false,supported:false}}';
  if(file==='server/daemon.mjs'||file==='cli/devices.mjs')code=code.replaceAll('npm run pair','RD.sh pair 或 RD.cmd pair');
  if(file==='server/integrations/ra-mcp/authorization.mjs')code=replace(code,'npm run pair -- --headless','RD.cmd pair 或 ./RD.sh pair');
  if(file==='server/util.mjs')code=replace(code,'if (listDevices().length) return;', 'if (process.env.RD_MCP_PUBLIC_URL || process.env.RA_MCP_PUBLIC_URL || listDevices().length) return;');
  if(file==='server/drivers/claude/sdk-host-client.mjs')code=replace(code,'execArgv: []','execArgv: process.execArgv');
  if(file==='server/integrations/ra-mcp/protocol.mjs')code=replace(code,"['package.json', 'package-lock.json']","['package.json', 'package-lock.json','server/runtime.pak']");
  if(file==='server/integrations/ra-mcp/platform/windows-secure-files.mjs'){
    const start=code.indexOf('async function executable()'),end=code.indexOf('export class WindowsFileAccess');
    if(start<0||end<=start)throw Error('windows helper changed');
    code=code.slice(0,start)+"async function executable(){return fileURLToPath(new URL('../../../../bin/files.exe',import.meta.url))}\n"+code.slice(end);
  }
  const js=transformSync(code,{target:'node22',minify:true,keepNames:true,legalComments:'none'}).code;
  const mod=new vm.SourceTextModule(js,{identifier:file});
  packed[file]=[js.length,mod.createCachedData().toString('base64')];
  const loader=path.posix.relative(path.posix.dirname(file),'server/load.mjs');
  put(file,'import '+JSON.stringify(loader.startsWith('.')?loader:'./'+loader)+';\n');
}
const files=execFileSync('git',['ls-files','-z','app','server','lib','cli','schemas'],{encoding:'utf8'}).split('\0').filter(Boolean);
for (const file of files) {
  if (/^server\/channels\/|^cli\/(?!devices\.mjs|pair-mcp\.mjs)|^app\/LOGO-SOURCES/.test(file))continue;
  const server=/^(server|lib|cli)\/.*\.mjs$/.test(file);
  const asset=/^app\/.+\.(css|js|mjs|svg|html|png|txt|woff2?|webmanifest|pfb|ttf|bcmap|wasm)$|^app\/markdown-it\/LICENSE$|^server\/drivers\/\w+\/(manifest\.json|appearance\/[\w.-]+\.(css|svg))$|^schemas\/[\w/-]+\.json$/.test(file);
  const shell=/^server\/(terminal-shell|terminal\/(windows|posix))\.bash$/.test(file);
  if(!server&&!asset&&!shell)continue;
  if(!fs.lstatSync(file).isFile())throw Error(file);
  let bytes=fs.readFileSync(file);
  if(/(?:\/home\/(?:lihe|sysu|oem|rong)\/|xrdiao\.stream|github_pat_[\w]{25,}|gh[pousr]_\w{30,}|-----BEGIN [\w ]*PRIVATE KEY-----|sk-[\w-]{32,})/i.test(bytes.toString()))throw Error('private material: '+file);
  if(server)compile(file,bytes.toString());
  else {
    if(/^app\/(js\/|vendor\/liquid-glass-engine|i18n|push-sw|sw).*\.m?js$/.test(file))
      bytes=transformSync(bytes.toString(),{minifyWhitespace:true,minifySyntax:true,legalComments:'none'}).code;
    if(shell)bytes=bytes.toString().replace(/^#.*$/gm,'').trim()+'\n';
    put(file,bytes);
  }
}
compile('cli/launch.mjs',fs.readFileSync('scripts/trial/launch.mjs','utf8'));
put('server/load.mjs',transformSync(fs.readFileSync('scripts/trial/loader.mjs','utf8'),{minify:true,target:'node22'}).code);
put('server/runtime.pak',brotliCompressSync(Buffer.from(JSON.stringify(packed)),{params:{[constants.BROTLI_PARAM_QUALITY]:5}}));
console.log('Compiled modules',Object.keys(packed).length);
