import fs from 'node:fs';
import path from 'node:path';
import { channelStateDir } from './state.mjs';
import {randomBytes,createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
export const HUB=new URL(process.env.RA_HUB_URL||'https://example.invalid').origin;
if(new URL(HUB).protocol!=='https:')throw Error('RA_HUB_URL requires HTTPS');
const callback = process.env.RA_CHANNEL_REDIRECT_URI || 'http://127.0.0.1:48719/ra-channel/oauth/callback';
const stateDir=channelStateDir(), authFile=path.join(stateDir,'ra-oauth.json'), pendingFile=path.join(stateDir,'ra-oauth-pending.json');
export function readJson(p,fallback=null){try{return JSON.parse(fs.readFileSync(p,'utf8'))}catch(e){if(e.code==='ENOENT')return fallback;throw e}}
export function writeJson(p,x){fs.mkdirSync(path.dirname(p),{recursive:true,mode:0o700});const tmp=p+'.'+randomBytes(8).toString('hex');fs.writeFileSync(tmp,JSON.stringify(x,null,2),{mode:0o600});fs.renameSync(tmp,p);}
function nonce(){return randomBytes(32).toString('base64url')}
async function request(endpoint,init={}){
 const url=new URL(endpoint,HUB);if(url.origin!==HUB)throw Error('OAuth endpoint mismatch');
 return fetch(url,{...init,redirect:'error',signal:init.signal ?? AbortSignal.timeout(20000)});
}
async function json(endpoint,init={}){
 const r=await request(endpoint,init),x=await r.json();if(!r.ok)throw Error('OAuth '+r.status+' '+String(x.error||'request_failed'));return x;
}
async function register(){
 const old=readJson(pendingFile);if(old?.client_id)return old.client_id;
 const m=await json('/.well-known/oauth-authorization-server');
 if(m.issuer!==HUB||m.registration_endpoint!==HUB+'/oauth/register'||m.authorization_endpoint!==HUB+'/oauth/authorize'||m.token_endpoint!==HUB+'/oauth/token')throw Error('OAuth metadata mismatch');
 const x=await json('/oauth/register',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({client_name:process.env.RA_CHANNEL_NAME||'RA Channel',redirect_uris:[callback],token_endpoint_auth_method:'none',grant_types:['authorization_code','refresh_token'],response_types:['code']})});
 writeJson(pendingFile,{client_id:x.client_id});return x.client_id;
}
async function begin(){
 const p=readJson(pendingFile);if(!p?.client_id)throw Error('Register first');
 // Follow the same owner-enrollment request as the Hub's consent page.
 // Approval is still performed by the Hub owner; this client cannot grant itself access.
 const verifier=nonce(),state=nonce(),challenge=createHash('sha256').update(verifier).digest('base64url');
 const query=new URLSearchParams({client_id:p.client_id,redirect_uri:callback,response_type:'code',code_challenge_method:'S256',code_challenge:challenge,state,scope:'ra:read ra:control',resource:HUB+'/mcp'});
 const r=await request('/oauth/authorize?'+query);
 if(!r.ok)throw Error('OAuth authorize '+r.status);
 const tx=/\bra_mcp_tx=([A-Za-z0-9_-]+)/.exec(r.headers.get('set-cookie')||'')?.[1];
 if(!tx)throw Error('OAuth transaction missing');
 const x=await json('/oauth/consent',{method:'POST',headers:{'content-type':'application/json',cookie:'ra_mcp_tx='+tx},body:JSON.stringify({tx})});
 writeJson(pendingFile,{client_id:p.client_id,tx,state,verifier,request_id:x.request_id,created:Date.now()});
 return {state:x.state,request_id:x.request_id};
}
async function token(params){
 const x=await json('/oauth/token',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({...params,resource:HUB+'/mcp'})});
 if(!x.access_token||!x.refresh_token)throw Error('OAuth token response incomplete');
 const record={issuer:HUB,client_id:params.client_id,access_token:x.access_token,refresh_token:x.refresh_token,scope:x.scope,expires_at:Date.now()+Number(x.expires_in)*1000};
 writeJson(authFile,record);return record;
}
async function finish(){
 const p=readJson(pendingFile);if(!p?.tx)throw Error('No pending authorization');
 const r=await json('/oauth/status?'+new URLSearchParams({tx:p.tx}),{headers:{cookie:'ra_mcp_tx='+p.tx}});
 if(r.state!=='approved')return {state:r.state};
 const u=new URL(r.redirect),expected=new URL(callback);
 if(u.origin!==expected.origin||u.pathname!==expected.pathname||u.searchParams.get('state')!==p.state||u.searchParams.get('iss')!==HUB||!u.searchParams.get('code'))throw Error('OAuth callback validation failed');
 const a=await token({grant_type:'authorization_code',client_id:p.client_id,redirect_uri:callback,code_verifier:p.verifier,code:u.searchParams.get('code')});
 writeJson(pendingFile,{client_id:p.client_id});return {state:'authorized',scope:a.scope,expires_at:a.expires_at};
}
let refreshPromise;
export async function accessToken(force=false){
 const a=readJson(authFile);if(!a)throw Error('RA OAuth 尚未授权');
 if(a.issuer!==HUB)throw Error('OAuth issuer mismatch: use the approved issuer for this state directory');
 if(!force&&a.expires_at>Date.now()+60000)return a.access_token;
 refreshPromise??=token({grant_type:'refresh_token',client_id:a.client_id,refresh_token:a.refresh_token}).finally(()=>{refreshPromise=undefined});
 return (await refreshPromise).access_token;
}
export async function callRa(action, params = {}, target) {
 const init = token => ({ method:'POST', headers:{ authorization:'Bearer ' + token, 'content-type':'application/json' },
   body:JSON.stringify({ v:1, action, ...(target && { target }), params }), signal:AbortSignal.timeout(35000) });
 let response = await request('/api/command', init(await accessToken()));
 if (response.status === 401) {
   await response.body?.cancel();
   response = await request('/api/command', init(await accessToken(true)));
 }
 if (!response.ok) throw Error('RA HTTP ' + response.status);
 return response.json();
}
export function authStatus(){const a=readJson(authFile),p=readJson(pendingFile);return {authorized:!!a,scope:a?.scope,expires_at:a?.expires_at,pending:!!p?.tx,request_id:p?.request_id};}
export async function oauthCli() {
 try{if(!process.env.RA_HUB_URL)throw Error('RA_HUB_URL required');const cmd=process.argv[2];const result=cmd==='register'?{client_id:await register()}:cmd==='begin'?await begin():cmd==='finish'?await finish():cmd==='refresh'?{refreshed:!!await accessToken(true),...authStatus()}:authStatus();console.log(JSON.stringify(result));}
 catch(e){console.error(e.message);process.exitCode=1}
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await oauthCli();
