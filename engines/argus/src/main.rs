mod commands;
mod history;
mod native;
mod protocol;

use protocol::Failure;
use serde_json::Value;
use std::io::{self, Write};

fn run() -> Result<Value, Failure> {
    let line = protocol::read_line(&mut io::stdin().lock()).map_err(|_| Failure::InvalidInput)?;
    native::execute(commands::parse(&line)?)
}

fn main() -> io::Result<()> {
    let mut line = protocol::encode(run());
    line.push(b'\n');
    // 标准输出只传 WorkBench 协议消息，不打印系统数据日志。
    io::stdout().lock().write_all(&line)
}
