use serde::Serialize;
use std::{error::Error as StdError, fmt};

#[derive(Clone, Debug, Serialize)]
pub struct Error {
    pub code: &'static str,
    pub retry: &'static str,
}

impl Error {
    pub const fn invalid(code: &'static str) -> Self {
        Self { code, retry: "none" }
    }

    pub const fn unavailable() -> Self {
        Self { code: "kernel_unavailable", retry: "same_request" }
    }

    pub const fn unknown() -> Self {
        Self { code: "operation_receipt_unconfirmed", retry: "query_original" }
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.code.fmt(f)
    }
}

impl StdError for Error {}

impl From<rusqlite::Error> for Error {
    fn from(_: rusqlite::Error) -> Self {
        Self { code: "journal_unavailable", retry: "same_request" }
    }
}

pub type Result<T> = std::result::Result<T, Error>;
