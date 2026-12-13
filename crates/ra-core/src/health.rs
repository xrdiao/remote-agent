use crate::Core;
use serde_json::Value;
use std::sync::Arc;

impl Core {
    // This is a single, pre-reserved native write. A lost receipt remains UNKNOWN.
    pub fn deliver_health_nudge(self:&Arc<Self>, effect:Value) {
        let core=Arc::clone(self);
        tokio::spawn(async move {
            let Some(driver)=core.driver.as_ref() else {return};
            let Ok(reply)=driver.call("driver_nudge",&effect).await else {return};
            if let Err(error)=core.with_ledger(false,move |_, ledger| ledger.health_delivery(&effect,&reply)).await {
                eprintln!("health nudge receipt: {error}");
            }
        });
    }
}
