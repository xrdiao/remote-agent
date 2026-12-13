//! Durable worker health. Only a confirmed, currently bound turn advances a sample.
//! Reserve the nudge before calling the driver, never replay an unconfirmed write.
use super::{Ledger, gates, mail, parse};
use crate::{Result, wire::{hash, required, string, timestamp}};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::HashMap, sync::LazyLock};
use uuid::Uuid;

#[derive(Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Policy {
    idle_timeout: u64,
    stuck_timeout: u64,
    stuck_patterns: Vec<String>,
    nudge: String,
    max_nudges: u32,
}

impl Default for Policy {
    fn default() -> Self {
        Self {
            idle_timeout: 900,
            stuck_timeout: 180,
            stuck_patterns: ["approval required", "waiting for input", "press enter", "等待审批", "请输入"]
                .into_iter().map(str::to_owned).collect(),
            nudge: "RA health check: report progress or ask the dispatcher for help. Do not bypass pending approval.".into(),
            max_nudges: 1,
        }
    }
}

static DEFAULT: LazyLock<Policy> = LazyLock::new(Policy::default);
static POLICIES: LazyLock<HashMap<String,Policy>> = LazyLock::new(|| {
    let Ok(raw) = std::env::var("RA_HEALTH_CONFIG") else {return HashMap::new()};
    serde_json::from_str(&raw).unwrap_or_else(|_| {
        eprintln!("invalid RA_HEALTH_CONFIG, using defaults");
        HashMap::new()
    })
});

pub(super) fn initialize(db:&Connection) -> Result<()> {
    db.execute_batch("CREATE TABLE IF NOT EXISTS worker_health (
        subject TEXT PRIMARY KEY, signature TEXT NOT NULL, status TEXT NOT NULL CHECK(json_valid(status))
    ) STRICT;")?;
    Ok(())
}

pub(super) fn status(db:&Connection, subject:&str) -> Result<Option<Value>> {
    Ok(db.query_row("SELECT status FROM worker_health WHERE subject=?1", [subject], |r| r.get(0)).optional()?)
}

/// Heartbeats prove liveness but do not dismiss a pending native interaction.
pub(super) fn activity(db: &Connection, sender: &str, kind: &str) -> Result<()> {
    if matches!(kind, "heartbeat" | "progress") {
        db.execute("DELETE FROM worker_health WHERE subject=?1 AND json_extract(status,'$.reason')='idle'", [sender])?;
    }
    Ok(())
}

fn signal(policy:&Policy, sample:&Value) -> (&'static str,String) {
    let output = sample["output"].as_str().unwrap_or_default();
    let prompt = &output[output.ceil_char_boundary(output.len().saturating_sub(4096))..];
    let normalized = prompt.to_lowercase();
    let pattern = policy.stuck_patterns.iter().position(|s| !s.is_empty() && normalized.contains(&s.to_lowercase()));
    let pending = &sample["pending"];
    if sample["state"] == "WAITING" || pending.is_object() || pattern.is_some() {
        ("stuck",hash(&json!(["stuck",pending["id"],pending["kind"],pattern])))
    } else {
        ("idle",hash(&json!(["idle",output.len(),prompt,sample["native_result_id"]])))
    }
}

fn evaluate(db:&Connection, policy:&Policy, subject:&str, row:&Value, sample:&Value, now:u64) -> Result<Option<Value>> {
    let (reason,signal) = signal(policy,sample);
    let sig = hash(&json!([row["operation_id"],row["native_turn_id"],row["native_message_id"],signal]));
    let timeout = if reason=="stuck" {policy.stuck_timeout} else {policy.idle_timeout};
    let previous: Option<Value> = db.query_row(
        "SELECT status FROM worker_health WHERE subject=?1 AND signature=?2",
        params![subject,sig], |r|r.get(0)).optional()?;
    let (state, effect) = if let Some(mut state) = previous {
        let since = state["last_action_at"].as_u64().or_else(||state["since"].as_u64()).unwrap_or(now);
        if state["phase"]=="escalated" || now.saturating_sub(since) < timeout.saturating_mul(1000) {
            return Ok(None);
        }
        let count = state["nudges"].as_u64().unwrap_or(0);
        state["last_action_at"]=json!(now);
        // Do not repeat a possible side effect on timeout or after a crash.
        if count >= u64::from(policy.max_nudges) || state["delivery"]=="UNKNOWN" || policy.nudge.trim().is_empty() {
            let key = format!("health:{subject}:{}",state["episode"].as_str().unwrap_or_default());
            let body = json!({"task_id":row["task_id"],"dispatch_id":row["dispatch_id"],"reason":reason,
                "nudges":count,"last_delivery":state["delivery"],"since":state["since"],
                "hint":"Review the worker and decide whether to open a gate, abandon an UNKNOWN dispatch or redispatch eligible work."});
            mail::notify(db,row,"escalation",&body.to_string(),&key)?;
            state["phase"]=json!("escalated");
            (state,None)
        } else {
            let id = Uuid::new_v4().to_string();
            state["phase"]=json!("nudged");
            state["nudge_id"]=json!(id);
            state["nudges"]=json!(count+1);
            state["delivery"]=json!("UNKNOWN");
            (state,Some(json!({"nudge_id":id,"subject":subject,"message":policy.nudge,
                "task":row,"authority":row["rust_dispatch"]["authority"]})))
        }
    } else {
        (json!({"phase":"watching","reason":reason,"since":now,"nudges":0,"episode":Uuid::new_v4().to_string()}),None)
    };
    db.execute("INSERT INTO worker_health VALUES(?1,?2,?3) ON CONFLICT(subject) DO UPDATE SET
        signature=excluded.signature,status=excluded.status", params![subject,sig,state])?;
    Ok(effect)
}

fn sample(db:&Connection,row:&Value,subject:&str,observation:&Value) -> Result<Option<Value>> {
    let app=required(row,"app")?;
    let policy=POLICIES.get(app).unwrap_or(&DEFAULT);
    let finished: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM worker_results WHERE task_id=?1 AND dispatch_id=?2)",
        params![required(row, "task_id")?, required(row, "dispatch_id")?], |r| r.get(0))?;
    if finished || gates::pending(db,"task",required(row,"task_id")?)? ||
        (string(row,"work_id").is_some() && gates::pending(db,"work",required(row,"work_id")?)?) {
        db.execute("DELETE FROM worker_health WHERE subject=?1",[subject])?;
        return Ok(None);
    }
    evaluate(db,policy,subject,row,observation,timestamp())
}

pub(super) fn task_sample(db:&Connection, task:&Value, attempt:&Value, observed:&Value) -> Result<Option<Value>> {
    if task["cancel_requested"]==true || task["rust_dispatch"]["authority"].is_null()
        || !matches!(string(observed,"state"), Some("RUNNING"|"WAITING"))
        || string(task,"native_message_id").is_none()
        || observed["native_generation_id"].is_string() && task["native_generation_id"].is_string()
           && observed["native_generation_id"] != task["native_generation_id"] {
        return Ok(None);
    }
    let id=required(task,"task_id")?;
    let mut row=task.clone();
    row["dispatch_id"]=attempt.clone();
    sample(db,&row,&format!("task:{id}"),observed)
}


impl Ledger {
    /// The persisted run owns the binding and grant. Caller-supplied observations
    /// cannot select a different native session or write a new prompt.
    pub fn fusion_health_sample(&mut self, input:&Value) -> Result<Option<Value>> {
        let tx=self.db.transaction()?;
        let device=required(input,"device_id")?;
        let key=hash(&json!([device,required(input,"run_id")?]));
        let raw:Option<String>=tx.query_row("SELECT payload FROM documents WHERE collection='workbench-v2' AND key=?1",
            [key],|r|r.get(0)).optional()?;
        let Some(raw)=raw else {return Ok(None)};
        let run=parse(raw)?;
        let find=|list:&str, id:&Value|run[list].as_array().and_then(|xs|xs.iter().find(|x|x["id"]==*id));
        let Some(attempt)=find("attempts",&input["dispatch_id"]) else {return Ok(None)};
        let Some(binding)=find("bindings",&attempt["bindingId"]) else {return Ok(None)};
        let Some(task)=find("tasks",&attempt["taskId"]) else {return Ok(None)};
        let native=&attempt["native"];
        if run["stopRequested"]==true || task["stopRequested"]==true || task["executor"]=="main"
            || !binding["remote"].is_null() || !attempt["nativeTerminal"].is_null()
            || attempt["kind"]!="task" || attempt["status"]!="running" || !attempt["endedAt"].is_null()
            || string(native,"turnId").is_none() || string(native,"messageId").is_none()
            || binding["threadId"]!=native["threadId"] || input["native"]!=*native
            || run["deviceId"]!=device {
            return Ok(None);
        }
        let dispatch=required(attempt,"id")?;
        let authority=&run["externalAuthority"];
        let mut row=json!({"task_id":task["id"],"dispatch_id":dispatch,"work_id":attempt["workId"],
            "device":device,"principal_id":string(authority,"principal_id").unwrap_or(device),
            "app":binding["app"],"window_id":binding["windowId"],"thread_id":binding["threadId"],
            "project":binding["project"]["root"], "native_request_id":dispatch, "operation_id":dispatch,
            "native_message_id":native["messageId"],"native_turn_id":native["turnId"],
            "native_generation_id":native["generationId"],"rust_dispatch":{"authority":authority}});
        // A batch submitted directly by an external principal can have no main attempt.
        if let Some(address) = string(attempt,"workId").and_then(|work| mail::coordinator(&run, work)) {
            row["notify_to"] = json!(address);
        }
        if authority.is_null() {
            row["rust_dispatch"]["authority"]=json!({"device_id":device,"principal_id":format!("pwa:{device}"),
                "authorization_ref":"paired-pwa","action":"fusion_submit","computer_id":run["computer"]});
        }
        let effect=sample(&tx,&row,&format!("dispatch:{dispatch}"),input)?;
        tx.commit()?;
        Ok(effect)
    }

    pub fn health_delivery(&mut self, effect:&Value, reply:&Value) -> Result<()> {
        if reply["nudge_id"] != effect["nudge_id"] || reply["thread_id"]!=effect["task"]["thread_id"] {
            return Ok(());
        }
        let Some(delivery @ ("ACKNOWLEDGED"|"QUEUED"|"REJECTED"))=string(reply,"delivery") else {return Ok(())};
        self.db.execute("UPDATE worker_health SET status=json_set(status,'$.delivery',?1)
            WHERE subject=?2 AND json_extract(status,'$.nudge_id')=?3 AND json_extract(status,'$.delivery')='UNKNOWN'",
            params![delivery,required(effect,"subject")?,required(effect,"nudge_id")?])?;
        Ok(())
    }
}


#[cfg(test)]
mod tests {
    use super::*;

    fn ledger() -> Ledger {
        let db = Connection::open_in_memory().unwrap();
        super::initialize(&db).unwrap();
        mail::initialize(&db).unwrap();
        gates::initialize(&db).unwrap();
        super::super::worker_results::initialize(&db).unwrap();
        Ledger { db, sqlite_settings: Value::Null }
    }

    #[test]
    fn native_feedback_activity_and_unconfirmed_nudge_do_not_repeat() {
        let ledger = ledger();
        let db = &ledger.db;
        let policy = Policy { idle_timeout: 2, stuck_timeout: 1, max_nudges: 2, ..Default::default() };
        let task = json!({"task_id":"feedback","app":"fixture-agent","native_turn_id":"turn","native_message_id":"message",
            "dispatch_id":"attempt","rust_dispatch":{"authority":{"principal_id":"pwa:maintainer",
                "device_id":"maintainer","authorization_ref":"ra-self-adaptation"}}});
        let subject = "task:feedback";
        let observe = |sample:&Value, at| evaluate(db,&policy,subject,&task,sample,at).unwrap();
        let idle = json!({"output":"building"});
        assert!(observe(&idle, 0).is_none());
        assert!(observe(&idle, 1_999).is_none());
        activity(db,subject,"heartbeat").unwrap();
        assert!(observe(&idle, 2_000).is_none());
        assert!(observe(&json!({"output":"finished build"}), 4_000).is_none());
        let prompt = json!({"output":"Press ENTER to continue"});
        assert!(observe(&prompt, 5_000).is_none());
        activity(db,subject,"progress").unwrap();
        assert!(observe(&prompt, 5_999).is_none());
        let effect = observe(&prompt, 6_000).unwrap();
        assert_eq!(effect["authority"]["authorization_ref"], "ra-self-adaptation");
        assert!(observe(&prompt, 7_000).is_none());
        assert!(observe(&prompt, 8_000).is_none());
        let state = status(db,subject).unwrap().unwrap();
        assert_eq!(state["phase"],"escalated");
        assert_eq!(state["nudges"],1);
        assert_eq!(state["delivery"],"UNKNOWN");
        assert_eq!(db.query_row("SELECT COUNT(*) FROM mail_inbox",[],|r|r.get::<_,u32>(0)).unwrap(), 1);
    }

    #[test]
    fn fusion_only_tracks_the_bound_worker_and_honors_an_open_work_gate() {
        let mut ledger = ledger();
        ledger.db.execute_batch("CREATE TABLE documents(collection TEXT,key TEXT,payload TEXT)").unwrap();
        let native = json!({"turnId":"turn","messageId":"msg","threadId":"thread"});
        let run = json!({"id":"run","deviceId":"owner","tasks":[{"id":"task","workId":"work"}],
            "bindings":[{"id":"binding","threadId":"thread","app":"fixture-agent","project":{"root":"/tmp/test"}}],
            "externalAuthority":{"principal_id":"coordinator","device_id":"owner","action":"fusion_submit"},
            "attempts":[{"id":"main","kind":"main","workExecutions":[{"workId":"work"}]},
                {"id":"attempt","workId":"work","taskId":"task","status":"running","kind":"task",
                 "bindingId":"binding","native":native}]});
        let key = hash(&json!(["owner","run"]));
        ledger.db.execute("INSERT INTO documents VALUES('workbench-v2',?1,?2)",params![key,run]).unwrap();
        let mut input = json!({"run_id":"run","device_id":"owner","dispatch_id":"attempt","native":native,
            "state":"WAITING","pending":{"id":"p","kind":"question"}});
        let subject = "dispatch:attempt";
        input["native"]["turnId"]=json!("stale");
        assert!(ledger.fusion_health_sample(&input).unwrap().is_none());
        assert!(status(&ledger.db,subject).unwrap().is_none());
        input["native"]=native;
        assert!(ledger.fusion_health_sample(&input).unwrap().is_none());
        assert_eq!(status(&ledger.db,subject).unwrap().unwrap()["reason"],"stuck");
        ledger.db.execute("UPDATE worker_health SET status=json_set(status,'$.since',0)",[]).unwrap();
        let effect = ledger.fusion_health_sample(&input).unwrap().unwrap();
        assert_eq!(effect["task"]["notify_to"],"dispatch:main");
        assert_eq!(effect["authority"]["principal_id"],"coordinator");
        ledger.db.execute("INSERT INTO decision_gates(kind,subject,id,device,principal,project,data)
            VALUES('work','work','test-gate','owner','coordinator','/tmp/test','{}')",[]).unwrap();
        assert!(ledger.fusion_health_sample(&input).unwrap().is_none());
        assert!(status(&ledger.db,subject).unwrap().is_none());
    }
}
