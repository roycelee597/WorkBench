use crate::mcp::{Failure, Mcp};
use chrono::{DateTime, SecondsFormat};
use serde::Deserialize;
use serde_json::{Value, json};
use std::time::SystemTime;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Envelope {
    input: Request,
    #[serde(default)]
    paths: Vec<Value>,
    #[serde(default)]
    exec_paths: Vec<Value>,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "command", rename_all = "snake_case", deny_unknown_fields)]
pub enum Request {
    Status {},
    NativeStatus {},
    Overview {},
    Processes {
        cursor: Option<String>,
        pid: Option<u32>,
    },
    Process {
        pid: u32,
    },
    History {
        range: HistoryRange,
        metric: Option<String>,
        #[serde(default)]
        sort: HistorySort,
    },
    HistoryMoment {
        timestamp: i64,
    },
    Services {
        cursor: Option<String>,
    },
    Startup {
        cursor: Option<String>,
    },
}

impl Request {
    pub fn uses_windows(&self) -> bool {
        !matches!(
            self,
            Self::Status {} | Self::History { .. } | Self::HistoryMoment { .. }
        )
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum HistorySort {
    #[default]
    Cpu,
    CpuPeak,
    Memory,
    Disk,
    Network,
    Gpu,
}

#[derive(Clone, Copy, Debug, Deserialize)]
pub enum HistoryRange {
    #[serde(rename = "1h")]
    Hour,
    #[serde(rename = "6h")]
    SixHours,
    #[serde(rename = "24h")]
    Day,
    #[serde(rename = "7d")]
    Week,
    #[serde(rename = "30d")]
    Month,
}

pub fn parse(line: &[u8]) -> Result<Request, Failure> {
    let envelope: Envelope = serde_json::from_slice(line).map_err(|_| Failure::InvalidInput)?;
    if !envelope.paths.is_empty() || !envelope.exec_paths.is_empty() {
        return Err(Failure::InvalidInput);
    }
    let valid_text =
        |text: &str, size: usize| text.len() <= size && !text.chars().any(char::is_control);
    let valid = match &envelope.input {
        Request::Processes { cursor, pid } => cursor.as_deref().is_none_or(|key| {
            pid.is_none()
                && key.len() == 10
                && key.bytes().all(|b| b.is_ascii_digit())
                && key.parse::<u32>().is_ok()
        }),
        Request::Startup { cursor } => cursor.as_deref().is_none_or(|key| {
            key.len() == 10 && key.bytes().all(|b| b.is_ascii_digit()) && key.parse::<u32>().is_ok()
        }),
        Request::Services { cursor } => cursor
            .as_deref()
            .is_none_or(|key| !key.is_empty() && valid_text(key, 1024)),
        Request::History { metric, .. } => metric
            .as_deref()
            .is_none_or(|text| !text.trim().is_empty() && valid_text(text, 512)),
        Request::HistoryMoment { timestamp } => to_iso(*timestamp).is_some(),
        _ => true,
    };
    if !valid {
        return Err(Failure::InvalidInput);
    }
    Ok(envelope.input)
}

fn to_iso(timestamp: i64) -> Option<String> {
    let date = DateTime::from_timestamp_millis(timestamp)?;
    let text = date.to_rfc3339_opts(SecondsFormat::Millis, true);
    (text.len() == 24 && timestamp >= 0).then_some(text)
}

fn overview(mcp: &mut Mcp) -> Result<Value, Failure> {
    mcp.call("get_overview", json!({}))
}

fn history_sort(sort: HistorySort) -> &'static str {
    match sort {
        HistorySort::Cpu => "cpu",
        HistorySort::CpuPeak => "cpuPeak",
        HistorySort::Memory => "memory",
        HistorySort::Disk => "disk",
        HistorySort::Network => "network",
        HistorySort::Gpu => "gpu",
    }
}

fn history_optional(result: Result<Value, Failure>, empty: Value) -> Result<Value, Failure> {
    match result {
        Err(Failure::NoHistory) => Ok(empty),
        result => result,
    }
}

fn history(
    mcp: &mut Mcp,
    range: HistoryRange,
    metric: Option<&str>,
    sort: HistorySort,
) -> Result<Value, Failure> {
    let now = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map_err(|_| Failure::InvalidInput)?
        .as_millis() as i64;
    let hours = match range {
        HistoryRange::Hour => 1,
        HistoryRange::SixHours => 6,
        HistoryRange::Day => 24,
        HistoryRange::Week => 7 * 24,
        HistoryRange::Month => 30 * 24,
    };
    let from = to_iso(now - hours * 3_600_000).ok_or(Failure::InvalidInput)?;
    let to = to_iso(now).ok_or(Failure::InvalidInput)?;
    let metrics = history_optional(
        mcp.call("list_history_metrics", json!({"from": from, "to": to})),
        json!({"metrics": []}),
    )?;
    let keys: Vec<&str> = metrics["metrics"]
        .as_array()
        .ok_or(Failure::Protocol)?
        .iter()
        .filter_map(|metric| metric["key"].as_str())
        .collect();
    let key = metric
        .filter(|metric| keys.contains(metric))
        .or_else(|| keys.iter().copied().find(|&metric| metric == "cpu"))
        .or_else(|| keys.first().copied());
    let empty_series = json!({"at": [], "series": {}, "gaps": []});
    let series = match key {
        Some(key) => history_optional(
            mcp.call(
                "get_history_series",
                json!({"from": from, "to": to, "keys":[key], "points":160}),
            ),
            empty_series,
        )?,
        None => empty_series,
    };
    let events = history_optional(
        mcp.call(
            "find_history_events",
            json!({"from": from, "to": to, "limit": 35}),
        ),
        json!({"events": []}),
    )?;
    let mut processes = history_optional(
        mcp.call(
            "get_history_processes",
            json!({"from": from, "to": to, "limit": 60, "sortBy": history_sort(sort)}),
        ),
        json!({"processes": []}),
    )?;
    if let Some(fields) = processes.as_object_mut() {
        fields.remove("note");
    }
    Ok(json!({
        "metrics": metrics, "series": series, "events": events, "processes": processes,
        "metric": key, "from": from, "to": to
    }))
}

pub fn execute_history(mcp: &mut Mcp, command: Request) -> Result<Value, Failure> {
    let mut data = match command {
        Request::Status {} => {
            overview(mcp)?;
            json!({})
        }
        Request::History {
            range,
            metric,
            sort,
        } => history(mcp, range, metric.as_deref(), sort)?,
        Request::HistoryMoment { timestamp } => {
            let at = to_iso(timestamp).ok_or(Failure::InvalidInput)?;
            let moment = history_optional(
                mcp.call("get_history_moment", json!({"at": at, "limit": 40})),
                Value::Null,
            )?;
            json!({"moment": moment})
        }
        _ => return Err(Failure::InvalidInput),
    };
    data["type"] = json!("result");
    data["status"] = json!("ready");
    Ok(data)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn input_rejects_mutations_unknown_fields_paths_and_illegal_arguments() {
        for input in [
            r#"{"input":{"command":"kill_process","pid":42}}"#,
            r#"{"input":{"command":"status","path":"other.exe"}}"#,
            r#"{"input":{"command":"status"},"paths":["anything"]}"#,
            r#"{"input":{"command":"status"},"execPaths":["anything"]}"#,
            r#"{"input":{"command":"process","pid":-1}}"#,
            r#"{"input":{"command":"process"}}"#,
            r#"{"input":{"command":"processes","cursor":"not-a-pid"}}"#,
            r#"{"input":{"command":"history","range":"400d"}}"#,
            r#"{"input":{"command":"history","range":"1h","metric":" "}}"#,
            r#"{"input":{"command":"history_moment","timestamp":-1}}"#,
            r#"{"input":{"command":"history_moment","timestamp":9007199254740991}}"#,
            r#"{"input":{"command":"services","cursor":""}}"#,
            r#"{"input":{"command":"services","cursor":"\r\n"}}"#,
        ] {
            assert_eq!(
                parse(input.as_bytes()).unwrap_err(),
                Failure::InvalidInput,
                "{input}"
            );
        }
    }

    #[test]
    fn valid_commands_accept_only_their_supported_arguments() {
        for command in [
            json!({"command":"status"}),
            json!({"command":"overview"}),
            json!({"command":"native_status"}),
            json!({"command":"processes","pid":2040}),
            json!({"command":"processes","cursor":"0000002040"}),
            json!({"command":"process","pid":0}),
            json!({"command":"history","range":"7d","metric":"gpu","sort":"cpuPeak"}),
            json!({"command":"history_moment","timestamp":1730000000000_i64}),
            json!({"command":"services","cursor":"example-service"}),
            json!({"command":"startup"}),
        ] {
            let line =
                serde_json::to_vec(&json!({"input":command,"paths":[],"execPaths":[]})).unwrap();
            assert!(parse(&line).is_ok(), "{command}");
        }
    }

    #[test]
    fn only_history_and_its_status_use_argus() {
        assert!(!Request::Status {}.uses_windows());
        assert!(!Request::HistoryMoment { timestamp: 0 }.uses_windows());
        assert!(Request::NativeStatus {}.uses_windows());
        assert!(Request::Overview {}.uses_windows());
        assert!(Request::Startup { cursor: None }.uses_windows());
    }
}
