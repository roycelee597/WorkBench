use serde_json::{Value, json};
use std::{
    io::{self, BufRead, BufReader, Read, Write},
    path::Path,
    process::{Child, Command, Stdio},
    sync::mpsc::{self, Sender},
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

const MAX_REPLY: usize = 4 * 1024 * 1024;
const EXIT_GRACE: Duration = Duration::from_millis(250);
const POLL_INTERVAL: Duration = Duration::from_millis(5);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Failure {
    NotRunning,
    AiAccessOff,
    Busy,
    VersionMismatch,
    ProcessGone,
    NoHistory,
    Timeout,
    Launch,
    Protocol,
    Refused,
    TooLarge,
    InvalidInput,
    WindowsUnavailable,
    WindowsTimeout,
    WindowsTooLarge,
}

impl Failure {
    pub fn status(self) -> Option<&'static str> {
        match self {
            Self::NotRunning => Some("not_running"),
            Self::AiAccessOff => Some("ai_access_off"),
            Self::Busy | Self::Timeout => Some("busy"),
            Self::VersionMismatch => Some("version_mismatch"),
            _ => None,
        }
    }

    pub fn diagnostic(self) -> (&'static str, &'static str) {
        match self {
            Self::ProcessGone => ("ARGUS_PROCESS_GONE", "该进程已退出或尚未采集到。"),
            Self::NoHistory => ("ARGUS_NO_HISTORY", "所选时间范围内暂无历史记录。"),
            Self::Launch => ("ARGUS_LAUNCH", "无法启动 Argus 的只读接口。"),
            Self::Protocol => ("ARGUS_PROTOCOL", "Argus 的响应格式无法识别。"),
            Self::Refused => ("ARGUS_REFUSED", "Argus 暂时无法提供所请求的数据。"),
            Self::TooLarge => ("ARGUS_TOO_LARGE", "Argus 返回的数据超过大小限制。"),
            Self::InvalidInput => ("ARGUS_INVALID_INPUT", "系统监控请求的命令或参数无效。"),
            Self::WindowsUnavailable => ("WINDOWS_UNAVAILABLE", "Windows 暂时无法提供系统数据。"),
            Self::WindowsTimeout => ("WINDOWS_TIMEOUT", "等待 Windows 系统数据超时。"),
            Self::WindowsTooLarge => (
                "WINDOWS_RESULT_TOO_LARGE",
                "Windows 返回的单项数据超过大小限制。",
            ),
            _ => ("ARGUS_UNAVAILABLE", "Argus 暂时无法提供系统数据。"),
        }
    }
}

fn refusal(text: &str) -> Failure {
    let text = text.to_ascii_lowercase();
    if text.contains("argus is not running") {
        Failure::NotRunning
    } else if text.contains("ai access is turned off") || text.contains("ai access is off") {
        Failure::AiAccessOff
    } else if text.contains("different versions") {
        Failure::VersionMismatch
    } else if text.contains("argus is busy") || text.contains("has not taken its first sample") {
        Failure::Busy
    } else if text.contains("was running at the latest sample") && text.starts_with("no process ") {
        Failure::ProcessGone
    } else if text.contains("history is not available")
        || text.contains("nothing was recorded")
        || text.contains("no record")
    {
        Failure::NoHistory
    } else {
        Failure::Refused
    }
}

fn request(id: u64, tool: &str, arguments: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": "tools/call",
        "params": {"name": tool, "arguments": arguments},
    })
}

fn parse_reply(line: &[u8], id: u64) -> Result<Value, Failure> {
    let reply: Value = serde_json::from_slice(line).map_err(|_| Failure::Protocol)?;
    if reply["jsonrpc"] != "2.0" || reply["id"] != id {
        return Err(Failure::Protocol);
    }
    if reply.get("error").is_some() {
        return Err(Failure::Refused);
    }
    let result = &reply["result"];
    let content = &result["content"][0];
    let text = content["text"]
        .as_str()
        .filter(|_| content["type"] == "text")
        .ok_or(Failure::Protocol)?;
    match result["isError"].as_bool() {
        Some(true) => Err(refusal(text)),
        Some(false) => {
            let data: Value = serde_json::from_str(text).map_err(|_| Failure::Protocol)?;
            if data.is_object() {
                Ok(data)
            } else {
                Err(Failure::Protocol)
            }
        }
        None => Err(Failure::Protocol),
    }
}

pub fn read_line(reader: &mut impl BufRead, limit: usize) -> io::Result<Vec<u8>> {
    let mut line = Vec::new();
    reader.take(limit as u64 + 1).read_until(b'\n', &mut line)?;
    if line.len() > limit || line.last() != Some(&b'\n') {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "JSON 行无效"));
    }
    Ok(line)
}

struct Exchange {
    message: Value,
    response: Sender<Result<Vec<u8>, Failure>>,
}

pub struct Mcp {
    child: Child,
    #[cfg(windows)]
    job: std::os::windows::io::OwnedHandle,
    queue: Option<Sender<Exchange>>,
    worker: Option<JoinHandle<()>>,
    started: Instant,
    timeout: Duration,
    next_id: u64,
}

impl Mcp {
    pub fn launch(executable: &Path, timeout: Duration) -> Result<Self, Failure> {
        #[cfg(windows)]
        use std::os::windows::process::CommandExt;

        let mut command = Command::new(executable);
        command
            .arg("--mcp")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        if let Some(directory) = executable.parent() {
            command.current_dir(directory);
        }
        #[cfg(windows)]
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW

        let started = Instant::now();
        let mut child = command.spawn().map_err(|_| Failure::Launch)?;
        #[cfg(windows)]
        let job = match child_job(&child) {
            Ok(job) => job,
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(error);
            }
        };
        let mut stdin = child.stdin.take().expect("已创建 MCP 输入管道");
        let mut stdout = BufReader::new(child.stdout.take().expect("已创建 MCP 输出管道"));
        let (queue, calls) = mpsc::channel::<Exchange>();
        let worker = thread::spawn(move || {
            while let Ok(exchange) = calls.recv() {
                let response = (|| {
                    serde_json::to_writer(&mut stdin, &exchange.message)
                        .map_err(|_| Failure::Protocol)?;
                    stdin.write_all(b"\n").map_err(|_| Failure::Protocol)?;
                    stdin.flush().map_err(|_| Failure::Protocol)?;
                    read_line(&mut stdout, MAX_REPLY).map_err(|_| Failure::Protocol)
                })();
                let succeeded = response.is_ok();
                let _ = exchange.response.send(response);
                if !succeeded {
                    break;
                }
            }
        });
        Ok(Self {
            child,
            #[cfg(windows)]
            job,
            queue: Some(queue),
            worker: Some(worker),
            started,
            timeout,
            next_id: 1,
        })
    }

    pub fn call(&mut self, tool: &str, arguments: Value) -> Result<Value, Failure> {
        let remaining = self
            .timeout
            .checked_sub(self.started.elapsed())
            .ok_or(Failure::Timeout)?;
        let id = self.next_id;
        self.next_id += 1;
        let (response, incoming) = mpsc::channel();
        self.queue
            .as_ref()
            .ok_or(Failure::Protocol)?
            .send(Exchange {
                message: request(id, tool, arguments),
                response,
            })
            .map_err(|_| Failure::Protocol)?;
        let line = incoming
            .recv_timeout(remaining)
            .map_err(|error| match error {
                mpsc::RecvTimeoutError::Timeout => Failure::Timeout,
                mpsc::RecvTimeoutError::Disconnected => Failure::Protocol,
            })??;
        parse_reply(&line, id)
    }

    fn close(&mut self) {
        // 结束请求队列后，工作线程会关闭 stdin，让 Argus 正常退出。
        self.queue.take();
        let begin = Instant::now();
        while matches!(self.child.try_wait(), Ok(None)) && begin.elapsed() < EXIT_GRACE {
            thread::sleep(POLL_INTERVAL);
        }
        #[cfg(windows)]
        {
            use std::os::windows::io::AsRawHandle;
            use windows_sys::Win32::System::JobObjects::TerminateJobObject;

            // Job 仅包含本次启动的桥接进程及其后代，退出后也处理其遗留子进程。
            unsafe { TerminateJobObject(self.job.as_raw_handle(), 1) };
        }
        if matches!(self.child.try_wait(), Ok(None) | Err(_)) {
            let _ = self.child.kill();
        }
        let _ = self.child.wait();
        if let Some(worker) = self.worker.take() {
            #[cfg(windows)]
            let _ = worker.join();
            #[cfg(not(windows))]
            if worker.is_finished() {
                let _ = worker.join();
            }
        }
    }
}

impl Drop for Mcp {
    fn drop(&mut self) {
        self.close();
    }
}

#[cfg(windows)]
fn child_job(child: &Child) -> Result<std::os::windows::io::OwnedHandle, Failure> {
    use std::{
        mem::size_of,
        os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
        ptr::null,
    };
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
        SetInformationJobObject,
    };

    // 当前进程持有关闭时即清理的嵌套 Job。Argus 正常运行的进程不在其中。
    let raw = unsafe { CreateJobObjectW(null(), null()) };
    if raw.is_null() {
        return Err(Failure::Launch);
    }
    let job = unsafe { OwnedHandle::from_raw_handle(raw) };
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    let configured = unsafe {
        SetInformationJobObject(
            job.as_raw_handle(),
            JobObjectExtendedLimitInformation,
            (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )
    };
    if configured == 0
        || unsafe { AssignProcessToJobObject(job.as_raw_handle(), child.as_raw_handle()) } == 0
    {
        return Err(Failure::Launch);
    }
    Ok(job)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reply(id: u64, is_error: bool, text: &str) -> Vec<u8> {
        serde_json::to_vec(&json!({
            "jsonrpc":"2.0", "id":id,
            "result":{"content":[{"type":"text","text":text}],"isError":is_error}
        }))
        .unwrap()
    }

    #[test]
    fn json_rpc_tools_call_without_handshake() {
        assert_eq!(
            request(7, "get_process", json!({"pid":42})),
            json!({
                "jsonrpc":"2.0","id":7,"method":"tools/call",
                "params":{"name":"get_process","arguments":{"pid":42}}
            })
        );
    }

    #[test]
    fn double_json_decoding_and_response_id_validation() {
        let data = reply(7, false, r#"{"cpu":{"usagePercent":20.3}}"#);
        assert_eq!(parse_reply(&data, 7).unwrap()["cpu"]["usagePercent"], 20.3);
        assert_eq!(parse_reply(&data, 8), Err(Failure::Protocol));
        assert_eq!(
            parse_reply(&reply(7, false, "not json"), 7),
            Err(Failure::Protocol)
        );
    }

    #[test]
    fn mcp_tool_errors_map_to_chinese_ui_codes() {
        for (text, expected, code) in [
            (
                "Argus is not running. Open it first.",
                Failure::NotRunning,
                Some("not_running"),
            ),
            (
                "AI access is turned off in settings.",
                Failure::AiAccessOff,
                Some("ai_access_off"),
            ),
            (
                "Argus is busy. Try again shortly.",
                Failure::Busy,
                Some("busy"),
            ),
            (
                "The two parts are running different versions.",
                Failure::VersionMismatch,
                Some("version_mismatch"),
            ),
            (
                "No process 3 was running at the latest sample.",
                Failure::ProcessGone,
                None,
            ),
            (
                "Nothing was recorded at this time.",
                Failure::NoHistory,
                None,
            ),
            ("sensitive_unknown_text", Failure::Refused, None),
        ] {
            assert_eq!(parse_reply(&reply(3, true, text), 3), Err(expected));
            assert_eq!(expected.status(), code);
        }
    }

    #[test]
    fn input_lines_must_fit_with_the_newline() {
        assert_eq!(read_line(&mut &b"123\n"[..], 4).unwrap(), b"123\n");
        assert!(read_line(&mut &b"12345\n"[..], 4).is_err());
        assert!(read_line(&mut &b"123"[..], 4).is_err());
    }
}
