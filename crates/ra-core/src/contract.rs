use crate::error::{Error, Result};
use crate::wire::{Authority, string};
use serde_json::{Value, json};
use std::sync::LazyLock;

static TASK_SCHEMA: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../../schemas/kernel/task.json")).expect("embedded task schema")
});
static OPERATION_SCHEMA: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../../schemas/kernel/operation.json")).expect("embedded operation schema")
});

pub fn check_transition(entity: &str, from: &str, to: &str) -> Result<()> {
    let (schema, invalid_state, invalid_transition) = match entity {
        "task" => (&*TASK_SCHEMA, "invalid_task_state", "invalid_task_state_transition"),
        "operation" => (&*OPERATION_SCHEMA, "invalid_operation_state", "invalid_operation_state_transition"),
        _ => return Err(Error::invalid("invalid_transition_entity")),
    };
    let graph = &schema["x-transitions"];
    let outgoing = graph[from].as_array().ok_or(Error::invalid(invalid_state))?;
    if !graph[to].is_array() {
        return Err(Error::invalid(invalid_state));
    }
    if from != to && !outgoing.iter().any(|next| next.as_str() == Some(to)) {
        return Err(Error::invalid(invalid_transition));
    }
    Ok(())
}

pub fn set_task_state(row: &mut Value, next: &str) -> Result<()> {
    let current = row["state"].as_str().ok_or(Error::invalid("invalid_task_state"))?;
    check_transition("task", task_state(current)?, task_state(next)?)?;
    row["state"] = json!(next);
    Ok(())
}

pub fn task_state(state: &str) -> Result<&'static str> {
    TASK_SCHEMA["x-legacy-task-state-map"][state].as_str().ok_or(Error::invalid("invalid_task_state"))
}

pub fn operation_state(state: &str) -> Result<&'static str> {
    if state == "RECEIVED" {
        return Ok("RECEIVED");
    }
    OPERATION_SCHEMA["x-legacy-receipt-state-map"][state]
        .as_str()
        .ok_or(Error::invalid("invalid_operation_state"))
}

pub fn task_phase(row: &Value) -> &'static str {
    match row["state"].as_str().unwrap_or_default() {
        "COMPLETED" | "FAILED" | "CANCELLED" => "finished",
        "UNKNOWN" => "unknown",
        "WAITING" => "waiting",
        "ACKNOWLEDGED" if row["native_queued"] == true => "native_queued",
        "RUNNING" | "ACKNOWLEDGED" => "executing",
        "QUEUED" if row["rust_dispatch"].is_object()
            || row.get("dispatch_intent").is_some_and(|value| !value.is_null()) => "awaiting_dispatch",
        "QUEUED" => "awaiting_start",
        _ => "dispatching",
    }
}

pub fn valid_scope(row: &Value, authority: Authority<'_>) -> bool {
    authority.workspace_scope.is_none_or(|scope| {
        string(row, "project_scope").or_else(|| string(row, "project")) == Some(scope)
    })
}

fn reference(row: &Value, authority: Authority<'_>) -> Option<Value> {
    let app = string(row, "app")?;
    let project = string(row, "project").or_else(|| string(row, "project_path"))?;
    let thread = string(row, "thread_id")?;
    let window = string(row, "window_id").unwrap_or_default();
    let transport = string(row, "transport").or_else(|| crate::driver_catalog::catalog().transport(app, window))?;
    let mut value = json!({
        "computer_id": authority.computer_id, "app": app, "transport": transport, "project_path": project,
        "window_id": window, "thread_id": thread
    });
    for key in ["native_request_id", "native_message_id", "native_turn_id", "native_generation_id", "native_queue_id", "native_result_id"] {
        if let Some(id) = string(row, key) {
            value[key] = json!(id);
        } else if let Some(id) = row[key].as_u64() {
            value[key] = json!(id.to_string());
        }
    }
    Some(value)
}

pub fn task_view(row: &Value, archived: bool, authority: Authority<'_>) -> Result<Value> {
    let state = string(row, "state").ok_or(Error::invalid("invalid_task_state"))?;
    let mut value = json!({
        "schema_version": 1, "task_id": row["task_id"], "owner_device_id": authority.device_id, "app": row["app"],
        "project_path": row["project"], "state": task_state(state)?,
        "created_at": row["created"].as_u64().unwrap_or(0), "updated_at": row["updated"].as_u64().unwrap_or(0),
        "legacy": {"state": state, "phase": task_phase(row), "state_source": if archived { "task_archive" } else { "task_ledger" }}
    });
    if let Some(checkout) = row.get("isolated_workspace") {
        value["isolated_workspace"] = json!({
            "mode":checkout["mode"],"path":checkout["path"],"source":checkout["source"],
            "branch":checkout["branch"],"base_commit":checkout["base_commit"],"target_branch":checkout["target_branch"]
        });
    }
    if let Some(integration) = row.get("integration") {
        value["integration"] = integration.clone();
    }
    if let Some(operation) = string(row, "operation_id") {
        value["operation_id"] = json!(operation);
    }
    for field in ["dispatch_id", "worker_result", "worker_native_state", "worker_task_status", "worker_abandoned_at"] {
        if let Some(field_value) = row.get(field) { value[field] = field_value.clone(); }
    }
    if let Some(reference) = reference(row, authority) {
        value["native_ref"] = reference;
    }
    if row.get("pending").is_some_and(|p| !p.is_null()) {
        value["pending"] = row["pending"].clone();
    }
    if archived {
        value["archived"] = json!(true);
    }
    Ok(value)
}

pub fn receipt_result(task: &Value) -> Value {
    let mut result = task.clone();
    if let Some(row) = result.as_object_mut() {
        for key in ["prompt", "native_submission", "codex_submit", "approval_native_command",
            "exclusive_approval_client", "dispatch_intent", "rust_dispatch", "rust_recovery_pending",
            "routing_settings", "outbound_events"] {
            row.remove(key);
        }
    }
    if let Some(checkout) = result.get_mut("isolated_workspace").and_then(Value::as_object_mut) {
        for key in ["authority","principal_id","git_dir"] { checkout.remove(key); }
    }
    result
}

pub fn mcp_task_row(row: &Value, archived: bool) -> Value {
    let mut result = receipt_result(row);
    if archived { result["archived"] = json!(true); }
    if task_phase(row) == "awaiting_dispatch" { result["rust_awaiting_dispatch"] = json!(true); }
    result
}

fn acknowledged_unconfirmed_cancel(row: &Value) -> bool {
    row["name"] == "cancel_task" && row["state"] == "UNKNOWN" && string(row, "error").is_none()
        && row["result"]["state"] == "UNKNOWN" && row["result"]["cancel_acknowledged"] == true
        && string(row, "id").is_some() && row["result"]["cancel_operation_id"] == row["id"]
        && string(row, "task_id").is_some() && row["result"]["task_id"] == row["task_id"]
}

pub fn mcp_operation_row(row: &Value) -> Value {
    let mut reply = json!({});
    for key in ["id","name","state","at","completedAt","device","task_id","error",
        "hint","result","original_receipt","observed_receipt","retry_subject","unread_count"] {
        if let Some(value) = row.get(key) { reply[key] = value.clone(); }
    }
    if string(row,"state") == Some("STARTED") {
        reply["state"] = json!("UNKNOWN");
        reply["error"] = json!("unconfirmed_outcome");
    } else if acknowledged_unconfirmed_cancel(row) {
        reply["state"] = json!("ACKNOWLEDGED");
        reply["original_receipt"] = json!({"state":"UNKNOWN"});
    }
    if reply["error"] == "task_retry_requires_confirmed_terminal" {
        reply["error"] = json!("task_retry_not_safe");
    }
    reply
}

pub fn operation_view(row: &Value, authority: Authority<'_>, request_id: Option<&str>) -> Result<Value> {
    let saved = string(row, "state").ok_or(Error::invalid("invalid_operation_state"))?;
    let state = if saved == "STARTED" { "UNKNOWN" }
        else if acknowledged_unconfirmed_cancel(row) { "ACKNOWLEDGED" } else { saved };
    let mut value = json!({
        "schema_version": 1, "operation_id": row["id"], "authority": authority.as_json(), "state": operation_state(state)?,
        "intent_digest": row["hash"], "at": row["at"], "updated_at": row["completedAt"].as_u64().unwrap_or_else(|| row["at"].as_u64().unwrap_or(0)),
        "legacy": {"state": state}
    });
    if let Some(request_id) = request_id {
        value["client_request_id"] = json!(request_id);
    }
    if let Some(task) = string(row, "task_id") {
        value["task_id"] = json!(task);
    }
    if let Some(result) = row.get("result") {
        value["result"] = result.clone();
        if let Some(native_ref) = reference(result, authority) {
            value["native_ref"] = native_ref;
        }
    }
    for key in ["original_receipt", "observed_receipt"] {
        if let Some(saved) = row.get(key) {
            value["legacy"][key] = saved.clone();
        }
    }
    Ok(value)
}
