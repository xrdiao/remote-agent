//! Narrow in-process Node host binding. Domain transactions live in Rust.
//! No generic SQL interface or second store is exposed.
use crate::{Store,Error,Result,crypto,policy,authority};
use crate::store::{str_at,field,int};
use napi_derive::napi;
use napi::JsFunction;
use napi::bindgen_prelude::Buffer;
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use serde_json::{Value,json};
use std::{collections::BTreeMap, sync::{Arc, RwLock, mpsc::{self, SyncSender, TrySendError}}};

fn run<T>(r:Result<T>)->napi::Result<T>{r.map_err(|e|napi::Error::from_reason(e.code()))}
fn parse(input:&str)->napi::Result<Value>{serde_json::from_str(input).map_err(|_|napi::Error::from_reason("invalid_hub_args"))}
fn text(r:Result<Value>)->napi::Result<String>{run(r).map(|v|v.to_string())}
type Reply = ThreadsafeFunction<String>;
struct Projection {
    payload: Arc<str>,
    policies: BTreeMap<String, String>,
}

struct Snapshot {
    revision: u32,
    policy_epoch: u32,
    projection: Projection,
}

enum Job {
    Call(String, String, Reply),
    Close(Reply),
}

fn projected_key(store: &Store) -> Result<Value> {
    let mut key = store.key()?;
    key["private"] = json!(crypto::node_private_key(field(&key, "private")?)?);
    Ok(key)
}

fn projection(store: &Store) -> Result<Projection> {
    let key = projected_key(store)?;
    let computers = store.computers()?;
    let principals = store.principals()?;
    let mut admins = serde_json::Map::new();
    let mut grants = serde_json::Map::new();
    let mut policies = BTreeMap::from([("hub".into(), field(&key, "public")?.into())]);
    for node in computers.as_array().into_iter().flatten() {
        policies.insert(format!("node:{}",field(node,"id")?), json!([
            node["public"],node["alias"],node["tags"],node["inbound"],node["can_control_peers"],node["peer_targets"]
        ]).to_string());
    }
    for actor in principals.as_array().into_iter().flatten() {
        let id = field(actor, "id")?;
        match actor["role"].as_str() {
            Some("owner") => {
                let owner = store.admin(id)?;
                policies.insert(format!("actor:{id}"), json!([owner["public"],owner["origin"]]).to_string());
                admins.insert(id.to_owned(), owner);
            }
            Some("agent") => {
                grants.insert(id.to_owned(), store.grant(id)?);
                policies.insert(format!("actor:{id}"), json!([actor["scope"],actor["targets"]]).to_string());
            }
            _ => {}
        }
    }
    let payload = json!({"key":key, "computers":computers,
        "principals":principals,"admins":admins,"adminIds":store.admin_ids()?,
        "grants":grants,"agentClients":store.grants()?,"epoch":store.epoch()?}).to_string().into();
    Ok(Projection { payload, policies })
}

fn refreshes_projection(method: &str) -> bool {
    matches!(method,"administer"|"updateManifest"|"redeem"|"manage")
}

fn reply(callback: Reply, result: napi::Result<String>) {
    callback.call(result, ThreadsafeFunctionCallMode::NonBlocking);
}

#[napi]
pub struct NativeHubStore {
    queue: Option<SyncSender<Job>>,
    snapshot: Arc<RwLock<Snapshot>>,
    initial_recovery: Option<String>,
}
#[napi]
impl NativeHubStore {
    #[napi(constructor)]
    pub fn new(file:String,initialize:bool)->napi::Result<Self>{
        let store = run(Store::open(std::path::Path::new(&file), initialize))?;
        let initial_recovery = store.initial_recovery.clone();
        let snapshot = Arc::new(RwLock::new(Snapshot {
            revision: 1, policy_epoch: 0, projection: run(projection(&store))?,
        }));
        let published = Arc::clone(&snapshot);
        let (queue, jobs) = mpsc::sync_channel(128);
        std::thread::Builder::new().name("ra-hub-sqlite".into()).spawn(move || {
            let store = store;
            while let Ok(job) = jobs.recv() {
                let (method, input, callback) = match job {
                    Job::Call(method, input, callback) => (method, input, callback),
                    Job::Close(callback) => {
                        drop(store);
                        reply(callback, Ok("null".into()));
                        return;
                    }
                };
                let result = parse(&input).and_then(|args| {
                    if !refreshes_projection(&method) {
                        return text(call(&store, &method, &args));
                    }
                    // Commit the authoritative rows before publishing the read projection.
                    let (value, next) = run(store.atomic(|| {
                        let value = call(&store, &method, &args)?;
                        Ok((value, projection(&store)?))
                    }))?;
                    let current = published.read().expect("Hub projection lock");
                    if next.payload != current.projection.payload {
                        let policy_changed = current.projection.policies.iter().any(|(id, rule)| next.policies.get(id) != Some(rule));
                        let next = Snapshot { revision: current.revision.wrapping_add(1),
                            policy_epoch: current.policy_epoch.wrapping_add(u32::from(policy_changed)), projection: next };
                        drop(current);
                        *published.write().expect("Hub projection lock") = next;
                    }
                    Ok(value.to_string())
                });
                reply(callback, result);
            }
        }).map_err(|_| napi::Error::from_reason("hub_storage_unavailable"))?;
        Ok(Self { queue: Some(queue), snapshot, initial_recovery })
    }
    #[napi]
    pub fn initial_recovery(&self) -> Option<String> { self.initial_recovery.clone() }
    #[napi]
    pub fn snapshot(&self, revision: u32) -> Option<String> {
        let current = self.snapshot.read().expect("Hub projection lock");
        if current.revision == revision { return None; }
        let (version, policy_epoch, payload) = (current.revision, current.policy_epoch, Arc::clone(&current.projection.payload));
        drop(current);
        Some(format!("[{version},{policy_epoch},{payload}]"))
    }
    #[napi]
    pub fn close(&mut self, callback: JsFunction) -> napi::Result<()> {
        let callback = callback.create_threadsafe_function(1, |context| Ok(vec![context.value]))?;
        self.send(Job::Close(callback))?;
        self.queue.take();
        Ok(())
    }
    #[napi]
    pub fn call(&self, method: String, input: String, callback: JsFunction) -> napi::Result<()> {
        let callback = callback.create_threadsafe_function(1, |context| Ok(vec![context.value]))?;
        self.send(Job::Call(method,input,callback))
    }
}

impl NativeHubStore {
    fn send(&self, job: Job) -> napi::Result<()> {
        self.queue.as_ref().ok_or_else(|| napi::Error::from_reason("hub_storage_closed"))?
            .try_send(job).map_err(|error| napi::Error::from_reason(match error {
                TrySendError::Full(_) => "hub_storage_busy",
                TrySendError::Disconnected(_) => "hub_storage_closed",
            }))
    }
}
fn call(s:&Store,m:&str,a:&Value)->Result<Value>{
    let st=|i:usize|str_at(&a[i]);
    let opt=|i:usize|a[i].as_str();
    let boolean=|i:usize|a[i].as_bool().ok_or(Error::Code("invalid_hub_args"));
    let n=|i:usize|int(&a[i]);
    if !a.is_array(){return Err(Error::Code("invalid_hub_args"))}
    match m{
        "administer"=>s.administer(&a[0],st(1)?,&a[2]),
        "updateManifest"=>s.update_manifest(st(0)?,&a[1]),
        "routeReceipt"=>s.route_receipt(st(0)?,opt(1),opt(2),opt(3)),
        "findOperation"=>s.find_operation(st(0)?,st(1)?,opt(2),opt(3),opt(4)),
        "ownsTask"=>Ok(json!(s.owns_task(st(0)?,st(1)?,st(2)?)?)),
        "taskTargets"=>s.task_targets(st(0)?),
        "pruneTaskIndex"=>Ok(json!(s.prune_task_index()?)),
        "indexSnapshotTasks"=>Ok(json!(s.index_tasks(&a[0],st(1)?)?)),
        "bindOperation"=>Ok(json!(s.bind_operation(&a[0],st(1)?,opt(2))?)),
        "markUnapplied"=>Ok(json!(s.mark_unapplied(&a[0])?)),
        "reserve"=>s.reserve(st(0)?,st(1)?,st(2)?,opt(3),st(4)?,&a[5],boolean(6)?,opt(7),opt(8)),
        "openEnrollment"=>s.open_enrollment(field(&a[0],"id")?,st(1)?,&a[2],st(3)?),
        "requestEnrollment"=>s.request_enrollment(st(0)?,st(1)?,&a[2]),
        "enrollmentStatus"=>s.enrollment_status(st(0)?,st(1)?,st(2)?,&a[3]),
        "redeem"=>s.redeem(st(0)?,st(1)?,&a[2]),
        "pending"=>s.pending(),
        "windows"=>s.windows(),
        "sequence"=>Ok(json!(s.sequence()?)),
        "oldest"=>Ok(json!(s.oldest()?)),
        "scan"=>s.scan(n(0)?,n(1)?),
        "append"=>s.append(st(0)?,st(1)?,&a[2],opt(3),opt(4)),
        "offset"=>Ok(json!(s.offset(st(0)?,st(1)?)?)),
        "ingest"=>s.ingest(st(0)?,st(1)?,n(2)?,n(3)?,&a[4]),
        "subscriptions"=>s.subscriptions(st(0)?),
        "subscription"=>s.subscription(opt(0).unwrap_or("")),
        "mutateSubscription"=>s.mutate_subscription(st(0)?,st(1)?,&a[2]),
        "manage"=>s.manage(st(0)?,st(1)?,&a[2]),
        "scheduleSave"=>s.schedule_save(&a[0]),
        "scheduleGet"=>s.schedule_get(st(0)?),
        "scheduleActive"=>s.schedule_active(),
        "scheduleList"=>s.schedule_list(st(0)?,st(1)?),
        "agentMailbox"=>s.agent_mailbox(st(0)?,st(1)?,&a[2]),
        "agentGraph"=>s.agent_graph(a[0].as_i64()),
        "agentGraphHistory"=>s.agent_graph_history(st(0)?,a[1].as_i64()),
        "channelRoutes" if a.as_array().is_some_and(Vec::is_empty)=>s.channel_routes(),
        "channelRoutes"=>s.channel_publish_routes(st(0)?),
        "channelRecipient"=>Ok(json!(s.channel_recipient(st(0)?,st(1)?,st(2)?)?)),
        "publishChannelNotice"=>s.publish_channel_notice(st(0)?,&a[1]),
        _=>Err(Error::Code("unsupported_hub_method"))
    }
}
#[napi(js_name="policyJson")]
pub fn policy_json(input:String)->napi::Result<String>{
    let v=parse(&input)?;
    let result=policy::evaluate(&v[0],&v[1],v[2].as_str().unwrap_or(""),&v[3]);
    Ok(json!(result).to_string())
}
#[napi(js_name="directoryMatrix")]
pub fn directory_matrix(input:String)->napi::Result<Buffer>{
    let a=parse(&input)?;
    Ok(policy::directory_matrix(&a[0],&a[1]).into())
}
#[napi(js_name="sourceDigest")]
pub fn source_digest()->String { env!("RA_HUB_SOURCE_SHA256").into() }
#[napi(js_name="authorityJson")]
pub fn authority_json(method:String,input:String)->napi::Result<String>{
    let a=parse(&input)?;
    let result=match method.as_str(){
        "check"=>Ok(json!(authority::check(&a[0],&a[1],a[2].as_str().unwrap_or(""),&a[3],&a[4],&a[5],&a[6],a[7]==true))),
        "issue"=>authority::issue(&a[0],&a[1],&a[2],&a[3],&a[4],a[5].as_str().unwrap_or("")).map(|s|json!(s)),
        "decode"=>Ok(json!(authority::decode(a[0].as_str().unwrap_or(""),a[1].as_str().unwrap_or("")))),
        "delegated"=>Ok(json!(authority::delegated_subject(&a[0],&a[1],&a[2]))),
        "execution"=>Ok(json!(authority::execution_subject(&a[0],a[1].as_str().unwrap_or("")))),
        _=>Err(Error::Code("unsupported_hub_method"))
    };text(result)
}
#[napi(js_name="signFrame")]
pub fn sign_frame(purpose:String,nonce:String,payload:String,private:String)->napi::Result<String>{
    let p=parse(&payload)?;run(crypto::sign_frame(&purpose,&nonce,&p,&private))
}
#[napi(js_name="verifyFrame")]
pub fn verify_frame(purpose:String,nonce:String,payload:String,proof:String,public:String)->napi::Result<bool>{
    let p=parse(&payload)?;Ok(crypto::verify_frame(&purpose,&nonce,&p,&proof,&public))
}
