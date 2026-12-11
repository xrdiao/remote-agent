use super::{APP_ID, Ledger};
use rusqlite::{Connection, TransactionBehavior, params};
use std::{io::{BufRead, BufReader, Write}, process::{Command, Stdio}, thread, time::Duration};
use uuid::Uuid;

// The same Rust test binary starts a separate writer. The parent waits until
// SQLite has dirtied and flushed WAL pages inside the uncommitted transaction.
#[test]
fn uncommitted_writer() {
    let Some(file) = std::env::var_os("RA_ATOMIC_TEST_DATABASE") else { return };
    let mut ledger = Ledger::open(file.as_ref()).unwrap();
    ledger.db.execute_batch("PRAGMA cache_size=4; PRAGMA cache_spill=ON;").unwrap();
    let tx = ledger.db.transaction_with_behavior(TransactionBehavior::Immediate).unwrap();
    let payload = serde_json::json!({"project":"/isolated","prompt":"x".repeat(256 * 1024)}).to_string();
    tx.execute("INSERT INTO tasks VALUES ('uncommitted-task','device','fixture-driver','QUEUED',0,?1)",[&payload]).unwrap();
    tx.execute("INSERT INTO operations VALUES ('uncommitted-operation','device','mcp','QUEUED',?1)",[&payload]).unwrap();
    tx.execute("INSERT INTO request_keys VALUES ('uncommitted-key',?1)", params![payload]).unwrap();
    print!("WAL_UNCOMMITTED_WRITES_READY\n");
    std::io::stdout().flush().unwrap();
    loop { thread::park(); }
}

#[test]
fn sigkill_rolls_back_entire_sqlite_transaction() {
    let directory = std::env::temp_dir().join(format!("ra-core-atomic-{}", Uuid::new_v4()));
    std::fs::create_dir(&directory).unwrap();
    struct Scratch(std::path::PathBuf);
    impl Drop for Scratch { fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.0); } }
    let _scratch = Scratch(directory.clone());
    let file = directory.join("core.sqlite");
    let db = Connection::open(&file).unwrap();
    db.pragma_update(None, "application_id", APP_ID).unwrap();
    db.pragma_update(None, "user_version", 1).unwrap();
    db.execute_batch(include_str!("../../../../server/core/schema.sql")).unwrap();
    db.execute_batch("INSERT INTO core_metadata VALUES ('committed-before-crash','kept');").unwrap();
    drop(db);

    let mut child = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "storage::crash_test::uncommitted_writer", "--nocapture"])
        .env("RA_ATOMIC_TEST_DATABASE", &file)
        .stdout(Stdio::piped())
        .spawn().unwrap();
    let reader = BufReader::new(child.stdout.take().unwrap());
    let (ready, wait) = std::sync::mpsc::channel();
    thread::spawn(move || {
        let observed = reader.lines().map_while(Result::ok).any(|line| line == "WAL_UNCOMMITTED_WRITES_READY");
        let _ = ready.send(observed);
    });
    let observed = wait.recv_timeout(Duration::from_secs(10));
    let wal = std::fs::metadata(directory.join("core.sqlite-wal"));
    child.kill().unwrap();
    assert!(!child.wait().unwrap().success());
    assert_eq!(observed.unwrap(), true, "writer failed before the kill boundary");
    assert!(wal.unwrap().len() > 32, "uncommitted frames must reach WAL before the signal");

    let ledger = Ledger::open(&file).unwrap();
    let db = &ledger.db;
    assert_eq!(ledger.settings()["journal_mode"], "wal");
    assert_eq!(ledger.settings()["synchronous"], 2);
    assert_eq!(ledger.settings()["busy_timeout"], 1000);
    assert_eq!(db.query_row("PRAGMA integrity_check", [], |row| row.get::<_, String>(0)).unwrap(), "ok");
    for table in ["tasks", "operations", "request_keys", "outbox"] {
        let count: i64 = db.query_row(&format!("SELECT count(*) FROM {table}"), [], |row| row.get(0)).unwrap();
        assert_eq!(count, 0, "{table} must contain no uncommitted row");
    }
    assert_eq!(db.query_row("SELECT value FROM core_metadata WHERE key='committed-before-crash'",
        [], |row| row.get::<_, String>(0)).unwrap(), "kept");
}
