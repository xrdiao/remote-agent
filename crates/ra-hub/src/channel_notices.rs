
use crate::store::{Store, field, now};
use crate::{Error, Result, crypto, policy};
use serde_json::{Value, json};

const ROUTES: &str = "channel-routes";
const EXTERNAL: &str = "channel_notice";

impl Store {
    pub(crate) fn set_channel_route(&self, input: &Value) -> Result<Value> {
        let id = field(input, "id")?;
        if id.is_empty() || id.len() > 80 || !id.bytes().all(|c| c.is_ascii_alphanumeric() || b"_.-".contains(&c)) {
            return Err(Error::Code("invalid_channel_route_id"));
        }
        let storage_id = format!("channel-route:{id}");
        if input["remove"] == true {
            self.remove_subscription(&storage_id)?;
            return Ok(json!({"id":id,"removed":true}));
        }
        let source_id = field(input, "source_principal")?;
        let source = self.principal(source_id)?;
        let mut node = self.computer(field(input, "computer_id")?)?;
        let recipient = field(input, "recipient")?;
        let mailbox = self.get("SELECT * FROM agent_mailboxes WHERE id=?", [recipient])?;
        if node.is_null() || mailbox.is_null() || source.is_null() {
            return Err(Error::Code("channel_route_identity_unknown"));
        }
        node["online"] = json!(true);
        let receiver = self.principal(field(&mailbox, "principal_id")?)?;
        if !self.mailbox_allows(&receiver, &mailbox)?
            || policy::evaluate(&source, &node, "read", &Value::Null).is_some()
            || policy::evaluate(&receiver, &node, "read", &Value::Null).is_some() {
            return Err(Error::Code("channel_route_scope_denied"));
        }
        let kinds = input["kinds"].as_array().filter(|items| !items.is_empty() && items.len() <= 3
            && items.iter().all(|item| matches!(item.as_str(), Some("task" | "fusion" | "external"))))
            .ok_or(Error::Code("invalid_channel_route_kinds"))?;
        for key in ["task_id", "project_path"] {
            if !input[key].is_null() && !input[key].as_str().is_some_and(|v| !v.is_empty() && v.len() <= 2048) {
                return Err(Error::Code("invalid_channel_route_scope"));
            }
        }
        if kinds.iter().any(|kind| kind != "external") && input["all_tasks"] != true
            && input["task_id"].is_null() && input["project_path"].is_null() {
            return Err(Error::Code("channel_route_scope_required"));
        }
        let fields = json!({"route_id":id,"source_principal":source_id,"recipient":recipient,
            "computer_id":node["id"],"source_key":crypto::digest(field(&node, "public")?),
            "kinds":kinds,"share_result":input["share_result"] == true,"task_id":input["task_id"],
            "project_path":input["project_path"],"all_tasks":input["all_tasks"] == true});
        let previous = self.subscription(&storage_id)?;
        if previous["route"] == fields {
            return Ok(previous["route"].clone());
        }
        let row = json!({"id":storage_id,"owner":ROUTES,"start_cursor":self.sequence()?,"route":fields});
        self.put_subscription(&row)?;
        Ok(row["route"].clone())
    }

    pub fn channel_routes(&self) -> Result<Value> {
        self.subscriptions(ROUTES)
    }

    pub fn channel_recipient(&self, principal: &str, id: &str, digest: &str) -> Result<bool> {
        let row = self.mailbox_session(principal, id, digest)?;
        Ok(!row.is_null() && !row["retired_at"].is_number() &&
            self.mailbox_allows(&self.principal(principal)?, &row)?)
    }

    fn check_channel_publisher<'a>(&self, principal: &str, source: &Value, route: &'a Value) -> Result<&'a str> {
        if source["scope"] != "control" || route["source_principal"] != principal
            || !route["kinds"].as_array().is_some_and(|items| items.contains(&json!("external")))
            || route["share_result"] != true {
            return Err(Error::Code("channel_route_not_found"));
        }
        let mailbox = self.get("SELECT * FROM agent_mailboxes WHERE id=?", [field(route, "recipient")?])?;
        if mailbox.is_null() || mailbox["retired_at"].is_number() {
            return Err(Error::Code("channel_route_scope_denied"));
        }
        let receiver = self.principal(field(&mailbox, "principal_id")?)?;
        let computer = field(route, "computer_id")?;
        let mut node = self.computer(computer)?;
        if node.is_null() || route["source_key"] != crypto::digest(field(&node, "public")?) {
            return Err(Error::Code("channel_route_scope_denied"));
        }
        node["online"] = json!(true);
        if !self.mailbox_allows(&receiver, &mailbox)?
            || policy::evaluate(source, &node, "read", &Value::Null).is_some()
            || policy::evaluate(&receiver, &node, "read", &Value::Null).is_some() {
            return Err(Error::Code("channel_route_scope_denied"));
        }
        Ok(computer)
    }

    // Keep the administrative subscription payload private. Recheck at publish time.
    pub fn channel_publish_routes(&self, principal: &str) -> Result<Value> {
        let source = self.principal(principal)?;
        let mut routes = Vec::new();
        for row in self.channel_routes()?.as_array().ok_or(Error::Code("invalid_channel_routes"))? {
            let route = &row["route"];
            match self.check_channel_publisher(principal, &source, route) {
                Ok(computer) => routes.push(json!({"route_id":field(route, "route_id")?,"computer_id":computer})),
                Err(Error::Code("channel_route_not_found" | "channel_route_scope_denied")) => continue,
                Err(err) => return Err(err),
            }
        }
        Ok(Value::Array(routes))
    }

    pub fn publish_channel_notice(&self, principal: &str, intent: &Value) -> Result<Value> {
        self.atomic(|| {
            let row = self.subscription(&format!("channel-route:{}", field(intent, "route_id")?))?;
            let route = &row["route"];
            let source = self.principal(principal)?;
            let computer = self.check_channel_publisher(principal, &source, route)?;
            let owner = format!("channel-notice:{principal}");
            let request = field(intent, "client_request_id")?;
            let prior = self.mutation_prior(&owner, request, EXTERNAL, intent)?;
            if !prior.is_null() { return Ok(prior); }
            let event = self.append(computer, EXTERNAL, &json!({"route_id":route["route_id"],"recipient":route["recipient"],
                "hub_event_owner":principal,"at":now(),"channel_result":intent["text"],"artifacts":intent["artifacts"]}),
                Some(&format!("channel:{}", crypto::digest(json!([principal, request]).to_string()))), Some(field(route, "source_key")?))?;
            let receipt = json!({"state":"stored","notice_id":event["event_id"],"cursor":event["cursor"]});
            self.mutation_save(&owner, request, EXTERNAL, intent, &receipt)
        })
    }
}
