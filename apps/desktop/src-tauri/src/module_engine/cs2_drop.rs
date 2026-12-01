use super::EngineError;
use std::{
    path::PathBuf,
    time::{Duration, Instant},
};
use tauri::ipc::InvokeBody;
use uuid::Uuid;

pub(super) const EVENT: &str = "workbench://cs2-demo-drop";
const TTL: Duration = Duration::from_secs(10);

#[derive(Default)]
pub(super) struct Inbox(Option<PendingDrop>);

struct PendingDrop {
    id: Uuid,
    until: Instant,
    path: Result<PathBuf, EngineError>,
}

impl Inbox {
    pub(super) fn register(&mut self, paths: &[PathBuf], now: Instant) -> Uuid {
        let id = Uuid::new_v4();
        let path = match paths {
            [path] => Ok(path.clone()),
            [] => Err(EngineError::new("INVALID_REQUEST", "请拖入一个 .dem 文件")),
            _ => Err(EngineError::new("INVALID_REQUEST", "一次只能拖入一个 demo")),
        };
        // 最多保留最近的一次拖放，批量拖放只记录错误，不复制路径列表。
        self.0 = Some(PendingDrop {
            id,
            until: now + TTL,
            path,
        });
        id
    }

    pub(super) fn take(&mut self, id: Uuid, now: Instant) -> Result<PathBuf, EngineError> {
        if self.0.as_ref().is_some_and(|pending| now >= pending.until) {
            self.0 = None;
        }
        if self.0.as_ref().is_some_and(|pending| pending.id == id)
            && let Some(pending) = self.0.take()
        {
            return pending.path;
        }
        Err(EngineError::new(
            "INVALID_REQUEST",
            "拖入请求已失效，请重新拖入",
        ))
    }
}

pub(super) fn read_id(body: &InvokeBody) -> Result<Uuid, EngineError> {
    if let InvokeBody::Json(value) = body
        && let Some(fields) = value.as_object().filter(|fields| fields.len() == 1)
        && let Some(id) = fields.get("dropId").and_then(|value| value.as_str())
        && let Ok(id) = Uuid::parse_str(id)
    {
        return Ok(id);
    }
    Err(EngineError::new("INVALID_REQUEST", "拖入请求参数无效"))
}

pub(super) fn require_idle(running: bool) -> Result<(), EngineError> {
    if running {
        return Err(EngineError::new(
            "ENGINE_BUSY",
            "CS2 正有任务运行，请等任务结束后再拖入 demo",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn drops_require_exactly_one_file() {
        let now = Instant::now();
        let mut inbox = Inbox::default();
        let first = "first.dem".into();
        let second = "second.dem".into();
        let id = inbox.register(&[first, second], now);
        assert_eq!(
            inbox.take(id, now).unwrap_err().message,
            "一次只能拖入一个 demo"
        );
        let id = inbox.register(&[], now);
        assert_eq!(
            inbox.take(id, now).unwrap_err().message,
            "请拖入一个 .dem 文件"
        );
    }

    #[test]
    fn ids_expire_and_are_consumed_once() {
        let now = Instant::now();
        let mut inbox = Inbox::default();
        let path = PathBuf::from("fixture.dem");
        let id = inbox.register(std::slice::from_ref(&path), now);
        assert!(inbox.take(Uuid::new_v4(), now).is_err());
        assert_eq!(inbox.take(id, now + Duration::from_secs(9)).unwrap(), path);
        assert!(inbox.take(id, now).is_err());
        let id = inbox.register(&[path], now);
        assert!(inbox.take(id, now + TTL).is_err());
        assert!(inbox.0.is_none());
    }

    #[test]
    fn request_accepts_only_the_opaque_id() {
        let id = Uuid::new_v4();
        assert_eq!(
            read_id(&InvokeBody::Json(json!({"dropId": id.to_string()}))).unwrap(),
            id
        );
        for value in [
            json!({"path": "fixture.dem"}),
            json!({"dropId": "fixture.dem"}),
            json!({"dropId": id.to_string(), "path": "fixture.dem"}),
        ] {
            assert!(read_id(&InvokeBody::Json(value)).is_err());
        }
    }

    #[test]
    fn a_running_task_blocks_drop_redemption() {
        assert!(require_idle(false).is_ok());
        assert_eq!(require_idle(true).unwrap_err().code, "ENGINE_BUSY");
    }
}
