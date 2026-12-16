use ra_hub::Store;
use serde_json::json;
use std::fs;
use uuid::Uuid;

#[test]
fn schedule_checkpoints_survive_restart_and_preserve_ownership() {
    let dir = std::env::temp_dir().join(format!("rd-schedules-{}", Uuid::new_v4()));
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(&dir).unwrap();
    let file = dir.join("hub.sqlite");
    let id = |n: i32| format!("{n:064x}");
    let row = |n: i32| json!({
        "id": id(n), "owner": "principal", "client": "work", "updated": n,
        "terminal": n % 2 == 0, "jobs": [{"name": "调度"}]
    });
    {
        let hub = Store::open(&file, true).unwrap();
        assert!(hub.schedule_get(&id(1)).unwrap().is_null());
        for n in 1..=25 {
            hub.schedule_save(&row(n)).unwrap();
        }
        for field in ["owner", "client", "id", "updated", "terminal"] {
            let mut invalid = row(1);
            invalid[field] = json!("other");
            assert!(hub.schedule_save(&invalid).is_err());
        }
    }
    {
        let hub = Store::open(&file, false).unwrap();
        assert_eq!(hub.schedule_get(&id(1)).unwrap(), row(1));
        let recent = hub.schedule_list("principal", "work").unwrap();
        assert_eq!(recent, json!((6..=25).rev().map(id).collect::<Vec<_>>()));
        assert_eq!(hub.schedule_list("principal", "other").unwrap(), json!([]));
        let active = hub.schedule_active().unwrap();
        assert_eq!(active, json!((1..=25).step_by(2).map(row).collect::<Vec<_>>()));
        let mut completed = row(1);
        completed["updated"] = json!(26);
        completed["terminal"] = json!(true);
        hub.schedule_save(&completed).unwrap();
        assert_eq!(hub.schedule_active().unwrap().as_array().unwrap().len(), 12);
        assert_eq!(hub.schedule_list("principal", "work").unwrap()[0], id(1));
    }
    fs::remove_dir_all(dir).unwrap();
}
