use crate::{Error,Result,crypto,policy};
use crate::store::{Store,field,now,node_fields,valid_list,parse};
use rusqlite::params;
use serde_json::{Value,json};
const LIFE:i64=600_000;
fn kind_valid(kind:&str)->bool{matches!(kind,"node"|"agent"|"owner")}
fn identity(kind:&str,subject:&str,v:&Value)->String{
    crypto::digest(json!([kind,subject,v["key"].as_str().unwrap_or(""),v["origin"].as_str().unwrap_or(""),
        v["challenge"].as_str().unwrap_or(""),v["transaction"].as_str().unwrap_or("")]).to_string())
}
fn code_message(row:&Value)->String{json!(["ra-hub-authorization-v3",row["id"],row["identity_digest"]]).to_string()}
impl Store {
    fn prune_enrollment(&self)->Result<()>{
        let t=now();self.run("DELETE FROM enrollment_windows WHERE expires_at<=?",[t])?;
        self.run("DELETE FROM authorization_requests WHERE expires_at<=?",[t])?;Ok(())
    }
    fn can_initiate(&self,actor:&str,kind:&str)->Result<bool>{
        let row=if actor=="local-cli"{Self::cli()}else{self.principal(actor)?};
        Ok(row["role"]=="owner"||row["scope"]=="control"&&row["can_initiate_pairing"]==true&&kind!="owner")
    }
    fn validate_preset(&self,kind:&str,preset:&Value)->Result<()>{
        if !preset.is_object(){return Err(Error::Code("invalid_pairing_preset"))}
        if kind=="node"{node_fields(preset,&json!({"alias":"new-node"}))?;}
        if kind=="agent"&&(
            preset.get("scope").is_some_and(|v|!matches!(v.as_str(),Some("read"|"control")))||
            preset.get("targets").is_some_and(|v|!valid_list(v))||
            preset.get("can_initiate_pairing").is_some_and(|v|!v.is_boolean())){
            return Err(Error::Code("invalid_pairing_preset"))
        }
        Ok(())
    }
    fn projection(&self,row:&Value)->Result<Value>{
        let state=field(row,"state")?;
        let mut result=json!({"id":row["id"],"state":if state=="redeemed"{"approved"}else{state}});
        if !row["principal_id"].is_null(){result["device"]=row["principal_id"].clone();}
        if state=="approved"&&!matches!(row["kind"].as_str(),Some("agent"|"policy")){
            result["code"]=json!(crypto::hmac_code(field(&self.key()?,"private")?,&code_message(row)));
        }
        Ok(result)
    }
    fn find_request(&self,id:&str,kind:&str,subject:&str,v:&Value)->Result<Value>{
        if !crypto::secret(id){return Ok(Value::Null)}
        let row=self.get("SELECT * FROM authorization_requests WHERE id=? AND expires_at>?",params![id,now()])?;
        if row["kind"]!=kind||row["subject"]!=subject||row["identity_digest"]!=identity(kind,subject,v){return Ok(Value::Null)}
        Ok(row)
    }
    pub fn open_enrollment(&self,actor:&str,kind:&str,preset:&Value,subject:&str)->Result<Value>{
        self.atomic(||{
            if !self.can_initiate(actor,kind)?{return Err(Error::Code("pairing_not_allowed"))}
            if !kind_valid(kind)||subject.encode_utf16().count()>200{return Err(Error::Code("invalid_enrollment_request"))}
            self.validate_preset(kind,preset)?;self.prune_enrollment()?;
            let t=now();
            let old=self.get("SELECT * FROM enrollment_windows WHERE kind=? AND subject=? AND consumed=0 AND expires_at>?",params![kind,subject,t])?;
            if !old.is_null(){
                if old["initiator"]!=actor||old["preset_json"]!=preset.to_string(){return Err(Error::Code("enrollment_window_exists"))}
                return Ok(json!({"id":old["id"],"kind":kind,"expires_at":old["expires_at"]}))
            }
            if self.scalar("SELECT count(*) FROM enrollment_windows WHERE consumed=0",[])?>=24{return Err(Error::Code("hub_requests_full"))}
            let id=crypto::random_secret()?;let expires=t+LIFE;
            self.run("INSERT INTO enrollment_windows(id,kind,initiator,subject,preset_json,expires_at) VALUES(?,?,?,?,?,?)",
                params![id,kind,actor,subject,preset.to_string(),expires])?;
            Ok(json!({"id":id,"kind":kind,"expires_at":expires}))
        })
    }
    pub fn request_enrollment(&self,kind:&str,subject:&str,v:&Value)->Result<Value>{
        self.atomic(||{
            let deny=||json!({"state":"denied"});
            if !kind_valid(kind)||subject.is_empty()||subject.encode_utf16().count()>200||
                !v["label"].as_str().is_some_and(|s|!s.trim().is_empty()&&s.encode_utf16().count()<=100)||
                !v["challenge"].as_str().is_some_and(crypto::valid_challenge)||
                (kind=="agent"&&!v["transaction"].as_str().is_some_and(|s|crypto::secret(s)||crypto::valid_challenge(s)))||
                (kind!="agent"&&!v["key"].as_str().is_some_and(|s|!s.is_empty())){
                return Ok(deny())
            }
            self.prune_enrollment()?;
            let digest=identity(kind,subject,v);
            if v.get("request_id").is_some(){
                let old=self.find_request(v["request_id"].as_str().unwrap_or(""),kind,subject,v)?;
                return if old.is_null(){Ok(deny())}else{self.projection(&old)}
            }
            let t=now();
            let old=self.get("SELECT * FROM authorization_requests WHERE kind=? AND subject=? AND identity_digest=? AND state IN ('pending','approved','redeemed') AND expires_at>? ORDER BY created_at DESC LIMIT 1",params![kind,subject,digest,t])?;
            if !old.is_null(){return self.projection(&old)}
            let window=self.get("SELECT * FROM enrollment_windows WHERE kind=? AND (subject=? OR subject='') AND consumed=0 AND expires_at>? ORDER BY (subject=?) DESC,expires_at LIMIT 1",params![kind,subject,t,subject])?;
            if window.is_null()||!self.can_initiate(field(&window,"initiator")?,kind)?{return Ok(deny())}
            if self.scalar("SELECT count(*) FROM authorization_requests WHERE state='pending'",[])?>=24{return Err(Error::Code("hub_requests_full"))}
            let id=crypto::random_secret()?;
            let mut payload=v.clone();
            payload.as_object_mut().ok_or(Error::Code("invalid_enrollment_request"))?.remove("request_id");
            payload["subject"]=json!(subject);
            self.run("INSERT INTO authorization_requests VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
                params![id,field(&window,"id")?,kind,field(&window,"initiator")?,subject,digest,payload.to_string(),
                    field(&window,"preset_json")?,"pending",Option::<String>::None,t+LIFE,t])?;
            self.run("UPDATE enrollment_windows SET consumed=1 WHERE id=?",[field(&window,"id")?])?;
            Ok(json!({"id":id,"state":"pending"}))
        })
    }
    pub fn enrollment_status(&self,id:&str,kind:&str,subject:&str,v:&Value)->Result<Value>{
        let row=self.find_request(id,kind,subject,v)?;
        if row.is_null(){return Err(Error::Code("hub_request_expired"))}
        self.projection(&row)
    }
    fn enroll(&self,row:&Value,pending:&Value)->Result<String>{
        let preset=parse(field(row,"preset_json")?)?;
        let kind=field(row,"kind")?;
        let subject=field(pending,"subject")?;
        let t=now();
        match kind{
            "policy"=>{
                let node=self.computer(subject)?;
                if node.is_null(){return Err(Error::Code("unknown_target"))}
                let f=node_fields(&preset,&node)?;
                self.run("UPDATE nodes SET alias=?,tags_json=?,inbound=?,can_control_peers=?,peer_targets_json=? WHERE computer_id=?",
                    params![f.alias,f.tags,f.inbound,f.can_control_peers,f.peer_targets,subject])?;
                Ok(subject.into())
            },
            "node"=>{
                let f=node_fields(&preset,&json!({"alias":format!("node-{subject}")}))?;
                if !self.get("SELECT 1 FROM nodes WHERE alias=?",[&f.alias])?.is_null(){return Err(Error::Code("alias_taken"))}
                self.run("INSERT INTO nodes VALUES(?,?,?,?,?,?,?,NULL,NULL,NULL,?,?)",params![subject,field(pending,"key")?,f.alias,f.tags,f.inbound,f.can_control_peers,f.peer_targets,t,t])?;
                Ok(subject.into())
            },
            "agent"|"owner"=>{
                let control=kind=="owner"||preset["scope"]=="control"&&pending["scope"].as_str().is_some_and(|s|s.split_whitespace().any(|p|p=="ra:control"));
                let scope=if control{"control"}else{"read"};
                let targets=if kind=="owner"||preset["targets"].is_null(){json!(["*"])}else{preset["targets"].clone()};
                let id=crypto::random_secret()?;
                self.run("INSERT INTO principals VALUES(?,?,?,?,?,?,?,?,?,?)",params![id,kind,field(pending,"label")?,
                    pending["key"].as_str().filter(|s|!s.is_empty()).unwrap_or(subject),pending["origin"].as_str().unwrap_or(""),
                    scope,targets.to_string(),kind=="owner"||preset["can_initiate_pairing"]==true,t,t])?;
                Ok(id)
            },
            _=>Err(Error::Code("invalid_enrollment_request"))
        }
    }
    pub fn decide(&self,id:&str,approve:bool)->Result<Value>{
        self.atomic(||{
            self.prune_enrollment()?;
            let row=self.get("SELECT * FROM authorization_requests WHERE id=? AND state='pending'",[id])?;
            if row.is_null(){return Err(Error::Code("hub_request_not_pending"))}
            // Revoking the initiating principal must prevent approval even if
            // a request had already been admitted.
            if approve && row["kind"]!="policy" && !self.can_initiate(field(&row,"initiator")?,field(&row,"kind")?)?{
                return Err(Error::Code("pairing_not_allowed"))
            }
            let principal=if approve&&matches!(row["kind"].as_str(),Some("agent"|"policy")){
                Some(self.enroll(&row,&parse(field(&row,"payload_json")?)?)?)
            }else{None};
            let state=if approve{"approved"}else{"denied"};
            self.run("UPDATE authorization_requests SET state=?,principal_id=? WHERE id=?",params![state,principal,id])?;
            let mut result=json!({"id":id,"state":state});if let Some(principal)=principal{result["device"]=json!(principal)}
            Ok(result)
        })
    }
    pub fn redeem(&self,kind:&str,subject:&str,v:&Value)->Result<Value>{
        self.atomic(||{
            let row=self.find_request(v["request_id"].as_str().unwrap_or(""),kind,subject,v)?;
            if row.is_null()||!matches!(row["state"].as_str(),Some("approved"|"redeemed"))||
                !v["code_verifier"].as_str().is_some_and(|s|crypto::valid_verifier(s)&&v["challenge"]==crypto::challenge(s))||
                !v["code"].as_str().is_some_and(|code|self.key().ok().and_then(|k|k["private"].as_str().map(|p|crypto::verify_code(p,&code_message(&row),code))).unwrap_or(false)){
                return Err(Error::Code("invalid_grant"))
            }
            if row["state"]=="redeemed"{
                // Existing approved identity only; do not silently re-enroll a revoked key.
                let id=field(&row,"principal_id")?;
                let active=if kind=="node"{self.computer(id)?}else{self.principal_row(id)?};
                if active.is_null(){return Err(Error::Code("invalid_grant"))}
                return self.projection(&row)
            }
            if !self.can_initiate(field(&row,"initiator")?,kind)?{return Err(Error::Code("invalid_grant"))}
            let principal=self.enroll(&row,&parse(field(&row,"payload_json")?)?)?;
            self.run("UPDATE authorization_requests SET state='redeemed',principal_id=? WHERE id=?",params![principal,field(&row,"id")?])?;
            Ok(json!({"id":row["id"],"state":"approved","device":principal}))
        })
    }
    pub fn request_policy(&self,actor:&Value,subject:&str,fields:&Value)->Result<Value>{
        self.atomic(||{
            let node=self.computer(subject)?;
            if node.is_null(){return Err(Error::Code("unknown_target"))}
            let mut preset=json!({});
            for k in ["inbound","can_control_peers","peer_targets"]{if let Some(v)=fields.get(k){preset[k]=v.clone()}}
            node_fields(&preset,&node)?;
            self.prune_enrollment()?;
            if self.scalar("SELECT count(*) FROM authorization_requests WHERE state='pending'",[])?>=24{return Err(Error::Code("hub_requests_full"))}
            let id=crypto::random_secret()?;let t=now();let payload=json!({"subject":subject,"label":actor["label"]});
            self.run("INSERT INTO authorization_requests VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",params![id,Option::<String>::None,"policy",field(actor,"id")?,subject,crypto::digest(&id),payload.to_string(),preset.to_string(),"pending",Option::<String>::None,t+LIFE,t])?;
            Ok(json!({"id":id,"state":"pending"}))
        })
    }
    pub fn pending(&self)->Result<Value>{
        let mut result=Vec::new();
        for row in self.all("SELECT * FROM authorization_requests WHERE state='pending' AND expires_at>? ORDER BY created_at",[now()])?{
            let value=parse(field(&row,"payload_json")?)?;let preset=parse(field(&row,"preset_json")?)?;
            let mut out=json!({"id":row["id"],"kind":row["kind"],"subject":row["subject"],"label":value["label"],"preset":preset,"expires_at":row["expires_at"]});
            if let Some(origin)=value.get("origin"){out["origin"]=origin.clone()}
            if let Some(key)=value["key"].as_str().filter(|s|!s.is_empty()){out["key_fingerprint"]=json!(crypto::digest(key))}
            if row["kind"]=="policy"{out["policy"]=preset}
            result.push(out);
        }
        Ok(json!(result))
    }
    pub fn windows(&self)->Result<Value>{Ok(json!(self.all("SELECT id,kind,subject,expires_at FROM enrollment_windows WHERE consumed=0 AND expires_at>?",[now()])?))}
    pub fn manage(&self,owner:&str,request:&str,intent:&Value)->Result<Value>{
        self.atomic(||{
            let action="hub_manage";
            let actor=self.principal(owner)?;
            if actor.is_null()||actor["scope"]!="control"{return Err(Error::Code("scope_required"))}
            let prior=self.mutation_prior(owner,request,action,intent)?;
            if !prior.is_null(){return Ok(prior)}
            let p=&intent["params"];let op=field(p,"op")?;
            let result=if op=="open_enrollment"{
                let empty=json!({});
                self.open_enrollment(owner,field(p,"kind")?,p.get("preset").unwrap_or(&empty),p["subject"].as_str().unwrap_or(""))?
            }else if op=="set_node"||op=="request_policy"{
                let target=intent["target"].as_str().or(p["target"].as_str()).ok_or(Error::Code("unknown_target"))?;
                let mut node=self.resolve(target)?;
                if node.is_null(){return Err(Error::Code("unknown_target"))}
                if actor["role"]!="owner"{
                    node["online"]=json!(true);node["inbound"]=json!("read");
                    if let Some(err)=policy::evaluate(&actor,&node,"read",&Value::Null){return Err(Error::Code(err))}
                    if op!="request_policy"{return Err(Error::Code("owner_required"))}
                    self.request_policy(&actor,field(&node,"id")?,p)?
                }else{
                    let keys:&[&str]=if op=="set_node"{&["alias","tags"]}else{&["inbound","can_control_peers","peer_targets"]};
                    let mut fields=json!({});
                    for k in keys{if let Some(v)=p.get(*k){fields[*k]=v.clone()}}
                    let n=self.set_node(target,&fields)?;
                    json!({"computer_id":n["id"],"alias":n["alias"]})
                }
            }else{return Err(Error::Code("invalid_args"))};
            let packet=json!({"content":[{"type":"text","text":result.to_string()}],"isError":false});
            self.mutation_save(owner,request,action,intent,&packet)
        })
    }
}
