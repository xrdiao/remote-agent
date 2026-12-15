use super::*;
use serde_json::json;

fn owner_action(ledger: &mut Ledger, action: &str, mut args: Value) -> Result<Value> {
    args["authority"] = identity("owner", action);
    ledger.mail(Authority::read(action, &args)?, &args)
}

fn identity(principal: &str, action: &str) -> Value {
    json!({
        "principal_id": principal,
        "device_id": "device",
        "computer_id": "relay",
        "action": action,
        "authorization_ref": "mcp-oauth"
    })
}

fn fixture() -> Result<Ledger> {
    let db = Connection::open_in_memory()?;
    db.execute_batch(include_str!("../../../../server/core/schema.sql"))?;
    super::super::document_store::initialize(&db)?;
    super::super::health::initialize(&db)?;
    super::super::document_store::initialize(&db)?;
    initialize(&db)?;
    let task = json!({
        "task_id": "test-task", "operation_id": "operation", "device": "device",
        "thread_id": "test-thread", "native_turn_id": "initial-turn", "state": "COMPLETED"
    });
    let operation = json!({
        "id": "operation", "task_id": "test-task", "device": "device", "controller_client": "owner",
        "dispatch_attempt_id": "attempt", "mail_authority": identity("owner", "submit_task")
    });
    db.execute(
        "INSERT INTO tasks VALUES ('test-task','device','fixture-agent','COMPLETED',0,?1)",
        [task.to_string()],
    )?;
    db.execute(
        "INSERT INTO operations VALUES ('operation','device','mcp','COMPLETED',?1)",
        [operation.to_string()],
    )?;
    Ok(Ledger { db, sqlite_settings: Value::Null })
}

#[test]
fn migrate_old_inbox_without_replaying_uncertain_wakes() -> Result<()> {
    let mut ledger = fixture()?;
    ledger.db.execute_batch(
        "ALTER TABLE mail_inbox DROP COLUMN wake_after;
         ALTER TABLE mail_inbox DROP COLUMN wake_turn;
         INSERT INTO mail_inbox(id,recipient,message,wake,wake_id) VALUES
           ('a','task:test-task','{}','unknown','uncertain'),
           ('b','task:test-task','{}','pending','ready');"
    )?;
    initialize(&ledger.db)?;
    let wake = ledger.claim_mail_wake()?.expect("pending wake preserved");
    assert_eq!(wake["wake_id"], "ready");
    ledger.finish_mail_wake("b", "sent", Some("turn"))?;
    initialize(&ledger.db)?;
    assert!(ledger.claim_mail_wake()?.is_none());
    let rows: i64 = ledger.db.query_row(
        "SELECT count(*) FROM mail_inbox WHERE (id='a' AND wake='unknown')
           OR (id='b' AND wake='sent' AND wake_turn='turn')", [], |row| row.get(0),
    )?;
    assert_eq!(rows, 2);
    Ok(())
}

#[test]
fn ordinary_receipts_access_and_native_delivery() -> Result<()> {
    let mut ledger = fixture()?;
    let args = json!({"to":"dispatch:attempt","kind":"question","body":"question","client_request_id":"send-1"});
    let send = owner_action(&mut ledger, "mail_send", args.clone())?;
    assert_eq!(owner_action(&mut ledger, "mail_send", args.clone())?, send);
    let mut changed = args;
    changed["body"] = json!("changed");
    assert_eq!(
        owner_action(&mut ledger, "mail_send", changed).unwrap_err().code,
        "operation_id_conflict"
    );
    assert_eq!(
        owner_action(
            &mut ledger, "mail_status", json!({"write_action":"mail_send","client_request_id":"send-1"})
        )?,
        send
    );
    let status = json!({"authority":identity("owner","operation_status"),
        "action":"mail_send","client_request_id":"send-1","mcp_v3":true});
    assert_eq!(
        ledger.operation_status(Authority::read("operation_status",&status)?, &status)?["operation"]["id"],
        send["operation_id"]
    );
    let denied = json!({"authority":identity("different","mail_peek"),"mailbox":"task:test-task"});
    assert_eq!(
        ledger.mail(Authority::read("mail_peek", &denied)?, &denied).unwrap_err().code,
        "mailbox_not_found"
    );
    let peek = owner_action(&mut ledger, "mail_peek", json!({"mailbox":"session:test-thread"}))?;
    assert_eq!(peek["message"]["body"], "question");
    assert!(peek["message"]["read_at"].is_null());
    let work = ledger.claim_mail_wake()?.expect("question has a wake job");
    assert!(ledger.claim_mail_wake()?.is_none(), "an ambiguous dispatch cannot be repeated");
    ledger.finish_mail_wake(
        required(&work, "message_id")?, "submitted", Some("mail-turn")
    )?;
    let read = ledger.native_mail(&json!({"thread_id":"test-thread",
        "native_turn_id":"mail-turn","action":"mail_read","input":{"client_request_id":"consume-1"}}))?;
    assert!(read["result"]["read_at"].is_number());
    assert!(read["result"]["ack_at"].is_null());
    let reply = ledger.native_mail(&json!({"thread_id":"test-thread","native_turn_id":"mail-turn",
        "action":"mail_send","input":{"client_request_id":"reply-1","reply_to_message_id":read["result"]["message_id"],
        "kind":"result","body":"answer"}}))?;
    let peek = owner_action(&mut ledger, "mail_peek", json!({}))?;
    assert_eq!(peek["message"]["message_id"], reply["result"]["message_id"]);
    let acknowledged = owner_action(&mut ledger, "mail_ack",
        json!({"message_id":peek["message"]["message_id"],"client_request_id":"ack-1"}))?;
    assert!(acknowledged["result"]["ack_at"].is_number());
    assert!(owner_action(&mut ledger, "mail_peek", json!({}))?["message"].is_null());
    Ok(())
}

#[test]
fn only_interrupting_kinds_request_a_wake() -> Result<()> {
    let mut ledger = fixture()?;
    for kind in ["note", "progress", "heartbeat", "escalation", "result", "question"] {
        owner_action(&mut ledger, "mail_send", json!({"to":"task:test-task","kind":kind,
            "body":kind,"client_request_id":kind}))?;
    }
    for kind in ["escalation", "result", "question"] {
        let wake = ledger.claim_mail_wake()?.expect("kind requests a wake");
        let message = view(&ledger.db, "task:test-task", required(&wake, "message_id")?)?.unwrap();
        assert_eq!(message["kind"], kind);
    }
    assert!(ledger.claim_mail_wake()?.is_none());
    let oldest = owner_action(&mut ledger, "mail_peek", json!({"mailbox":"task:test-task"}))?;
    assert_eq!(oldest["message"]["kind"], "note");
    Ok(())
}


#[test]
fn batch_read_ack_and_non_consuming_cursor() -> Result<()> {
    let mut ledger = fixture()?;
    let mailbox = "task:test-task";
    let mut ids = Vec::new();
    for n in 1..=6 {
        let send = owner_action(&mut ledger, "mail_send", json!({"to":mailbox,"kind":"note",
            "body":format!("body{n}"),"client_request_id":format!("send-{n}")}))?;
        assert!(send.get("next_call").is_none());
        ids.push(send["result"]["message_id"].clone());
    }
    let first = owner_action(&mut ledger, "mail_peek", json!({"mailbox":mailbox}))?;
    assert_eq!(first["messages"].as_array().unwrap().len(),5);
    assert_eq!(first["unread_count"],6);
    assert_eq!(first["message"]["body"],"body1");
    assert_eq!(first["next_call"]["arguments"]["action"],"mail_peek");
    let consume = json!({"mailbox":mailbox,"limit":3,"client_request_id":"read-three"});
    let read = owner_action(&mut ledger,"mail_read",consume.clone())?;
    assert_eq!(read["unread_count"],3);
    assert!(read["result"]["messages"][2]["read_at"].is_number());
    assert!(read.get("next_call").is_none());
    assert_eq!(owner_action(&mut ledger,"mail_read",consume)?,read);
    let failed = owner_action(&mut ledger,"mail_ack",json!({"mailbox":mailbox,
        "message_ids":[ids[3],"missing"],"client_request_id":"bad"}));
    assert_eq!(failed.unwrap_err().code,"mail_not_found");
    assert_eq!(owner_action(&mut ledger,"mail_peek",json!({"mailbox":mailbox}))?["unread_count"],3);
    let ack = owner_action(&mut ledger,"mail_ack",json!({"mailbox":mailbox,
        "message_ids":&ids[..5],"client_request_id":"ack-five"}))?;
    assert_eq!(ack["unread_count"],1);
    assert!(ack.get("next_call").is_none());
    let page = owner_action(&mut ledger,"mail_peek",first["next_call"]["arguments"]["params"].clone())?;
    assert_eq!(page["messages"][0]["message_id"],ids[5]);
    let last = owner_action(&mut ledger,"mail_read",json!({"mailbox":mailbox,"client_request_id":"last"}))?;
    assert_eq!(last["result"]["message_id"],ids[5]);
    assert_eq!(last["unread_count"],0);
    assert_eq!(owner_action(&mut ledger,"mail_status",
        json!({"write_action":"mail_read","client_request_id":"read-three"}))?,read);
    let empty = owner_action(&mut ledger,"mail_peek",json!({"mailbox":mailbox}))?;
    assert_eq!(empty["next_call"]["arguments"]["action"],"mail_wait");
    Ok(())
}
