use super::*;

// A page is read under one SQLite snapshot. Resolve the cursor even if an ACK
// has removed it from the unread index, but never across mailboxes.
fn unread(db: &Connection, address: &str, args: &Value, default: u64) -> Result<(Vec<Value>, bool)> {
    let limit = match args.get("limit") {
        None => default,
        Some(value) => value.as_u64().filter(|v| (1..=10).contains(v))
            .ok_or(Error::invalid("invalid_limit"))?,
    };
    let after = match args.get("after_message_id") {
        None => 0,
        Some(_) => db.query_row("SELECT seq FROM mail_inbox WHERE id=?1 AND recipient=?2",
            params![required(args,"after_message_id")?,address], |r| r.get::<_,i64>(0))
            .optional()?.ok_or(Error::invalid("mail_not_found"))?,
    };
    let mut query = db.prepare_cached("SELECT message,wake FROM mail_inbox
        WHERE recipient=?1 AND read_at IS NULL AND seq>?2 ORDER BY seq LIMIT ?3")?;
    let mut rows = query.query(params![address,after,limit+1])?;
    let mut messages = Vec::new();
    while let Some(row) = rows.next()? {
        if messages.len() as u64 == limit { return Ok((messages,true)); }
        let mut message = parse(row.get(0)?)?;
        message["read_at"] = Value::Null;
        message["ack_at"] = Value::Null;
        message["wake_state"] = json!(row.get::<_,Option<String>>(1)?);
        messages.push(message);
    }
    Ok((messages,false))
}

pub(super) fn count(db: &Connection, address: &str) -> Result<u64> {
    Ok(db.query_row("SELECT count(*) FROM mail_inbox WHERE recipient=?1 AND read_at IS NULL",
        [address], |row| row.get(0))?)
}

pub(super) fn peek(db: &Connection, address: &str, args: &Value) -> Result<Value> {
    let (messages,more) = unread(db,address,args,5)?;
    // Appending behind a full page must change the wait version even if an
    // unseen message was acknowledged concurrently and the count stayed equal.
    let (total, newest): (u64,Option<i64>) = db.query_row(
        "SELECT count(*),max(seq) FROM mail_inbox WHERE recipient=?1 AND read_at IS NULL",
        [address], |row| Ok((row.get(0)?,row.get(1)?)))?;
    let version = hash(&json!([address,total,newest,messages]));
    let unchanged = args["if_version"] == version.as_str();
    let mut out = json!({"version":version,"unchanged":unchanged,"unread_count":total});
    let mut params = json!({});
    for key in ["mailbox","limit"] {
        if let Some(v) = args.get(key) { params[key] = v.clone(); }
    }
    if !unchanged {
        if more {
            let last = &messages[messages.len()-1]["message_id"];
            out["next_after_message_id"] = last.clone();
            params["after_message_id"] = last.clone();
            if args["native_dispatch"] != true {
                out["next_call"] = json!({"name":"ra_read","arguments":{"action":"mail_peek","params":params}});
            }
        }
        // Keep the original single-message field for clients that did not opt in to paging.
        if args.get("limit").is_none() && args.get("after_message_id").is_none() {
            out["message"] = json!(messages.first());
        }
        out["messages"] = Value::Array(messages);
    }
    if (total == 0 || unchanged) && args["native_dispatch"] != true {
        params["if_version"] = json!(version);
        params["wait_ms"] = json!(25000);
        out["next_call"] = json!({"name":"ra_read","arguments":{"action":"mail_wait","params":params}});
    }
    Ok(out)
}

pub(super) fn read(db: &Connection, address: &str, args: &Value) -> Result<Value> {
    let (mut messages,_) = unread(db,address,args,1)?;
    if args["peek"] != true {
        let at = timestamp();
        for message in &mut messages {
            db.execute("UPDATE mail_inbox SET read_at=?1 WHERE id=?2 AND recipient=?3 AND read_at IS NULL",
                params![at,required(message,"message_id")?,address])?;
            message["read_at"] = json!(at);
        }
    }
    if args.get("limit").is_none() { return Ok(messages.pop().unwrap_or(Value::Null)); }
    Ok(json!({"messages":messages,"unread_count":count(db,address)?}))
}

pub(super) fn ack(db: &Connection, address: &str, args: &Value) -> Result<Value> {
    let ids = match (args.get("message_id"),args.get("message_ids")) {
        (Some(id),None) => std::slice::from_ref(id),
        (None,Some(Value::Array(ids))) if (1..=10).contains(&ids.len()) => ids.as_slice(),
        _ => return Err(Error::invalid("invalid_args")),
    };
    let at = timestamp();
    for (i,id) in ids.iter().enumerate() {
        let key = id.as_str().filter(|s| !s.is_empty() && s.len()<=64 && !ids[..i].contains(id))
            .ok_or(Error::invalid("invalid_args"))?;
        if db.execute("UPDATE mail_inbox SET read_at=coalesce(read_at,?1), ack_at=coalesce(ack_at,?1)
            WHERE id=?2 AND recipient=?3", params![at,key,address])? == 0 {
            return Err(Error::invalid("mail_not_found"));
        }
    }
    if let Some(id) = string(args,"message_id") {
        return Ok(json!(view(db,address,id)?));
    }
    Ok(json!({"acknowledged":ids,"unread_count":count(db,address)?}))
}
