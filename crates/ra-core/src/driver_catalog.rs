use serde::Deserialize;
use std::{collections::HashSet, sync::OnceLock};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Route {
    transport_id: String,
    #[serde(default)]
    window_id: Option<String>,
    #[serde(default)]
    windowless: bool,
    #[serde(default)]
    other_windows: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Driver {
    id: String,
    enabled: bool,
    routes: Vec<Route>,
    allow_missing_window: bool,
    peer_worker: bool,
}

#[derive(Default)]
pub struct DriverCatalog {
    drivers: Vec<Driver>,
    active: Vec<String>,
}

static CATALOG: OnceLock<DriverCatalog> = OnceLock::new();

pub fn install(input: &str) -> Result<(), Box<dyn std::error::Error>> {
    if input.len() > 24_000 { return Err("driver catalog is too large".into()); }
    let drivers: Vec<Driver> = serde_json::from_str(input)?;
    let mut ids = HashSet::new();
    for driver in &drivers {
        if driver.id.is_empty() || driver.id.len() > 64
            || !driver.id.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
            || !ids.insert(&driver.id) || driver.routes.is_empty()
            || driver.routes.iter().any(|route| route.transport_id.is_empty() || route.transport_id.len() > 128)
        {
            return Err("invalid driver catalog".into());
        }
    }
    let active = drivers.iter().filter(|driver| driver.enabled).map(|driver| driver.id.clone()).collect();
    CATALOG.set(DriverCatalog { drivers, active }).map_err(|_| "driver catalog already initialized".into())
}

pub fn catalog() -> &'static DriverCatalog {
    CATALOG.get_or_init(DriverCatalog::default)
}

impl DriverCatalog {
    pub fn active(&self) -> &[String] { &self.active }

    pub fn legacy_peer_worker(&self) -> Option<&str> {
        let mut workers = self.drivers.iter().filter(|driver| driver.peer_worker);
        let worker = workers.next()?;
        workers.next().is_none().then_some(worker.id.as_str())
    }

    pub fn supports(&self, app: &str) -> bool {
        self.active.iter().any(|name| name == app)
    }

    pub fn transport(&self, app: &str, window: &str) -> Option<&str> {
        let driver = self.drivers.iter().find(|driver| driver.id == app)?;
        let route = if window.is_empty() {
            driver.routes.iter().find(|route| route.windowless)
                .or_else(|| driver.allow_missing_window.then(|| driver.routes.first()).flatten())
        } else {
            driver.routes.iter().find(|route| route.window_id.as_deref() == Some(window))
                .or_else(|| driver.routes.iter().find(|route| route.other_windows))
        };
        route.map(|route| route.transport_id.as_str())
    }
}
