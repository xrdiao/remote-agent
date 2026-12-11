//! Authority Context uses the original OAuth principal or an authenticated node.
//! The transport supplies only live connectivity and OAuth-session validity.
use crate::{Error,Result,crypto,policy};
use serde_json::{Value,json};

pub const FULL:&str="ra:read ra:control";
pub const READ:&str="ra:read";
const PURPOSE:&str="execution_authority";
const DOMAIN:&str="ra-hub-authority-v3";
pub fn control(scope:&Value)->bool{scope.as_str().is_some_and(|s|s.split_whitespace().any(|s|s=="ra:control"))}
pub fn valid_scope(scope:&Value)->bool{matches!(scope.as_str(),Some(READ|FULL))}
pub fn cap(scopes:&[&Value])->&'static str{if scopes.iter().all(|s|control(s)){FULL}else{READ}}
fn peer_actor()->Value{json!({"role":"node_agent","scope":"control"})}
pub fn check(subject:&Value,destination:&Value,required:&str,origin:&Value,source:&Value,source_key:&Value,principal:&Value,oauth_allowed:bool)->Option<&'static str>{
    if !valid_scope(&subject["scope"]){return Some("authentication_required")}
    if required=="control"&&!control(&subject["scope"]){return Some("scope_required")}
    match subject["kind"].as_str(){
        Some("principal")=>{
            if !matches!(principal["role"].as_str(),Some("agent"|"owner"))||!oauth_allowed{return Some("authentication_required")}
            if let Some(reason)=policy::evaluate(principal,destination,required,&Value::Null){return Some(reason)}
            if let Some(source)=source.as_str(){
                if origin["id"]!=source||!origin["public"].as_str().is_some_and(|key|source_key==&json!(crypto::digest(key))){return Some("authentication_required")}
                if let Some(reason)=policy::evaluate(principal,origin,"control",&Value::Null){return Some(reason)}
                return policy::evaluate(&peer_actor(),destination,required,origin)
            }
            None
        }
        Some("node")=>{
            if origin["id"]!=subject["id"]||!origin["public"].as_str().is_some_and(|key|subject["key"]==crypto::digest(key))||
                source.as_str().is_some_and(|s|subject["id"]!=s){return Some("authentication_required")}
            policy::evaluate(&peer_actor(),destination,required,origin)
        }
        _=>Some("authentication_required")
    }
}
pub fn issue(subject:&Value,recipient:&Value,scope:&Value,source:&Value,source_key:&Value,private:&str)->Result<String>{
    let target=recipient["id"].as_str().ok_or(Error::Code("unknown_target"))?;
    let key=recipient["public"].as_str().ok_or(Error::Code("unknown_target"))?;
    let mut payload=json!({"subject":subject,"audience":target,"audience_key":crypto::digest(key),"scope":cap(&[&subject["scope"],scope])});
    if let Some(source)=source.as_str(){payload["source"]=json!(source);payload["source_key"]=source_key.clone()}
    let proof=crypto::sign_frame(PURPOSE,DOMAIN,&payload,private)?;
    Ok(crypto::encode(&json!({"payload":payload,"proof":proof})))
}
pub fn decode(token:&str,public:&str)->Option<Value>{
    if token.len()>8192{return None}
    let v=crypto::decode(token)?;
    let p=&v["payload"];
    if !p.is_object()||!p["audience"].as_str().is_some_and(crypto::valid_computer)||!valid_scope(&p["scope"])||!p["subject"].is_object()||
        !crypto::verify_frame(PURPOSE,DOMAIN,p,v["proof"].as_str()?,public){return None}
    Some(p.clone())
}
pub fn delegated_subject(payload:&Value,source:&Value,task_scope:&Value)->Option<Value>{
    if payload["audience"]!=source["id"]||!source["key"].as_str().is_some_and(|key|payload["audience_key"]==crypto::digest(key))||
        !payload["source"].is_null()||payload["subject"]["kind"]!="principal"||!control(&payload["scope"]){return None}
    let mut subject=payload["subject"].clone();
    subject["scope"]=json!(cap(&[&payload["scope"],task_scope]));
    Some(subject)
}
pub fn execution_subject(payload:&Value,target:&str)->Option<Value>{
    if payload["audience"]!=target{return None}
    let mut subject=payload["subject"].clone();
    if !subject.is_object(){return None}
    subject["scope"]=json!(cap(&[&subject["scope"],&payload["scope"]]));
    Some(subject)
}
#[cfg(test)]
mod tests{
    use super::*;
    #[test]
    fn original_identity_and_signed_audience(){
        let keys=crypto::key_pair().unwrap();
        let subject=json!({"kind":"principal","id":"original","client":"oauth","scope":FULL});
        let node=json!({"id":"aaaaaaaaaaaaaaaa","public":"node-key"});
        let token=issue(&subject,&node,&json!(FULL),&Value::Null,&Value::Null,keys["private"].as_str().unwrap()).unwrap();
        let payload=decode(&token,keys["public"].as_str().unwrap()).unwrap();
        let delegated=delegated_subject(&payload,&json!({"id":node["id"],"key":"node-key"}),&json!(READ)).unwrap();
        assert_eq!(delegated["id"],"original");assert_eq!(delegated["scope"],READ);
        assert!(execution_subject(&payload,"bbbbbbbbbbbbbbbb").is_none());
        assert!(decode(&token,crypto::key_pair().unwrap()["public"].as_str().unwrap()).is_none());
    }
}
