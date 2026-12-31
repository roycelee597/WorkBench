use crate::{commands::Request, protocol::Failure};
use serde_json::Value;

#[cfg(windows)]
mod connections;
#[cfg(windows)]
mod disk_client;
#[cfg(windows)]
mod inventory;
#[cfg(windows)]
mod performance;
#[cfg(windows)]
mod process_windows;
#[cfg(windows)]
mod processes;
#[cfg(windows)]
mod programs;
#[cfg(windows)]
mod session;

#[cfg(windows)]
pub use session::monitor_session;

#[cfg(not(windows))]
pub fn monitor_session(
    _: crate::commands::MonitorSelection,
    _: &mut impl std::io::Write,
) -> Result<(), Failure> {
    Err(Failure::WindowsUnavailable)
}

pub fn execute(request: Request) -> Result<Value, Failure> {
    use std::{sync::mpsc, thread, time::Duration};

    let timeout = if matches!(&request, Request::ProgramMetadata { .. }) {
        Duration::from_millis(1_500)
    } else {
        Duration::from_secs(8)
    };
    let (sender, receiver) = mpsc::sync_channel(1);
    thread::spawn(move || {
        let _ = sender.send(read(request));
    });
    // 进程每次只服务一个请求。主线程输出超时后退出，宿主仍可通过 Job 取消整次任务。
    receiver
        .recv_timeout(timeout)
        .map_err(|error| match error {
            mpsc::RecvTimeoutError::Timeout => Failure::WindowsTimeout,
            mpsc::RecvTimeoutError::Disconnected => Failure::WindowsUnavailable,
        })?
}

#[cfg(any(windows, test))]
use serde_json::json;

#[cfg(any(windows, test))]
const PAGE_ROWS: usize = 256;

#[cfg(any(windows, test))]
fn result() -> Value {
    json!({"type":"result", "status":"ready", "source":"windows"})
}

#[cfg(test)]
fn fits(response: &Value) -> bool {
    crate::protocol::fits(response)
}

#[cfg(any(windows, test))]
fn page(
    mut response: Value,
    group: &str,
    field: &str,
    mut entries: Vec<(String, Value)>,
    cursor: Option<&str>,
) -> Result<Value, Failure> {
    fn wire_bytes(value: &Value) -> Result<usize, Failure> {
        serde_json::to_vec(value)
            .map(|bytes| bytes.len())
            .map_err(|_| Failure::WindowsUnavailable)
    }

    response["nextCursor"] = Value::Null;
    // 空数组的两个括号已在信封内，预留换行，并以实际游标长度替代 null。
    let envelope = wire_bytes(&response)? - 4 + 1;
    entries.sort_unstable_by(|a, b| a.0.cmp(&b.0));
    let mut remaining = entries
        .into_iter()
        .filter(|(key, _)| cursor.is_none_or(|after| key.as_str() > after))
        .peekable();
    let mut last = Value::Null;
    let mut used = envelope;
    for _ in 0..PAGE_ROWS {
        let Some((key, row)) = remaining.next() else {
            break;
        };
        let next = json!(key);
        let added = wire_bytes(&row)? + usize::from(!last.is_null());
        if used + added + wire_bytes(&next)?.max(4) >= crate::protocol::MAX_LINE {
            if last.is_null() {
                return Err(Failure::WindowsTooLarge);
            }
            response["nextCursor"] = last;
            return Ok(response);
        }
        response[group][field]
            .as_array_mut()
            .expect("原生分页数组已初始化")
            .push(row);
        used += added;
        last = next;
    }
    response["nextCursor"] = if remaining.peek().is_some() {
        last
    } else {
        Value::Null
    };
    Ok(response)
}

fn read(request: Request) -> Result<Value, Failure> {
    match request {
        Request::History {
            range,
            metric,
            sort,
        } => crate::history::query(range, metric, sort),
        Request::HistoryMoment { timestamp } => crate::history::moment(timestamp),
        other => read_windows(other),
    }
}

#[cfg(not(windows))]
fn read_windows(_: Request) -> Result<Value, Failure> {
    Err(Failure::WindowsUnavailable)
}

#[cfg(windows)]
fn read_windows(request: Request) -> Result<Value, Failure> {
    let mut response = result();
    match request {
        Request::NativeStatus {} => Ok(response),
        Request::Overview {} => {
            response["overview"] = performance::overview()?;
            Ok(response)
        }
        Request::HistorySample {} => {
            let started = std::time::Instant::now();
            let (system, processes) = std::thread::scope(|scope| {
                let system = scope.spawn(performance::history_metrics);
                let processes = processes::history_top_processes()?;
                let system = system.join().map_err(|_| Failure::WindowsUnavailable)??;
                Ok::<_, Failure>((system, processes))
            })?;
            let at = crate::history::now_millis()?;
            crate::history::record(at, &system, &processes)?;
            response["sampledAt"] = json!(crate::history::iso_time(at));
            response["samplingMilliseconds"] = json!(started.elapsed().as_millis());
            Ok(response)
        }
        Request::Processes { cursor, pid } => {
            let snapshot = if cursor.is_none() {
                std::thread::scope(|scope| {
                    let overview = scope.spawn(performance::overview);
                    let snapshot = processes::capture(pid, true)?;
                    response["overview"] = overview
                        .join()
                        .ok()
                        .and_then(Result::ok)
                        .unwrap_or(Value::Null);
                    Ok::<_, Failure>(snapshot)
                })?
            } else {
                processes::capture(None, true)?
            };
            if cursor.is_none() {
                response["process"] = snapshot.detail.unwrap_or(Value::Null);
            }
            let total = snapshot.rows.len();
            response["processes"] = json!({"listed":total, "matched":total, "processes":[]});
            let entries = snapshot
                .rows
                .into_iter()
                .map(|row| {
                    let key = format!("{:010}", row.pid);
                    serde_json::to_value(row)
                        .map(|value| (key, value))
                        .map_err(|_| Failure::WindowsUnavailable)
                })
                .collect::<Result<_, _>>()?;
            page(
                response,
                "processes",
                "processes",
                entries,
                cursor.as_deref(),
            )
        }
        Request::Process { pid } => {
            response["process"] = processes::capture(Some(pid), false)?
                .detail
                .unwrap_or(Value::Null);
            Ok(response)
        }
        Request::Connections { cursor } => connections::read(cursor.as_deref()),
        Request::ProgramMetadata { targets } => {
            response["programs"] = json!(programs::ProgramCache::default().read(targets));
            Ok(response)
        }
        Request::Services { cursor } => {
            let rows = inventory::services()?;
            let total = rows.len();
            let running = rows.iter().filter(|row| row["state"] == "running").count();
            response["services"] =
                json!({"total":total, "running":running, "matched":total, "services":[]});
            let entries = rows
                .into_iter()
                .map(|value| {
                    let key = value["name"]
                        .as_str()
                        .unwrap_or_default()
                        .to_ascii_lowercase();
                    (key, value)
                })
                .collect();
            page(response, "services", "services", entries, cursor.as_deref())
        }
        Request::Startup { cursor } => {
            let rows = inventory::startup()?;
            response["startup"] = json!({"items":[]});
            let entries = rows
                .into_iter()
                .enumerate()
                .map(|(index, value)| (format!("{index:010}"), value))
                .collect();
            page(response, "startup", "items", entries, cursor.as_deref())
        }
        _ => Err(Failure::InvalidInput),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn process_and_service_pages_recover_every_row_below_line_limit() {
        for group in ["processes", "services"] {
            let entries: Vec<_> = (0..510)
                .rev()
                .map(|i| {
                    (
                        format!("{i:010}"),
                        json!({"id":i,"name":"合成".repeat(if i % 5 == 0 { 700 } else { 20 })}),
                    )
                })
                .collect();
            let mut cursor = None;
            let mut ids = vec![];
            loop {
                let mut response = result();
                response[group] = json!({"listed":510, "rows":[]});
                let response =
                    page(response, group, "rows", entries.clone(), cursor.as_deref()).unwrap();
                assert!(fits(&response));
                assert!(response.get("truncated").is_none());
                let rows = response[group]["rows"].as_array().unwrap();
                assert!(!rows.is_empty() && rows.len() <= PAGE_ROWS);
                ids.extend(rows.iter().map(|row| row["id"].as_u64().unwrap()));
                cursor = response["nextCursor"].as_str().map(str::to_owned);
                if cursor.is_none() {
                    break;
                }
            }
            assert_eq!(ids, (0..510).collect::<Vec<_>>());
        }
    }

    #[test]
    fn oversized_native_row_returns_error_instead_of_silently_dropping_it() {
        let mut response = result();
        response["services"] = json!({"rows":[]});
        assert_eq!(
            page(
                response,
                "services",
                "rows",
                vec![(
                    "service".into(),
                    json!("x".repeat(crate::protocol::MAX_LINE))
                )],
                None
            ),
            Err(Failure::WindowsTooLarge)
        );
    }
}
