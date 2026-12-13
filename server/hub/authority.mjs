import { hubDigest } from './protocol.mjs';
import { nativeAuthority } from './native.mjs';

const full='ra:read ra:control';
const read='ra:read';
export const controlScope=scope=>typeof scope==='string'&&scope.split(' ').includes('ra:control');
export const capScope=(...scopes)=>scopes.every(controlScope)?full:read;

// OAuth session validity and socket presence belong to the HTTP/WS host.
// The policy, signed Authority Context and delegation rules are owned by Rust.
export function createHubAuthorityPolicy(store,connection,{oauthAllowed}={}) {
  const node=(id,online=true)=>{
    const row=store.computer(id);
    return row&&{...row,online:online?Boolean(connection(id)):true};
  };
  const subjectFor=access=>({kind:'principal',id:access.device.id,client:access.client,scope:capScope(access.scope)});
  const nodeSubject=(source,scope,localActor)=>({kind:'node',id:source.id,key:hubDigest(source.key),scope:capScope(scope),
    ...(localActor&&{local_actor:localActor})});
  function check(subject,target,required,{source,sourceKey,online=true,live=false}={}) {
    const principal=subject?.kind==='principal' ? store.principal(subject.id) : undefined;
    const origin=subject?.kind==='node' ? node(subject.id,false) : source ? node(source,false) : undefined;
    const oauthValid=!live||!oauthAllowed||subject?.kind!=='principal'||Boolean(principal&&oauthAllowed(subject,required));
    return nativeAuthority('check',subject,node(target,online),required,origin,source,sourceKey,principal,oauthValid);
  }
  function decode(token) {
    if(typeof token!=='string'||token.length>8192)return;
    const payload=nativeAuthority('decode',token,store.key().public);
    if(!payload)return;
    const recipient=store.computer(payload.audience);
    if(!recipient||payload.audience_key!==hubDigest(recipient.public))return;
    return payload;
  }
  function issue(subject,target,scope,{source,sourceKey}={}) {
    return nativeAuthority('issue',subject,store.computer(target),scope,source,sourceKey,store.key().private);
  }
  function delegated(token,source,taskScope) {
    const payload=decode(token);
    if(!payload)return;
    const subject=nativeAuthority('delegated',payload,source,taskScope);
    if(!subject||check(payload.subject,source.id,'control',{online:false,live:true}))return;
    return subject;
  }
  function execution(token,target,required='control') {
    const payload=decode(token);
    if(!payload)return 'authentication_required';
    const subject=nativeAuthority('execution',payload,target);
    if(!subject)return 'authentication_required';
    return check(subject,target,required,{source:payload.source,sourceKey:payload.source_key,online:false,live:true});
  }
  function transfer(token,destination,source,{localReceive=false}={}) {
    const payload=decode(token);
    if(!payload)return 'authentication_required';
    const subject=nativeAuthority('execution',payload,destination);
    if(!subject)return 'authentication_required';
    const options={source:payload.source,sourceKey:payload.source_key,online:false,live:true};
    const denied=check(subject,destination,'control',options);
    if(denied)return denied;
    if(localReceive){
      if(payload.source||subject.kind!=='principal')return 'authentication_required';
      const origin=store.computer(destination);
      return check(subject,source,'read',{source:destination,sourceKey:hubDigest(origin.public),online:false,live:true});
    }
    // The signed invoke already checked the origin's key, the principal's
    // control of the origin, and the origin's delegation to the receiver.
    // Reading from that origin uses the principal's live source access.
    if (subject.kind === 'principal' && source === payload.source)
      return check(subject, source, 'read', { online: false, live: true });
    return check(subject,source,'read',options);
  }
  return {subjectFor,nodeSubject,check,issue,decode,delegated,execution,transfer};
}
