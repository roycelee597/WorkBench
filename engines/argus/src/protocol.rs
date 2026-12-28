use serde_json::{Value, json};
use std::io::{self, BufRead, Read};

pub const MAX_LINE: usize = 64 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Failure {
    InvalidInput,
    WindowsUnavailable,
    WindowsTimeout,
    WindowsTooLarge,
    HistoryUnavailable,
}

impl Failure {
    fn diagnostic(self) -> (&'static str, &'static str) {
        match self {
            Self::InvalidInput => ("WINDOWS_INVALID_INPUT", "系统监控请求的命令或参数无效。"),
            Self::WindowsUnavailable => ("WINDOWS_UNAVAILABLE", "Windows 暂时无法提供系统数据。"),
            Self::WindowsTimeout => ("WINDOWS_TIMEOUT", "等待 Windows 系统数据超时。"),
            Self::WindowsTooLarge => (
                "WINDOWS_RESULT_TOO_LARGE",
                "Windows 返回的单项数据超过大小限制。",
            ),
            Self::HistoryUnavailable => (
                "MONITOR_HISTORY_UNAVAILABLE",
                "暂时无法访问系统监控的本机历史。",
            ),
        }
    }
}

pub fn read_line(reader: &mut impl BufRead) -> io::Result<Vec<u8>> {
    read_optional_line(reader)?
        .ok_or_else(|| io::Error::new(io::ErrorKind::UnexpectedEof, "无请求"))
}

pub fn read_optional_line(reader: &mut impl BufRead) -> io::Result<Option<Vec<u8>>> {
    let mut line = Vec::new();
    reader.take(MAX_LINE as u64).read_until(b'\n', &mut line)?;
    if line.is_empty() {
        return Ok(None);
    }
    if line.len() >= MAX_LINE || line.last() != Some(&b'\n') {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "JSON 行无效"));
    }
    Ok(Some(line))
}

#[cfg(test)]
pub fn fits(response: &Value) -> bool {
    serde_json::to_vec(response).is_ok_and(|line| line.len() + 1 < MAX_LINE)
}

pub fn checked_encode(value: &Value) -> Result<Vec<u8>, Failure> {
    let line = serde_json::to_vec(value).map_err(|_| Failure::WindowsUnavailable)?;
    if line.len() + 1 < MAX_LINE {
        Ok(line)
    } else {
        Err(Failure::WindowsTooLarge)
    }
}

pub fn encode(response: Result<Value, Failure>) -> Vec<u8> {
    response
        .and_then(|value| checked_encode(&value))
        .unwrap_or_else(|error| {
            let (code, message) = error.diagnostic();
            serde_json::to_vec(&json!({"type":"error", "code":code, "message":message}))
                .expect("静态协议响应可序列化")
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn oversized_protocol_input_and_output_are_bounded() {
        let mut input = vec![b' '; MAX_LINE - 1];
        input.push(b'\n');
        assert!(read_line(&mut Cursor::new(input)).is_err());
        assert_eq!(read_line(&mut Cursor::new(b"{}\n")).unwrap(), b"{}\n");
        let response = encode(Ok(json!({"private":"合成私有文字".repeat(MAX_LINE)})));
        assert!(response.len() < 512);
        let value: Value = serde_json::from_slice(&response).unwrap();
        assert_eq!(value["code"], "WINDOWS_RESULT_TOO_LARGE");
        assert!(value.get("private").is_none());
    }
}
