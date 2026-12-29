use crate::protocol::Failure;
use serde::Deserialize;
use serde_json::Value;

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
    HistorySample {},
    MonitorSession {
        processes: bool,
        pid: Option<u32>,
        #[serde(default)]
        connections: bool,
    },
    ProgramMetadata {
        targets: Vec<ProgramTarget>,
    },
    Connections {
        #[serde(default, deserialize_with = "connection_cursor")]
        cursor: Option<String>,
    },
    Services {
        cursor: Option<String>,
    },
    Startup {
        cursor: Option<String>,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MonitorSelection {
    pub processes: bool,
    pub pid: Option<u32>,
    pub connections: bool,
}

#[derive(Clone, Debug, Deserialize, serde::Serialize, Hash, PartialEq, Eq)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum ProgramTarget {
    Process { pid: u32, started_at: String },
    Startup { id: String },
}

impl ProgramTarget {
    fn valid(&self) -> bool {
        match self {
            Self::Process { pid, started_at } => {
                *pid != 0
                    && started_at.len() <= 40
                    && chrono::DateTime::parse_from_rfc3339(started_at).is_ok()
            }
            Self::Startup { id } => id.strip_prefix("startup-").is_some_and(|key| {
                key.len() == 16
                    && key
                        .bytes()
                        .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
            }),
        }
    }
}

#[derive(Debug, Deserialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum MonitorControl {
    Select {
        processes: bool,
        pid: Option<u32>,
        #[serde(default)]
        connections: bool,
    },
    Programs {
        #[serde(rename = "requestId")]
        request_id: String,
        targets: Vec<ProgramTarget>,
    },
}

fn valid_targets(targets: &[ProgramTarget], max: usize) -> bool {
    (1..=max).contains(&targets.len()) && targets.iter().all(ProgramTarget::valid)
}

pub fn parse_monitor_control(line: &[u8]) -> Result<MonitorControl, Failure> {
    let input = serde_json::from_slice(line).map_err(|_| Failure::InvalidInput)?;
    if let MonitorControl::Programs {
        request_id,
        targets,
    } = &input
        && (request_id.is_empty()
            || request_id.len() > 64
            || !request_id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
            || !valid_targets(targets, 12))
    {
        return Err(Failure::InvalidInput);
    }
    Ok(input)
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

fn connection_cursor<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<String>, D::Error> {
    let key = String::deserialize(deserializer)?;
    // 协议、两个端点的地址/范围/端口、PID 以及同键行序号，均为定宽十六进制。
    if key.len() == 105
        && matches!(key.as_bytes().first(), Some(b'0'..=b'3'))
        && key
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
    {
        Ok(Some(key))
    } else {
        Err(serde::de::Error::custom("连接分页游标无效"))
    }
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
        Request::HistoryMoment { timestamp } => {
            (0..=crate::history::LATEST_TIMESTAMP).contains(timestamp)
        }
        Request::ProgramMetadata { targets } => valid_targets(targets, 6),
        _ => true,
    };
    if !valid {
        return Err(Failure::InvalidInput);
    }
    Ok(envelope.input)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn input_rejects_mutations_unknown_fields_paths_and_illegal_arguments() {
        for input in [
            r#"{"input":{"command":"kill_process","pid":42}}"#,
            r#"{"input":{"command":"history_sample","path":"other.sqlite"}}"#,
            r#"{"input":{"command":"history_moment","timestamp":1},"paths":["anything"]}"#,
            r#"{"input":{"command":"history_sample"},"execPaths":["anything"]}"#,
            r#"{"input":{"command":"process","pid":-1}}"#,
            r#"{"input":{"command":"process"}}"#,
            r#"{"input":{"command":"monitor_session","pid":2040}}"#,
            r#"{"input":{"command":"monitor_session","processes":true,"pid":-1}}"#,
            r#"{"input":{"command":"monitor_session","processes":true,"cursor":"next"}}"#,
            r#"{"input":{"command":"monitor_session","processes":false},"execPaths":["handle"]}"#,
            r#"{"input":{"command":"processes","cursor":"not-a-pid"}}"#,
            r#"{"input":{"command":"history","range":"400d"}}"#,
            r#"{"input":{"command":"history","range":"1h","metric":" "}}"#,
            r#"{"input":{"command":"history_moment","timestamp":-1}}"#,
            r#"{"input":{"command":"history_moment","timestamp":9007199254740991}}"#,
            r#"{"input":{"command":"services","cursor":""}}"#,
            r#"{"input":{"command":"services","cursor":"\r\n"}}"#,
            r#"{"input":{"command":"connections","cursor":null}}"#,
            r#"{"input":{"command":"connections","cursor":1}}"#,
            r#"{"input":{"command":"connections","pid":1}}"#,
            r#"{"input":{"command":"connections","paths":[]}}"#,
            r#"{"input":{"command":"connections","execPaths":[]}}"#,
            r#"{"input":{"command":"connections"},"paths":["handle"]}"#,
            r#"{"input":{"command":"connections"},"execPaths":["handle"]}"#,
            r#"{"input":{"command":"connections","cursor":"\r\n"}}"#,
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
            json!({"command":"overview"}),
            json!({"command":"native_status"}),
            json!({"command":"processes","pid":2040}),
            json!({"command":"processes","cursor":"0000002040"}),
            json!({"command":"process","pid":0}),
            json!({"command":"history","range":"7d","metric":"gpu","sort":"cpuPeak"}),
            json!({"command":"history_moment","timestamp":1730000000000_i64}),
            json!({"command":"history_sample"}),
            json!({"command":"monitor_session","processes":false}),
            json!({"command":"monitor_session","processes":true,"pid":2040}),
            json!({"command":"connections"}),
            json!({"command":"connections","cursor":"0".repeat(105)}),
            json!({"command":"services","cursor":"example-service"}),
            json!({"command":"startup"}),
        ] {
            let line =
                serde_json::to_vec(&json!({"input":command,"paths":[],"execPaths":[]})).unwrap();
            assert!(parse(&line).is_ok(), "{command}");
        }
    }

    #[test]
    fn connection_cursor_is_bounded_lowercase_hex_with_a_known_protocol() {
        for cursor in [
            String::new(),
            "0".repeat(106),
            "f".repeat(105),
            format!("0{}", "A".repeat(104)),
            format!("{}界", "0".repeat(102)),
        ] {
            let line =
                serde_json::to_vec(&json!({"input":{"command":"connections","cursor":cursor}}))
                    .unwrap();
            assert_eq!(parse(&line).unwrap_err(), Failure::InvalidInput);
        }
    }

    #[test]
    fn one_shot_program_metadata_has_its_own_small_request_limit() {
        let target = json!({"kind":"startup","id":"startup-1234567890abcdef"});
        for (count, valid) in [(0, false), (1, true), (6, true), (7, false)] {
            let request = json!({"input":{"command":"program_metadata","targets":vec![target.clone(); count]}});
            assert_eq!(parse(&serde_json::to_vec(&request).unwrap()).is_ok(), valid);
        }
        for target in [
            json!({"kind":"startup","id":"startup-1234567890ABCDEF"}),
            json!({"kind":"startup","id":"startup-1234567890abcdef","path":"synthetic"}),
            json!({"kind":"process","pid":0,"startedAt":"2026-01-01T00:00:00Z"}),
            json!({"kind":"process","pid":1,"startedAt":"unknown"}),
        ] {
            let request = json!({"input":{"command":"program_metadata","targets":[target]}});
            assert_eq!(
                parse(&serde_json::to_vec(&request).unwrap()).unwrap_err(),
                Failure::InvalidInput
            );
        }
    }

    #[test]
    fn monitor_control_accepts_selection_and_bounded_program_targets() {
        assert_eq!(
            parse_monitor_control(br#"{"type":"select","processes":true,"pid":2040}"#),
            Ok(MonitorControl::Select {
                processes: true,
                pid: Some(2040),
                connections: false
            }),
        );
        assert_eq!(
            parse_monitor_control(
                br#"{"type":"select","processes":false,"connections":true,"pid":null}"#
            ),
            Ok(MonitorControl::Select {
                processes: false,
                pid: None,
                connections: true
            }),
        );
        for invalid in [
            r#"{"type":"select","pid":2040}"#,
            r#"{"type":"select","processes":false,"pid":-1}"#,
            r#"{"type":"select","processes":false,"pid":4294967296}"#,
            r#"{"type":"select","processes":true,"paths":[]}"#,
            r#"{"type":"kill_process","processes":true,"pid":2040}"#,
            r#"{"type":"programs","requestId":"abc","targets":[]}"#,
            r#"{"type":"programs","requestId":"abc","targets":[{"kind":"startup","id":"path"}]}"#,
            r#"{"type":"programs","requestId":"abc","targets":[{"kind":"process","pid":7,"startedAt":"2025-01-01T00:00:00Z","path":"unknown"}]}"#,
        ] {
            assert_eq!(
                parse_monitor_control(invalid.as_bytes()),
                Err(Failure::InvalidInput)
            );
        }
        assert!(matches!(parse_monitor_control(br#"{"type":"programs","requestId":"abc","targets":[{"kind":"startup","id":"startup-1234567890abcdef"},{"kind":"process","pid":7,"startedAt":"2025-01-01T00:00:00.123456700Z"}]}"#), Ok(MonitorControl::Programs { .. })));
    }
}
