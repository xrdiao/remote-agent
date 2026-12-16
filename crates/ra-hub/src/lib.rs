//! Hub control-plane state. No native task execution or parallel task ledger.
pub mod crypto;
pub mod policy;
mod store;
mod schedules;
mod enrollment;
mod events;
mod agent_mailbox;
mod channel_notices;
mod receipt;
pub mod authority;
pub use store::Store;

#[derive(Debug)]
pub enum Error {
    Code(&'static str),
    Sql(rusqlite::Error),
    Json(serde_json::Error),
    Io(std::io::Error),
}
pub type Result<T> = std::result::Result<T, Error>;
impl From<rusqlite::Error> for Error { fn from(e:rusqlite::Error)->Self{Self::Sql(e)} }
impl From<serde_json::Error> for Error { fn from(e:serde_json::Error)->Self{Self::Json(e)} }
impl From<std::io::Error> for Error { fn from(e:std::io::Error)->Self{Self::Io(e)} }
impl Error {
    pub fn code(&self)->&'static str {
        match self { Self::Code(s)=>s, Self::Sql(_)=>"hub_storage_error",
            Self::Json(_)=>"invalid_hub_data", Self::Io(_)=>"hub_storage_unavailable" }
    }
}
impl std::fmt::Display for Error { fn fmt(&self,f:&mut std::fmt::Formatter<'_>)->std::fmt::Result{f.write_str(self.code())} }
impl std::error::Error for Error {}
#[cfg(feature="node")]
mod node;
