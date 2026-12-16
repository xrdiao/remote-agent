use crate::error::{Error, Result};
use crate::wire::{Authority, request_key, required, string, timestamp};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

use crate::driver_catalog::catalog;

struct Report {
    generation: String,
    revision: u64,
    at: u64,
    holders: Vec<Value>,
    waiters: Vec<Value>,
    complete: bool,
}

struct Claim {
    owner: [String; 4],
    binding: Value,
    expires: u64,
}

pub struct Capacity {
    reports: HashMap<[String; 4], Report>,
    claims: HashMap<String, Claim>,
    replays: HashMap<([String; 4], String), (Value, Value)>,
    limit: u64,
    durable: HashMap<(String,String),HashSet<String>>,
    shared: HashMap<String,HashSet<String>>,
    fusion_workers: HashMap<String,HashSet<String>>,
    shared_sessions: HashSet<(String,String)>,
    fusion_worker_limit: u64,
}

fn domain(auth: Authority<'_>, args: &Value) -> Result<[String; 4]> {
    let app = required(args, "app")?;
    if !catalog().supports(app) {
        return Err(Error::invalid("invalid_app"));
    }
    Ok([auth.principal_id.to_string(), auth.device_id.to_string(), app.to_string(), required(args, "source")?.to_string()])
}

fn address(row: &Value) -> Option<&str> {
    string(row, "threadId").or_else(|| string(row, "thread_id"))
}

impl Capacity {
    pub fn new(limit: u64, fusion_worker_limit: u64) -> Self {
        Self { reports: HashMap::new(), claims: HashMap::new(), replays: HashMap::new(), limit,
            durable: HashMap::new(), shared: HashMap::new(), fusion_workers: HashMap::new(),
            shared_sessions: HashSet::new(), fusion_worker_limit }
    }

    fn occupied(&self, device: &str, app: &str) -> HashSet<String> {
        let now = timestamp();
        let mut seats = HashSet::new();
        for (owner, report) in self.reports.iter().filter(|(key, _)| key[1] == device && key[2] == app) {
            for holder in &report.holders {
                if holder["status"] == "UNKNOWN" || holder["occupies"] == false {
                    continue;
                }
                if let Some(thread) = address(holder) {
                    seats.insert(format!("session:{thread}"));
                } else if let Some(id) = string(holder, "id") {
                    seats.insert(format!("holder:{}:{}:{}:{id}", owner[1], owner[0], owner[3]));
                }
            }
        }
        for (id, claim) in self.claims.iter().filter(|(_, row)| row.owner[1] == device && row.owner[2] == app && row.expires > now) {
            if let Some(thread) = address(&claim.binding) {
                seats.insert(format!("session:{thread}"));
            } else {
                seats.insert(format!("claim:{id}"));
            }
        }
        seats
    }

    pub fn set_durable(&mut self, rows: Vec<(String,String,String,bool)>, shared: Vec<(String,String,String)>)
        -> HashMap<String,HashSet<String>> {
        let mut visible = HashMap::new();
        self.durable.clear();
        self.shared.clear();
        self.fusion_workers.clear();
        self.shared_sessions.clear();
        for (app, seat, pool) in shared {
            if seat.starts_with("session:") { self.shared_sessions.insert((app.clone(), seat.clone())); }
            match pool.as_str() {
                "ordinary" => { self.shared.entry(app).or_default().insert(seat); }
                "fusion" => { self.fusion_workers.entry(app).or_default().insert(seat); }
                _ => (),
            }
        }
        for (device,app,seat,owned) in rows {
            if owned { visible.entry(app.clone()).or_insert_with(HashSet::new).insert(seat.clone()); }
            self.durable.entry((device,app)).or_default().insert(seat);
        }
        visible
    }

    fn all_occupied(&self, device: &str, app: &str) -> HashSet<String> {
        let mut occupied = self.occupied(device,app);
        if let Some(shared) = self.shared.get(app) { occupied.extend(shared.iter().cloned()); }
        if let Some(durable) = self.durable.get(&(device.to_owned(),app.to_owned())) {
            occupied.extend(durable.iter().cloned());
        }
        occupied
    }

    pub fn dispatch_constraints(&self) -> Value {
        let domains: HashSet<_> = self.reports.keys().map(|key| (&key[1],&key[2]))
            .chain(self.claims.values().map(|claim| (&claim.owner[1],&claim.owner[2]))).collect();
        let mut occupied = Vec::new();
        let mut incomplete = Vec::new();
        for (device,app) in domains {
            occupied.extend(self.occupied(device,app).into_iter().map(|seat| json!([device,app,seat])));
            if self.reports.iter().any(|(owner, report)| owner[1] == *device && owner[2] == *app && !report.complete) {
                incomplete.push(json!([device,app]));
            }
        }
        json!({"occupied":occupied,"incomplete":incomplete})
    }

    pub fn snapshot(&self, device: &str, app: Option<&str>) -> Value {
        let rows: Vec<Value> = catalog().active().iter().map(String::as_str).filter(|id| app.is_none_or(|requested| *id == requested)).map(|id| {
            let in_use = self.all_occupied(device,id).len() as u64;
            let complete = self.reports.iter().filter(|(owner, _)| owner[1] == device && owner[2] == id).all(|(_, report)| report.complete);
            json!({"app":id,"limit":self.limit,"inUse":in_use,"available":self.limit.saturating_sub(in_use),"complete":complete})
        }).collect();
        json!({"capacity": rows})
    }

    pub fn host_snapshot(&self, device: &str, app: Option<&str>, visible: &HashMap<String,HashSet<String>>) -> Value {
        let mut snapshot = self.snapshot(device, app);
        for row in snapshot["capacity"].as_array_mut().expect("snapshot capacity rows") {
            let id = row["app"].as_str().expect("snapshot app ID");
            let devices: HashSet<_> = self.durable.keys().filter(|(_, app)| app == id).map(|(owner, _)| owner.as_str())
                .chain(self.reports.keys().filter(|owner| owner[2] == id).map(|owner| owner[1].as_str()))
                .chain(self.claims.values().filter(|claim| claim.owner[2] == id).map(|claim| claim.owner[1].as_str()))
                .collect();
            let mut occupied = self.shared.get(id).cloned().unwrap_or_default();
            for owner in devices {
                occupied.extend(self.all_occupied(owner, id));
            }
            let complete = self.reports.iter().filter(|(owner, _)| owner[2] == id).all(|(_, report)| report.complete);
            let fusion_in_use = self.fusion_workers.get(id).map_or(0, |seats| seats.len() as u64);
            // Count each session once even when a report and a task describe the same seat.
            if !occupied.is_empty() {
                let mut sources = json!({});
                let tasks: HashSet<_> = self.durable.iter().filter(|((_,app),_)| app == id)
                    .flat_map(|(_,seats)| seats.iter()).collect();
                let mine = visible.get(id).map_or(0, HashSet::len);
                let shared = self.shared.get(id).map_or(0, |seats| seats.iter().filter(|s| !tasks.contains(s)).count());
                for (key,n) in [("caller_tasks",mine),("other_tasks",tasks.len()-mine),
                    ("shared",shared),("claims_or_reports",occupied.len()-tasks.len()-shared)] {
                    if n > 0 { sources[key] = json!(n); }
                }
                row["seatSources"] = sources;
            }
            row["hostInUse"] = json!(occupied.len());
            row["hostComplete"] = json!(complete);
            row["fusionWorkers"] = json!({"limit":self.fusion_worker_limit,"inUse":fusion_in_use,
                "available":self.fusion_worker_limit.saturating_sub(fusion_in_use),"complete":true});
        }
        snapshot
    }

    pub fn report(&mut self, auth: Authority<'_>, args: &Value) -> Result<Value> {
        let owner = domain(auth, args)?;
        let app = owner[2].clone();
        let generation = required(args, "source_generation")?;
        let revision = args["revision"].as_u64().ok_or(Error::invalid("invalid_capacity_report"))?;
        let at = args["observed_at"].as_u64().ok_or(Error::invalid("invalid_capacity_report"))?;
        let holders = args["holders"].as_array().ok_or(Error::invalid("invalid_capacity_report"))?;
        let waiters = args["waiters"].as_array().ok_or(Error::invalid("invalid_capacity_report"))?;
        let complete = args["complete"].as_bool().ok_or(Error::invalid("invalid_capacity_report"))?;
        let recorded = !self.reports.get(&owner).is_some_and(|prior| {
            if prior.generation == generation { prior.revision >= revision } else { prior.at >= at }
        });
        if recorded {
            self.reports.insert(owner, Report { generation: generation.to_string(), revision, at,
                holders: holders.clone(), waiters: waiters.clone(), complete });
        }
        let mut response = self.snapshot(auth.device_id,Some(&app));
        response["recorded"] = json!(recorded);
        Ok(response)
    }

    pub fn claim(&mut self, auth: Authority<'_>, args: &Value) -> Result<Value> {
        let owner = domain(auth, args)?;
        let app = &owner[2];
        let request = request_key(args)?;
        let action = required(args, "action")?;
        let key = (owner.clone(), request.to_string());
        if let Some((intent, response)) = self.replays.get(&key) {
            if intent != args { return Err(Error::invalid("operation_id_conflict")); }
            return Ok(response.clone());
        }
        let mut reply = match action {
            "release" => {
                let id = required(args, "claim_id")?;
                if !self.claims.get(id).is_some_and(|claim| claim.owner == owner) {
                    return Err(Error::invalid("dispatch_claim_not_found"));
                }
                self.claims.remove(id);
                json!({"admitted": true, "claim_id": id})
            }
            "reserve" => {
                let id = required(args, "waiter_id")?;
                let active = self.all_occupied(auth.device_id,app);
                let sources: Vec<_> = self.reports.iter().filter(|(key, _)| key[1] == auth.device_id && key[2] == *app).collect();
                let first = sources.iter().flat_map(|(scope, report)| report.waiters.iter().map(move |row| (scope, row)))
                    .min_by_key(|(_, row)| (row["order"].as_i64().unwrap_or_default(), string(row, "id")));
                let binding = &args["native_ref"];
                if sources.iter().any(|(_, report)| !report.complete) {
                    json!({"admitted":false, "reason":"dispatch_capacity_unconfirmed"})
                } else if active.len() as u64 >= self.limit {
                    json!({"admitted":false, "reason":"dispatch_capacity_full"})
                } else if first.is_some_and(|(scope, row)| **scope != owner || string(row,"id") != Some(id)) {
                    json!({"admitted":false, "reason":"dispatch_queue_pending"})
                } else if address(binding).is_some_and(|thread| {
                    let seat = format!("session:{thread}");
                    self.shared_sessions.contains(&(app.clone(), seat.clone())) || active.contains(&seat)
                        || self.durable.iter().any(|((_, held_app), seats)| held_app == app && seats.contains(&seat))
                        || self.dispatch_constraints()["occupied"].as_array().is_some_and(|rows|
                            rows.iter().any(|row| row[1] == *app && row[2] == seat))
                }) {
                    json!({"admitted":false, "reason":"session_busy_or_waiting"})
                } else {
                    let claim_id = Uuid::new_v4().to_string();
                    let expires = timestamp() + 20000;
                    self.claims.insert(claim_id.clone(), Claim { owner: owner.clone(), binding: binding.clone(), expires });
                    json!({"admitted":true, "claim_id":claim_id, "expires_at":expires})
                }
            }
            _ => return Err(Error::invalid("invalid_dispatch_claim")),
        };
        reply["capacity"] = self.snapshot(auth.device_id,Some(app))["capacity"].clone();
        self.replays.insert(key, (args.clone(), reply.clone()));
        Ok(reply)
    }
}
