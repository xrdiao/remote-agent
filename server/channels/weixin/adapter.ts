import fs from 'node:fs';
import path from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {channelStateDir} from '../state.mjs';
import {stageChannelArtifact} from '../artifacts.mjs';

process.umask(0o077);
const root=channelStateDir('weixin');
process.env.RA_CHANNEL_STATE_DIR=root;
process.env.OPENCLAW_STATE_DIR=root;
process.env.OPENCLAW_CONFIG=path.join(root,'weixin-config.json');
fs.mkdirSync(root,{recursive:true,mode:0o700});
const {startWeixinLoginWithQr,waitForWeixinLogin,displayQRCode}=await import('./vendor/src/auth/login-qr.js');
const {DEFAULT_BASE_URL,CDN_BASE_URL,saveWeixinAccount,registerWeixinAccountId,listIndexedWeixinAccountIds,loadWeixinAccount}=await import('./vendor/src/auth/accounts.js');
const {getUpdates,notifyStart,notifyStop}=await import('./vendor/src/api/api.js');
const {sendMessageWeixin,sendMessageItemWeixin}=await import('./vendor/src/messaging/send.js');
const {sendWeixinMediaFile}=await import('./vendor/src/messaging/send-media.js');
const {downloadMediaFromItem}=await import('./vendor/src/media/media-download.js');
const {setContextToken,getContextToken,getWeixinMessageId}=await import('./vendor/src/messaging/inbound.js');
const {getSyncBufFilePath,loadGetUpdatesBuf,saveGetUpdatesBuf}=await import('./vendor/src/storage/sync-buf.js');
const {MessageType,MessageItemType}=await import('./vendor/src/api/types.js');
const {HUB,authStatus,readJson,writeJson,callRa:call}=await import('../hub-client.mjs');
const {ConversationGateway}=await import('../gateway.mjs');
const runtimeFile=path.join(root,'channel-runtime.json'),configFile=path.join(root,'channel-config.json');
const audit=(kind:string,data:object={})=>console.log(JSON.stringify({at:new Date().toISOString(),kind,...data}));
const errorCode=(e:unknown)=>String(e).match(/ret=-?\d+|errcode[= :]-?\d+|HTTP \d+/)?.[0]||(e instanceof Error?e.message.slice(0,160):'error');
const account=()=>{
 const id=listIndexedWeixinAccountIds().at(-1),a=id&&loadWeixinAccount(id);
 if(!id||!a?.token||!a.userId)throw Error('微信尚未绑定');
 return {id,owner:a.userId,opts:{baseUrl:a.baseUrl||DEFAULT_BASE_URL,token:a.token,accountId:id}};
};
type Account=ReturnType<typeof account>;
async function text(a:Account,s:string,kind:string,token?:string){
 const r=await sendMessageWeixin({to:a.owner,text:s,opts:{...a.opts,contextToken:token??getContextToken(a.id,a.owner)}});
 audit('send_accepted',{kind,serverIdPresent:!!r.serverMessageId});
 return {accepted:true};
}
async function login(){
 const q=await startWeixinLoginWithQr({apiBaseUrl:DEFAULT_BASE_URL});
 if(!q.qrcodeUrl)throw Error(q.message);
 await displayQRCode(q.qrcodeUrl);
 const r=await waitForWeixinLogin({sessionKey:q.sessionKey,apiBaseUrl:DEFAULT_BASE_URL,timeoutMs:480000});
 if(!r.connected||!r.botToken||!r.accountId||!r.userId)throw Error(r.message);
 const id=r.accountId.toLowerCase().replace(/[^a-z0-9_-]+/g,'-');
 saveWeixinAccount(id,{token:r.botToken,baseUrl:r.baseUrl||DEFAULT_BASE_URL,userId:r.userId});
 registerWeixinAccountId(id);audit('binding_confirmed');
}
function config(){
 const c=readJson(configFile);
 if(!c?.target||(!c.session_id&&(!c.app||!c.project_path)))throw Error('请在 channel-config.json 配置默认 Agent 会话');
 if(!process.env.RA_HUB_URL||c.hub_url!==HUB)throw Error('Hub issuer configuration mismatch');
 return c;
}
async function receiveMedia(a:Account,msg:any,item:any){
 const media=item.image_item?.media??item.file_item?.media;
 if(media?.full_url){const u=new URL(media.full_url);if(u.protocol!=='https:'||!/(^|\.)qq\.com$|(^|\.)wechat\.com$/.test(u.hostname))throw Error('Unexpected CDN origin');}
 let name='';
 await downloadMediaFromItem(item,{cdnBaseUrl:CDN_BASE_URL,saveMedia:async(buf:Buffer,_type?:string,_sub?:string,max?:number,original?:string)=>{
  if(max&&buf.length>max)throw Error('media_too_large');
  name=path.basename(original||'image.jpg').replace(/[^\w.\-\u4e00-\u9fff]/g,'_');
  const dir=path.join(root,'inbound');fs.mkdirSync(dir,{recursive:true,mode:0o700});
  const file=path.join(dir,randomUUID()+'-'+name);fs.writeFileSync(file,buf,{mode:0o600});
  audit('media_received',{name,bytes:buf.length,sha256:createHash('sha256').update(buf).digest('hex')});
  return {path:file};
 },label:'channel',log:()=>{},errLog:()=>{},throwOnError:true});
 if(name)await text(a,'已收到 '+name+'。文件已保存；本版本尚未自动附加到原生 Agent。','media-receipt',msg.context_token);
}
async function serve(){
 const a=account(),c=config();
 if(!authStatus().authorized)throw Error('请先完成独立 Hub OAuth 授权');
 const nodes=await call('list_nodes');
 if(nodes.error)throw Error(nodes.error);
 const node=(nodes.nodes||[]).find((n:any)=>n.alias===c.target||n.computer_id===c.target);
 if(!node)throw Error('找不到默认 Agent 的已授权电脑。');
 const state=readJson(runtimeFile,{continuation:c.initial_task_id});
 const channelId='weixin:'+a.id;
 if(state.owner && state.owner!==a.owner || state.channelId && state.channelId!==channelId)
  throw Error('此运行目录已经绑定另一微信身份。');
 Object.assign(state,{owner:a.owner,channelId});
 state.mailboxComputer??=c.mailbox_computer_id||node.computer_id;
 const gateway=new ConversationGateway({call,channelId,binding:{owner:a.owner,target:node.computer_id,
  computer_id:state.mailboxComputer,app:c.app,project_path:c.project_path,projects:c.projects,session_id:c.session_id,
  new_task_approval_mode:c.new_task_approval_mode,
  platform:'weixin',name:c.name||'RD Weixin'},
  state,save:()=>writeJson(runtimeFile,state),
  send:async row=>{
   const clientId='ra-'+createHash('sha256').update(channelId+'\\0'+row.messageId).digest('hex').slice(0,32);
   const opts={...a.opts,contextToken:getContextToken(a.id,a.owner),clientId};
   if(row.artifact){
    const file=await stageChannelArtifact({call,config:c,artifact:row.artifact,source:row.sourceComputer,messageId:row.messageId,channelId});
    await sendWeixinMediaFile({filePath:file,to:a.owner,text:'',opts,cdnBaseUrl:CDN_BASE_URL});
   }else{
    await sendMessageItemWeixin({to:a.owner,item:{type:MessageItemType.TEXT,text_item:{text:row.text}},opts,clientId});
   }
   audit('send_accepted',{kind:row.kind});
   return {accepted:true};
  },
  report:(kind:string,error:string)=>audit(kind,{error:error.slice(0,180)})
 });
 writeJson(runtimeFile,state);
 const ctrl=new AbortController();for(const sig of ['SIGINT','SIGTERM'] as const)process.once(sig,()=>ctrl.abort());
 let cursorFile=getSyncBufFilePath(a.id),buf=loadGetUpdatesBuf(cursorFile)||'',timeout=35000;
 let timer:NodeJS.Timeout|undefined;
 audit('receiver_started',{mode:'natural-conversation',target:node.alias,mailbox:!!state.mailboxId});
 try{
  await notifyStart(a.opts).catch(e=>audit('notify_start_error',{error:errorCode(e)}));
  timer=setInterval(()=>{void gateway.pump().catch(e=>audit('gateway_pump_error',{error:errorCode(e)}));},2000);
  while(!ctrl.signal.aborted){
   try{
    const r=await getUpdates({...a.opts,get_updates_buf:buf,timeoutMs:timeout,abortSignal:ctrl.signal});
    if(r.ret||r.errcode){audit('getupdates_error',{ret:r.ret,errcode:r.errcode});if(r.ret===-14||r.errcode===-14)break;await sleep(3000);continue;}
    if(r.longpolling_timeout_ms)timeout=r.longpolling_timeout_ms;
    for(const m of r.msgs||[]){
     if(m.from_user_id!==a.owner||m.message_type!==MessageType.USER)continue;
     const id=getWeixinMessageId(m)||m.client_id||(m.seq!==undefined?String(m.seq):'');
     if(!id){audit('message_id_missing');continue;}
     if(m.context_token)setContextToken(a.id,a.owner,m.context_token);
     try{
      for(const item of m.item_list||[])if(item.type===MessageItemType.IMAGE||item.type===MessageItemType.FILE)await receiveMedia(a,m,item);
      const prompt=(m.item_list||[]).filter(i=>i.type===MessageItemType.TEXT).map(i=>i.text_item?.text||'').join('\n').trim();
      if(!prompt)continue;
      const result=await gateway.receive({sender:a.owner,id,text:prompt});
      audit('conversation_turn',{accepted:!!result.accepted,pending:!!result.pending,duplicate:!!result.duplicate,taskId:result.taskId});
      if(!result.recorded)throw Error('channel_input_not_durable');
      if(result.pending||result.queued)await text(a,'消息已保存，原任务回执正在核对。','turn-pending',m.context_token).catch(()=>{});
      // Ordinary accepted turns receive the native result itself, not a command menu or task receipt.
     }catch(e){audit('handle_error',{error:errorCode(e)});throw e;}
    }
    if(r.get_updates_buf){buf=r.get_updates_buf;saveGetUpdatesBuf(cursorFile,buf);}
   }catch(e){if(ctrl.signal.aborted)break;audit('poll_error',{error:errorCode(e)});await sleep(3000);}
  }
 }finally{if(timer)clearInterval(timer);await gateway.close().catch(e=>audit('mailbox_close_error',{error:errorCode(e)}));await notifyStop(a.opts).catch(()=>{});audit('receiver_stopped');}
}
const [cmd,...args]=process.argv.slice(2);
try{
 if(cmd==='login')await login();
 else if(cmd==='serve')await serve();
 else if(cmd==='status'){const state=readJson(runtimeFile,{});let bound=false,context=false;try{const a=account();bound=true;context=!!getContextToken(a.id,a.owner)}catch{};console.log(JSON.stringify({bound,context,authorized:authStatus().authorized,mailbox_id:state.mailboxId||null,active_tasks:(state.tasks||[]).filter(t=>!t.done).length}));}
 else if(cmd==='media'){
  const a=account(),c=config();const outputRoot=fs.realpathSync(c.output_root),file=fs.realpathSync(path.resolve(args[0]));
  if(!file.startsWith(outputRoot+path.sep)||!fs.statSync(file).isFile())throw Error('file outside configured output root');
  await sendWeixinMediaFile({filePath:file,to:a.owner,text:'',opts:{...a.opts,contextToken:getContextToken(a.id,a.owner)},cdnBaseUrl:CDN_BASE_URL});
  audit('media_send_accepted',{name:path.basename(file)});
 }else console.log('login | serve | status | media PATH');
}catch(e){audit('command_failed',{command:cmd,error:errorCode(e)});process.exitCode=1;}
