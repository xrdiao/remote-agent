use crate::wire::{Authority, required, string};
use crate::{Core, Error, Result};
use serde_json::Value;
use std::{sync::Arc, time::Duration};
use tokio::time::{Instant, MissedTickBehavior, interval, sleep_until};

pub(super) async fn wait(core: &Arc<Core>, params: &Value) -> Result<Value> {
    let mut input = params.clone();
    let duration = match input.get("wait_ms") {
        None => 25000,
        Some(value) => value
            .as_u64()
            .filter(|ms| *ms <= 25000)
            .ok_or(Error::invalid("invalid_wait_ms"))?,
    };
    let deadline = Instant::now() + Duration::from_millis(duration);
    loop {
        let request = input.clone();
        let result = core
            .with_ledger(true, move |_, ledger| {
                ledger.mail(Authority::read("mail_wait", &request)?, &request)
            })
            .await?;
        let changed = result["unchanged"] == false && input["if_version"].is_string();
        if changed || (result["unchanged"] == false && result["unread_count"].as_u64().unwrap_or(0) > 0) || Instant::now() >= deadline {
            return Ok(result);
        }
        input["if_version"] = result["version"].clone();
        sleep_until(deadline.min(Instant::now() + Duration::from_millis(200))).await;
    }
}

pub(super) async fn wake_worker(core: Arc<Core>) {
    let Some(driver) = &core.driver else { return };
    let mut tick = interval(Duration::from_millis(300));
    tick.set_missed_tick_behavior(MissedTickBehavior::Skip);
    loop {
        tick.tick().await;
        let work = match core.with_ledger(false, |_, ledger| ledger.claim_mail_wake()).await {
            Ok(Some(work)) => work,
            Ok(None) => continue,
            Err(error) => {
                eprintln!("ra-core mail wake claim: {error}");
                continue;
            }
        };
        let receipt = driver.call("driver_mail_wake", &work).await.ok()
            .filter(|receipt| receipt["wake_id"] == work["wake_id"])
            .unwrap_or_default();
        let outcome = match string(&receipt, "state") {
            Some("ACKNOWLEDGED") => "submitted",
            Some("UNSUPPORTED") => "unsupported",
            Some("BUSY") => "pending",
            _ => "unknown",
        };
        let result = core.with_ledger(false, move |_, ledger| {
            ledger.finish_mail_wake(
                required(&work, "message_id")?,
                outcome,
                string(&receipt, "native_turn_id"),
            )
        }).await;
        if let Err(error) = result {
            eprintln!("ra-core mail wake receipt: {error}");
        }
    }
}

pub(super) fn dispatch_prompt(prompt: &str, task_id: &str, dispatch_id: &str) -> String {
    format!("{prompt}\n\nRA dispatch: task_id={task_id}, dispatch_id={dispatch_id}. \
        Use ra_mail_send for progress or questions, and ra_mail_read for replies. \
        Before finishing, call ra_worker_result with both IDs, a stable client_request_id, and a brief summary. \
        Use succeeded when the work is done, including work with findings, or failed when unfinished. \
        Recover an uncertain result with operation_status and the original client_request_id.")
}
