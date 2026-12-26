mod commands;
mod installation;
mod mcp;
mod native;
mod output;

use mcp::Mcp;
use serde_json::{Value, json};
use std::{
    io::{self, Write},
    time::Duration,
};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(8);

fn run() -> Result<Value, mcp::Failure> {
    let line = mcp::read_line(&mut io::stdin().lock(), output::MAX_LINE)
        .map_err(|_| mcp::Failure::InvalidInput)?;
    let command = commands::parse(&line)?;
    if command.uses_windows() {
        return native::execute(command);
    }
    let Some(executable) = installation::discover() else {
        return Ok(json!({"type":"result","status":"not_installed"}));
    };
    let mut mcp = Mcp::launch(&executable, REQUEST_TIMEOUT)?;
    commands::execute_history(&mut mcp, command)
}

fn main() -> io::Result<()> {
    let mut line = output::encode(run());
    line.push(b'\n');
    // 标准输出只传 WorkBench 协议消息，不打印 MCP 原始回复或系统数据日志。
    io::stdout().lock().write_all(&line)
}

#[cfg(test)]
mod tests;
