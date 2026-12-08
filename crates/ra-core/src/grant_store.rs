use super::Ledger;
use crate::error::{Error, Result};
use crate::wire::{required, string};
use rusqlite::{Connection, OptionalExtension, Params, Row, TransactionBehavior, params, types::ValueRef};
use serde_json::{Value, json};
use uuid::Uuid;

const RETENTION: i64 = 7 * 86_400_000;

fn field<'a>(args: &'a Value, key: &str) -> Result<&'a str> { required(args,key) }

fn number(args: &Value, key: &str) -> Result<i64> {
    args[key].as_i64().filter(|value| *value >= 0).ok_or(Error::invalid("invalid_workspace_time"))
}

fn row_json(row: &Row<'_>) -> rusqlite::Result<Value> {
    let mut object = serde_json::Map::new();
    for (index,name) in row.as_ref().column_names().into_iter().enumerate() {
        let value = match row.get_ref(index)? {
            ValueRef::Null => Value::Null,
            ValueRef::Integer(value) => json!(value),
            ValueRef::Text(value) => json!(std::str::from_utf8(value)
                .map_err(|error| rusqlite::Error::FromSqlConversionFailure(index,rusqlite::types::Type::Text,Box::new(error)))?),
            other => return Err(rusqlite::Error::InvalidColumnType(index,name.into(),other.data_type())),
        };
        object.insert(name.into(),value);
    }
    Ok(Value::Object(object))
}

fn one(db: &Connection, sql: &str, parameters: impl Params) -> Result<Option<Value>> {
    Ok(db.prepare_cached(sql)?.query_row(parameters,row_json).optional()?)
}

fn rows(db: &Connection, sql: &str, parameters: impl Params) -> Result<Value> {
    let mut stmt = db.prepare_cached(sql)?;
    let collected = stmt.query_map(parameters,row_json)?
        .collect::<std::result::Result<Vec<_>,_>>()?;
    Ok(json!(collected))
}

fn activation(db: &Connection, device: &str, origin: &str, id: &str) -> Result<Option<Value>> {
    one(db,"SELECT * FROM workspace_activations WHERE device=?1 AND origin=?2 AND id=?3",params![device,origin,id])
}

fn operation(db: &Connection, device: &str, origin: &str, id: &str) -> Result<Option<Value>> {
    one(db,"SELECT * FROM workspace_operations WHERE device=?1 AND origin=?2 AND id=?3",params![device,origin,id])
}

fn activation_scope(db: &Connection, device: &str, origin: &str, args: &Value) -> Result<Option<Value>> {
    one(db,"SELECT * FROM workspace_activations WHERE device=?1 AND origin=?2 AND node=?3 AND workspace=?4",
        params![device,origin,field(args,"node")?,field(args,"workspace")?])
}

fn verify_action(db: &Connection, device: &str, origin: &str, args: &Value, now: i64) -> Result<Value> {
    let row = activation(db,device,origin,field(args,"activationId")?)?
        .ok_or(Error::invalid("activation_required"))?;
    if row["node"] != args["node"] || row["workspace"] != args["workspace"] {
        return Err(Error::invalid("activation_required"));
    }
    let actions: Value = serde_json::from_str(field(&row,"actions")?)
        .map_err(|_| Error::invalid("journal_unavailable"))?;
    if !row["revoked_at"].is_null() || number(&row,"expires_at")? <= now
        || !actions.as_array().is_some_and(|actions| actions.contains(&args["action"]))
    {
        return Err(Error::invalid("action_not_activated"));
    }
    Ok(row)
}

fn prune(db: &Connection, now: i64) -> Result<i64> {
    let floor: i64 = db.query_row("SELECT value FROM workspace_metadata WHERE key='admission_floor'",[],|r| r.get(0))?;
    if floor < 0 { return Err(Error::invalid("journal_unavailable")); }
    let cutoff = floor.max(now-RETENTION);
    if cutoff > floor {
        db.execute("DELETE FROM workspace_operations WHERE finished_at<?1 AND CAST(substr(id,1,13) AS INTEGER)<?1",[cutoff])?;
        db.execute("DELETE FROM workspace_activations WHERE coalesce(revoked_at,expires_at)<?1",[cutoff])?;
        db.execute("UPDATE workspace_metadata SET value=?1 WHERE key='admission_floor'",[cutoff])?;
    }
    Ok(cutoff)
}

fn can_activate(db: &Connection, device: &str, origin: &str, args: &Value, now: i64) -> Result<()> {
    if let Some(current) = activation_scope(db,device,origin,args)? {
        if current["revoked_at"].is_null() && number(&current,"expires_at")? > now
            && number(&current,"uses")? < number(&current,"max_uses")?
        {
            return Err(Error::invalid("activation_exists"));
        }
    }
    Ok(())
}

fn reserve(db: &Connection, device: &str, origin: &str, args: &Value, now: i64) -> Result<Value> {
    let activation = verify_action(db,device,origin,args,now)?;
    if activation["binding_key"] != args["bindingKey"] { return Err(Error::invalid("binding_stale")); }
    let id = field(args,"id")?;
    let request_hash = field(args,"request_hash")?;
    if request_hash.len()!=64 || !request_hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(Error::invalid("invalid_grant_receipt_digest"));
    }
    if let Some(known) = operation(db,device,origin,id)? {
        if known["request_hash"] != request_hash { return Err(Error::invalid("operation_id_conflict")); }
        return Ok(json!({"row":known,"replay":true}));
    }
    let uses = number(&activation,"uses")?;
    let max_uses = number(&activation,"max_uses")?;
    if uses >= max_uses { return Err(Error::invalid("activation_exhausted")); }
    let issued = id.get(..13).and_then(|v| v.parse::<i64>().ok()).ok_or(Error::invalid("operation_id_out_of_window"))?;
    let floor = prune(db,now)?;
    if issued < now - 600_000 || issued > now + 60_000 || issued <= floor {
        return Err(Error::invalid("operation_id_out_of_window"));
    }
    let count: i64 = db.query_row("SELECT count(*) FROM workspace_operations",[],|row| row.get(0))?;
    if count >= 4096 { return Err(Error::invalid("journal_capacity")); }
    let activation_id = field(args,"activationId")?;
    db.execute("UPDATE workspace_activations SET uses=uses+1 WHERE id=?1",[activation_id])?;
    db.execute("INSERT INTO workspace_operations
        (device,origin,id,computer,app,thread,project,node,workspace,activation,action,request_hash,
            artifact_path,use_number,use_limit,state,reserved_at)
        VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,'RESERVED',?16)",
        params![device,origin,id,field(&args["evidence"],"computer")?,field(&args["evidence"],"app")?,
            field(&args["evidence"],"thread")?,string(&args["evidence"],"project"),field(args,"node")?,
            field(args,"workspace")?,activation_id,field(args,"action")?,request_hash,string(&args["evidence"],"artifact"),uses+1,max_uses,now])?;
    Ok(json!({"row":operation(db,device,origin,id)?,"replay":false}))
}

impl Ledger {
    pub fn recover_grant_uses(&mut self, now: i64) -> Result<()> {
        let tx = self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        prune(&tx,now)?;
        tx.execute("UPDATE workspace_operations SET state='UNKNOWN',finished_at=?1,error_code='relay_restarted'
            WHERE state IN ('RESERVED','STARTED')",[now])?;
        tx.commit()?;
        Ok(())
    }

    pub fn grants(&mut self, method: &str, args: &Value) -> Result<Value> {
        let device = field(args,"device")?;
        let origin = field(args,"origin")?;
        let id = || field(args,"id");
        let db = &self.db;
        match method {
            "activations" => return rows(db,"SELECT * FROM workspace_activations WHERE device=?1 AND origin=?2 ORDER BY verified_at DESC",params![device,origin]),
            "work" => return if let Some(id) = string(args,"id") {
                Ok(json!(operation(db,device,origin,id)?.into_iter().collect::<Vec<_>>()))
            } else {
                rows(db,"SELECT * FROM workspace_operations WHERE device=?1 AND origin=?2 ORDER BY reserved_at DESC,id DESC LIMIT 100",params![device,origin])
            },
            "can_activate" => { can_activate(db,device,origin,args,number(args,"now")?)?; return Ok(Value::Null); }
            "verify" => return verify_action(db,device,origin,args,number(args,"now")?),
            _ => (),
        }
        let now = number(args,"now")?;
        let tx = self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let reply = match method {
            "activate" => {
                prune(&tx,now)?;
                can_activate(&tx,device,origin,args,now)?;
                let node = field(args,"node")?;
                let workspace = field(args,"workspace")?;
                let actions = args["actions"].as_array().filter(|values| !values.is_empty())
                    .ok_or(Error::invalid("invalid_activation_limits"))?;
                let max_uses = number(args,"maxUses")?;
                let expires = number(args,"expiresAt")?;
                let verified = number(args,"verifiedAt")?;
                if actions.len() > 16 || !actions.iter().all(|value| value.as_str().is_some_and(|action|
                    !action.is_empty() && action.len() <= 96 &&
                    action.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"._:-".contains(&byte))))
                    || !(1..=100).contains(&max_uses) || expires <= now || expires > now + 86_400_000
                {
                    return Err(Error::invalid("invalid_activation_limits"));
                }
                tx.execute("DELETE FROM workspace_activations WHERE device=?1 AND origin=?2 AND node=?3 AND workspace=?4",
                    params![device,origin,node,workspace])?;
                let count: i64 = tx.query_row("SELECT count(*) FROM workspace_activations",[],|row| row.get(0))?;
                if count >= 512 { return Err(Error::invalid("activation_capacity")); }
                let activation_id = Uuid::new_v4().to_string();
                tx.execute("INSERT INTO workspace_activations VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,0,NULL)",
                    params![activation_id,device,origin,node,workspace,field(args,"bindingKey")?,args["actions"].to_string(),verified,expires,max_uses])?;
                json!(activation(&tx,device,origin,&activation_id)?)
            }
            "revoke" => {
                let id = id()?;
                if activation(&tx,device,origin,id)?.is_none() { return Err(Error::invalid("activation_missing")); }
                tx.execute("UPDATE workspace_activations SET revoked_at=?1 WHERE id=?2 AND revoked_at IS NULL",params![now,id])?;
                json!({"row":activation(&tx,device,origin,id)?,"inFlight":rows(&tx,
                    "SELECT * FROM workspace_operations WHERE device=?1 AND origin=?2 AND activation=?3 AND state='STARTED'
                     ORDER BY started_at DESC,id DESC",params![device,origin,id])?})
            }
            "reserve" => reserve(&tx,device,origin,args,now)?,
            "start" => {
                let id = id()?;
                let changed = tx.execute("UPDATE workspace_operations SET state='STARTED',started_at=?4
                    WHERE device=?1 AND origin=?2 AND id=?3 AND state='RESERVED'
                      AND EXISTS(SELECT 1 FROM workspace_activations WHERE id=workspace_operations.activation AND revoked_at IS NULL AND expires_at>?4)",
                    params![device,origin,id,now])?;
                if changed == 1 { Value::Null } else {
                    let rejected = tx.execute("UPDATE workspace_operations SET state='FAILED',finished_at=?4,error_code='action_not_activated'
                        WHERE device=?1 AND origin=?2 AND id=?3 AND state='RESERVED'",params![device,origin,id,now])?;
                    if rejected != 1 { return Err(Error::invalid("journal_unavailable")); }
                    json!(operation(&tx,device,origin,id)?)
                }
            }
            "finish" => {
                let id = id()?;
                let outcome = &args["outcome"];
                let state = field(outcome,"state")?;
                if !matches!(state,"SUCCEEDED"|"FAILED"|"UNKNOWN") { return Err(Error::invalid("invalid_workspace_outcome")); }
                let result = outcome.get("result").filter(|v| !v.is_null()).map(Value::to_string);
                let changed = tx.execute("UPDATE workspace_operations SET state=?4,finished_at=?5,result=?6,error_code=?7,peer_status=?8
                    WHERE device=?1 AND origin=?2 AND id=?3 AND state='STARTED'",
                    params![device,origin,id,state,now,result,string(outcome,"error"),outcome["peerStatus"].as_i64()])?;
                if changed != 1 { return Err(Error::invalid("journal_unavailable")); }
                json!(operation(&tx,device,origin,id)?)
            }
            _ => return Err(Error::invalid("method_not_found")),
        };
        tx.commit()?;
        Ok(reply)
    }
}
