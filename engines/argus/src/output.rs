use crate::mcp::Failure;
use serde_json::{Value, json};

pub const MAX_LINE: usize = 64 * 1024;

fn shrink_array(data: &mut Value, pointer: &str) -> bool {
    let Some(rows) = data.pointer_mut(pointer).and_then(Value::as_array_mut) else {
        return false;
    };
    if rows.is_empty() {
        return false;
    }
    rows.truncate((rows.len() * 3) / 4);
    true
}

fn shrink_series(data: &mut Value) -> bool {
    fn thin(values: &mut Value) {
        if let Some(items) = values.as_array_mut() {
            let last = items.len().saturating_sub(1);
            let mut index = 0;
            items.retain(|_| {
                let keep = index % 2 == 0 || index == last;
                index += 1;
                keep
            });
        }
    }

    let series = &mut data["series"];
    if series["at"].as_array().is_none_or(|times| times.len() <= 2) {
        return false;
    }
    thin(&mut series["at"]);
    if let Some(channels) = series["series"].as_object_mut() {
        for column in channels.values_mut() {
            thin(&mut column["mean"]);
            thin(&mut column["max"]);
        }
    }
    true
}

fn shrink_gaps(data: &mut Value) -> bool {
    let Some(gaps) = data
        .pointer_mut("/series/gaps")
        .and_then(Value::as_array_mut)
    else {
        return false;
    };
    if gaps.len() <= 1 {
        return false;
    }
    // 将相邻的缺口合并后仍保留缺口边界，避免前端把缺口误画为连续记录。
    let original = std::mem::take(gaps);
    gaps.extend(original.chunks(2).map(|pair| {
        if let [first, next] = pair {
            json!({"from": first["from"], "to": next["to"], "reason":"notRecorded"})
        } else {
            pair[0].clone()
        }
    }));
    true
}

fn fit(mut data: Value) -> Result<Vec<u8>, Failure> {
    if data["source"] == "windows" {
        let line = serde_json::to_vec(&data).map_err(|_| Failure::WindowsUnavailable)?;
        return if line.len() + 1 < MAX_LINE {
            Ok(line)
        } else {
            Err(Failure::WindowsTooLarge)
        };
    }
    loop {
        let bytes = serde_json::to_vec(&data).map_err(|_| Failure::Protocol)?;
        if bytes.len() < MAX_LINE {
            return Ok(bytes);
        }
        let shrunk = [
            "/processes/processes",
            "/processes/programs",
            "/events/events",
            "/services/services",
            "/startup/items",
            "/moment/processes",
            "/overview/suspectedLeaks",
        ]
        .into_iter()
        .any(|pointer| shrink_array(&mut data, pointer))
            || (data.get("series").is_some()
                && (shrink_series(&mut data) || shrink_gaps(&mut data)))
            || shrink_array(&mut data, "/metrics/metrics");
        if !shrunk {
            return Err(Failure::TooLarge);
        }
        data["truncated"] = json!(true);
        if data.pointer("/processes/shown").is_some() {
            let count = data["processes"]["processes"]
                .as_array()
                .or_else(|| data["processes"]["programs"].as_array())
                .map_or(0, Vec::len);
            data["processes"]["shown"] = json!(count);
        }
    }
}

pub fn encode(response: Result<Value, Failure>) -> Vec<u8> {
    response.and_then(fit).unwrap_or_else(|error| {
        let value = if let Some(status) = error.status() {
            json!({"type":"result", "status":status})
        } else {
            let (code, message) = error.diagnostic();
            json!({"type":"error", "code":code, "message":message})
        };
        serde_json::to_vec(&value).expect("静态协议响应可序列化")
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn oversized_history_preserves_aligned_samples_and_marks_shrinking() {
        let stamps: Vec<String> = (0..4000)
            .map(|sample| format!("合成历史时间 {sample:04}"))
            .collect();
        let readings = vec![78.5; stamps.len()];
        let original_last = stamps.last().unwrap().clone();
        let response = json!({
            "type":"result","status":"ready",
            "series":{"at":stamps,"series":{"cpu":{"mean":readings,"max":readings}},
                "gaps":[{"from":"2026-01-01T00:00:00Z","to":"2026-01-02T00:00:00Z"}]}
        });
        let bytes = encode(Ok(response));
        assert!(bytes.len() < MAX_LINE);
        let value: Value = serde_json::from_slice(&bytes).unwrap();
        let times = value["series"]["at"].as_array().unwrap();
        assert_eq!(value["truncated"], true);
        assert!(times.len() < 4000);
        assert_eq!(
            times.len(),
            value["series"]["series"]["cpu"]["mean"]
                .as_array()
                .unwrap()
                .len()
        );
        assert_eq!(times.last().unwrap(), &original_last);
        assert_eq!(value["series"]["gaps"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn oversized_table_does_not_exceed_the_line_limit_or_report_a_wrong_total() {
        let response = json!({
            "type":"result","status":"ready","processes":{
                "matched":100,"shown":100,"processes":vec![json!({"name":"合成".repeat(300)}); 100]
            }
        });
        let bytes = encode(Ok(response));
        assert!(bytes.len() < MAX_LINE);
        let value: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(value["processes"]["matched"], 100);
        let shown = value["processes"]["processes"].as_array().unwrap().len();
        assert!((1..100).contains(&shown));
        assert_eq!(value["processes"]["shown"], shown);
    }

    #[test]
    fn unbounded_single_object_emits_a_static_error_without_private_content() {
        let response = json!({
            "type": "result",
            "overview": {"unexpected": "合成私有文字".repeat(10_000)}
        });
        let bytes = encode(Ok(response));
        let value: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(value["type"], "error");
        assert_eq!(value["code"], "ARGUS_TOO_LARGE");
        assert!(bytes.len() < 512);
    }
}
