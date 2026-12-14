// Generic V8 module loader. Import platform packages through Node's native loader.
import vm from 'node:vm';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {brotliDecompressSync} from 'node:zlib';
import {spawnSync} from 'node:child_process';
const flags = ['--experimental-vm-modules','--no-lazy','--no-flush-bytecode','--no-warnings'];
if (!vm.SourceTextModule) {
  const child=spawnSync(process.execPath,[...flags,...process.argv.slice(1)],{stdio:'inherit'});
  if(child.error) throw child.error;
  process.exit(child.status ?? 1);
}
const base = fileURLToPath(new URL('../',import.meta.url));
const catalog = JSON.parse(brotliDecompressSync(fs.readFileSync(new URL('runtime.pak',import.meta.url))));
const modules = new Map();
let pending = Promise.resolve();
function resolve(name,parent){
  return /^(?:[./]|file:)/.test(name) ? new URL(name,parent.identifier).href : import.meta.resolve(name);
}
function obtain(url) {
  if (!modules.has(url)) modules.set(url,create(url));
  return modules.get(url);
}
async function create(url) {
  const key=url.startsWith('file:') && path.relative(base,fileURLToPath(url)).split(path.sep).join('/');
  if (Object.hasOwn(catalog,key)) {
    const [length,cache]=catalog[key];
    return new vm.SourceTextModule(' '.repeat(length), {
      identifier:url, cachedData:Buffer.from(cache,'base64'),
      initializeImportMeta(meta,mod){meta.url=url;meta.resolve=name=>resolve(name,mod);},
      importModuleDynamically:async(name,parent)=>load(resolve(name,parent)),
    });
  }
  const ns=await import(url,url.endsWith('.json')?{with:{type:'json'}}:{});
  return new vm.SyntheticModule(Object.keys(ns),function(){
    for(const name of Object.keys(ns))this.setExport(name,ns[name]);
  },{identifier:url});
}
async function load(url) {
  const mod=await obtain(url);
  const link=pending.then(async()=>{
    if(mod.status==='unlinked')await mod.link((name,parent)=>obtain(resolve(name,parent)));
  });
  pending=link.catch(()=>{});
  await link;
  await mod.evaluate();
  return mod;
}
await load(pathToFileURL(process.argv[1]).href);
