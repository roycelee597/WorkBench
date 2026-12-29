mod commands;
mod history;
mod native;
mod protocol;

use commands::{MonitorSelection, Request};
use protocol::Failure;
use std::io::{self, Write};

fn request() -> Result<Request, Failure> {
    let line = protocol::read_line(&mut io::stdin().lock()).map_err(|_| Failure::InvalidInput)?;
    commands::parse(&line)
}

fn main() -> io::Result<()> {
    let mut output = io::stdout().lock();
    let response = match request() {
        Ok(Request::MonitorSession {
            processes,
            pid,
            connections,
        }) => {
            match native::monitor_session(
                MonitorSelection {
                    processes,
                    pid,
                    connections,
                },
                &mut output,
            ) {
                Ok(()) => return Ok(()),
                Err(error) => Err(error),
            }
        }
        Ok(request) => native::execute(request),
        Err(error) => Err(error),
    };
    let mut line = protocol::encode(response);
    line.push(b'\n');
    // 标准输出只传 WorkBench 协议消息，不打印系统数据日志。
    output.write_all(&line)
}
