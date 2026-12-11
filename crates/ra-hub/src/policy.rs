//! The Hub policy evaluator is independent of its transport or database.
use serde_json::Value;
pub fn evaluate(principal: &Value, target: &Value, required: &str, source: &Value) -> Option<&'static str> {
    if target.is_null() {return Some("unknown_target")}
    if target["online"] != true {return Some("target_offline")}
    let node = principal["role"] == "node_agent";
    if node && source["can_control_peers"] != true {return Some("node_peer_control_disabled")}
    let selectors = if node {&source["peer_targets"]} else {&principal["targets"]};
    if !selectors.as_array().is_some_and(|xs| xs.iter().filter_map(Value::as_str).any(|s|
        s=="*" || target["computer_id"]==s || target["alias"]==s ||
        s.strip_prefix("tag:").is_some_and(|tag|target["tags"].as_array().is_some_and(|xs|xs.iter().any(|x|x==tag)))))
    {return Some("principal_target_not_allowed")}
    if target["inbound"]=="off" {return Some("node_inbound_disabled")}
    if required=="control" && target["inbound"]=="read" {return Some("node_inbound_read_only")}
    if required=="control" && principal["scope"]=="read" {return Some("principal_scope_read_only")}
    None
}
// Use the same policy evaluator for live requests and directory projection.
// Matrix rows follow sources, columns follow nodes: 0=none, 1=read, 2=control.
// Only the directory projection treats disconnected targets as online.
pub fn directory_matrix(nodes:&Value,sources:&Value)->Vec<u8>{
    let targets:Vec<_>=nodes.as_array().into_iter().flatten().cloned().map(|mut n|{
        n["online"]=serde_json::json!(true);n
    }).collect();
    let actor=serde_json::json!({"role":"node_agent","scope":"control"});
    let mut result=Vec::new();
    for id in sources.as_array().into_iter().flatten(){
        let source=targets.iter().find(|n|n["id"]==*id);
        for target in &targets {
            result.push(match source.map(|source|evaluate(&actor,target,"control",source)) {
                Some(None)=>2,
                Some(Some("node_inbound_read_only"))=>1,
                _=>0,
            });
        }
    }
    result
}
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn intersects_source_and_target() {
        let principal=json!({"role":"node_agent","scope":"control"});
        let target=json!({"computer_id":"b","alias":"worker","online":true,"inbound":"read","tags":["gpu"]});
        let source=json!({"can_control_peers":true,"peer_targets":["tag:gpu"]});
        assert_eq!(evaluate(&principal,&target,"read",&source),None);
        assert_eq!(evaluate(&principal,&target,"control",&source),Some("node_inbound_read_only"));
        assert_eq!(evaluate(&principal,&target,"read",&json!({})),Some("node_peer_control_disabled"));
    }
}
