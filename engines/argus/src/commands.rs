use crate::mcp::{Failure, Mcp};
use chrono::{DateTime, SecondsFormat};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{cmp::Ordering, time::SystemTime};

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
    Overview {},
    Processes {
        #[serde(default)]
        grouped: bool,
        #[serde(default)]
        sort: ProcessSort,
        #[serde(default = "default_descending")]
        descending: bool,
        #[serde(default)]
        search: String,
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
        #[serde(default)]
        search: String,
        #[serde(default)]
        state: ServiceState,
    },
    Startup {},
}

#[derive(Clone, Copy, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ProcessSort {
    Name,
    Pid,
    #[default]
    Cpu,
    Memory,
    Disk,
    DiskRead,
    DiskWrite,
    Network,
    Gpu,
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

#[derive(Clone, Copy, Debug, Default, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ServiceState {
    #[default]
    All,
    Running,
    Stopped,
}

fn default_descending() -> bool {
    true
}

pub fn parse(line: &[u8]) -> Result<Request, Failure> {
    let envelope: Envelope = serde_json::from_slice(line).map_err(|_| Failure::InvalidInput)?;
    if !envelope.paths.is_empty() || !envelope.exec_paths.is_empty() {
        return Err(Failure::InvalidInput);
    }
    let valid_text =
        |text: &str, size: usize| text.len() <= size && !text.chars().any(char::is_control);
    let valid = match &envelope.input {
        Request::Processes { search, .. } | Request::Services { search, .. } => {
            valid_text(search, 512)
        }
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

fn process(mcp: &mut Mcp, pid: u32) -> Result<Value, Failure> {
    let mut detail = mcp.call("get_process", json!({ "pid": pid }))?;
    if let Some(fields) = detail.as_object_mut() {
        fields.remove("windows");
        fields.remove("path");
    }
    Ok(detail)
}

fn get_optional_process(mcp: &mut Mcp, pid: u32) -> Result<Value, Failure> {
    match process(mcp, pid) {
        Err(Failure::ProcessGone) => Ok(Value::Null),
        result => result,
    }
}

fn process_sort(sort: ProcessSort) -> &'static str {
    match sort {
        ProcessSort::Pid | ProcessSort::Name | ProcessSort::Cpu => "cpu",
        ProcessSort::Memory => "memory",
        ProcessSort::Disk | ProcessSort::DiskRead | ProcessSort::DiskWrite => "disk",
        ProcessSort::Network => "network",
        ProcessSort::Gpu => "gpu",
    }
}

fn order_processes(rows: &mut [Value], sort: ProcessSort, descending: bool) {
    fn sorted_number(row: &Value, sort: ProcessSort) -> Option<f64> {
        match sort {
            ProcessSort::Pid => row["pid"].as_f64(),
            ProcessSort::Memory => row["memoryMiB"].as_f64(),
            ProcessSort::Disk => {
                let read = row["diskReadKiBps"].as_f64();
                let write = row["diskWriteKiBps"].as_f64();
                read.or(write)
                    .map(|_| read.unwrap_or(0.) + write.unwrap_or(0.))
            }
            ProcessSort::DiskRead => row["diskReadKiBps"].as_f64(),
            ProcessSort::DiskWrite => row["diskWriteKiBps"].as_f64(),
            ProcessSort::Network => row["networkKiBps"].as_f64(),
            ProcessSort::Gpu => row["gpuPercent"].as_f64(),
            _ => row["cpuPercent"].as_f64(),
        }
    }

    rows.sort_by(|a, b| {
        let relative = if matches!(sort, ProcessSort::Name) {
            let name = |row: &Value| row["name"].as_str().unwrap_or_default().to_lowercase();
            name(a).cmp(&name(b))
        } else {
            match (sorted_number(a, sort), sorted_number(b, sort)) {
                (Some(a), Some(b)) => a.total_cmp(&b),
                (None, Some(_)) => return Ordering::Greater,
                (Some(_), None) => return Ordering::Less,
                (None, None) => Ordering::Equal,
            }
        };
        if descending {
            relative.reverse()
        } else {
            relative
        }
    });
}

fn search_row(detail: &Value, grouped: bool) -> Value {
    let receive = detail["networkReceiveKiBps"].as_f64();
    let send = detail["networkSendKiBps"].as_f64();
    let mut row = json!({
        "pid": detail["pid"],
        "name": detail["name"],
        "description": detail["description"],
        "startedAt": detail["startedAt"],
        "cpuPercent": detail["cpuPercent"],
        "memoryMiB": detail["privateMemoryMiB"],
        "diskReadKiBps": detail["diskReadKiBps"],
        "diskWriteKiBps": detail["diskWriteKiBps"],
        "networkKiBps": receive.or(send).map(|_| receive.unwrap_or(0.) + send.unwrap_or(0.)),
        "gpuPercent": detail["gpuPercent"],
        "gpuMemoryMiB": detail["gpuDedicatedMiB"],
    });
    if grouped {
        row["processes"] = json!(1);
    }
    row
}

fn processes(
    mcp: &mut Mcp,
    grouped: bool,
    sort: ProcessSort,
    descending: bool,
    search: &str,
    pid: Option<u32>,
) -> Result<Value, Failure> {
    let overview = overview(mcp)?;
    let search = search.trim();
    // PID 搜索显示单独的进程行，即使页面当前处于程序分组模式。
    let grouped =
        grouped && (search.is_empty() || !search.bytes().all(|byte| byte.is_ascii_digit()));
    let rows_field = if grouped { "programs" } else { "processes" };
    let mut rows = mcp.call(
        "list_processes",
        json!({ "sortBy": process_sort(sort), "limit": 100, "byName": grouped, "nameContains": search }),
    )?;
    if let Some(fields) = rows.as_object_mut() {
        fields.remove("note");
    }
    let searched_pid = search.parse::<u32>().ok();
    let searched = searched_pid
        .map(|found| get_optional_process(mcp, found))
        .transpose()?
        .unwrap_or(Value::Null);
    let matches = rows[rows_field].as_array_mut().ok_or(Failure::Protocol)?;
    let new_match = !searched.is_null()
        && !matches.iter().any(|row| {
            row["pid"] == searched["pid"] || (grouped && row["name"] == searched["name"])
        });
    if new_match {
        matches.push(search_row(&searched, grouped));
    }
    order_processes(matches, sort, descending);
    rows["shown"] = json!(matches.len());
    if new_match {
        for field in if grouped {
            &["matched", "groups"][..]
        } else {
            &["matched"]
        } {
            rows[field] = json!(rows[field].as_u64().unwrap_or(0) + 1);
        }
    }
    let detail = match pid {
        Some(pid) if Some(pid) == searched_pid => searched,
        Some(pid) => get_optional_process(mcp, pid)?,
        None if searched_pid.is_some() => searched,
        None => Value::Null,
    };
    Ok(json!({"overview": overview, "processes": rows, "process": detail}))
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

pub fn execute(mcp: &mut Mcp, command: Request) -> Result<Value, Failure> {
    let mut data = match command {
        Request::Status {} => {
            overview(mcp)?;
            json!({})
        }
        Request::Overview {} => json!({"overview": overview(mcp)?}),
        Request::Processes {
            grouped,
            sort,
            descending,
            search,
            pid,
        } => processes(mcp, grouped, sort, descending, &search, pid)?,
        Request::Process { pid } => json!({"process": process(mcp, pid)?}),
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
        Request::Services { search, state } => {
            let state = match state {
                ServiceState::All => "all",
                ServiceState::Running => "running",
                ServiceState::Stopped => "stopped",
            };
            json!({"services": mcp.call("list_services", json!({
                "nameContains": search.trim(), "state": state, "limit": 300
            }))?})
        }
        Request::Startup {} => {
            let mut startup = mcp.call("list_startup_items", json!({}))?;
            let items = startup["items"].as_array_mut().ok_or(Failure::Protocol)?;
            for item in items {
                if let Some(fields) = item.as_object_mut() {
                    fields.remove("program");
                }
            }
            json!({"startup": startup})
        }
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
            r#"{"input":{"command":"processes","sort":"delete"}}"#,
            r#"{"input":{"command":"history","range":"400d"}}"#,
            r#"{"input":{"command":"history","range":"1h","metric":" "}}"#,
            r#"{"input":{"command":"history_moment","timestamp":-1}}"#,
            r#"{"input":{"command":"history_moment","timestamp":9007199254740991}}"#,
            r#"{"input":{"command":"services","state":"missing"}}"#,
            r#"{"input":{"command":"services","search":"\r\n"}}"#,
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
            json!({"command":"processes","sort":"diskWrite","descending":false,"grouped":true,"search":"2040","pid":2040}),
            json!({"command":"process","pid":0}),
            json!({"command":"history","range":"7d","metric":"gpu","sort":"cpuPeak"}),
            json!({"command":"history_moment","timestamp":1730000000000_i64}),
            json!({"command":"services","search":"update","state":"running"}),
            json!({"command":"startup"}),
        ] {
            let line =
                serde_json::to_vec(&json!({"input":command,"paths":[],"execPaths":[]})).unwrap();
            assert!(parse(&line).is_ok(), "{command}");
        }
    }

    #[test]
    fn process_order_puts_missing_measurements_last_in_both_directions() {
        let mut rows = [
            json!({"pid":1,"diskReadKiBps":null,"diskWriteKiBps":null}),
            json!({"pid":2,"diskReadKiBps":25,"diskWriteKiBps":1}),
            json!({"pid":3,"diskReadKiBps":null,"diskWriteKiBps":31}),
        ];
        order_processes(&mut rows, ProcessSort::Disk, false);
        assert_eq!(
            rows.each_ref().map(|entry| entry["pid"].as_u64()),
            [Some(2), Some(3), Some(1)]
        );
        order_processes(&mut rows, ProcessSort::Disk, true);
        assert_eq!(
            rows.each_ref().map(|entry| entry["pid"].as_u64()),
            [Some(3), Some(2), Some(1)]
        );
    }
}
