use super::{PAGE_ROWS, page, processes, result};
use crate::protocol::Failure;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    ffi::c_void,
    mem::{offset_of, size_of},
    net::{IpAddr, Ipv4Addr, Ipv6Addr},
    ptr::null_mut,
};
use windows_sys::Win32::{
    Foundation::{ERROR_INSUFFICIENT_BUFFER, ERROR_SUCCESS},
    NetworkManagement::IpHelper::{
        GetExtendedTcpTable, GetExtendedUdpTable, MIB_TCP_STATE_CLOSE_WAIT, MIB_TCP_STATE_CLOSED,
        MIB_TCP_STATE_CLOSING, MIB_TCP_STATE_DELETE_TCB, MIB_TCP_STATE_ESTAB,
        MIB_TCP_STATE_FIN_WAIT1, MIB_TCP_STATE_FIN_WAIT2, MIB_TCP_STATE_LAST_ACK,
        MIB_TCP_STATE_LISTEN, MIB_TCP_STATE_SYN_RCVD, MIB_TCP_STATE_SYN_SENT,
        MIB_TCP_STATE_TIME_WAIT, MIB_TCP6ROW_OWNER_PID, MIB_TCP6TABLE_OWNER_PID,
        MIB_TCPROW_OWNER_PID, MIB_TCPTABLE_OWNER_PID, MIB_UDP6ROW_OWNER_PID,
        MIB_UDP6TABLE_OWNER_PID, MIB_UDPROW_OWNER_PID, MIB_UDPTABLE_OWNER_PID,
        TCP_TABLE_OWNER_PID_ALL, UDP_TABLE_OWNER_PID,
    },
    Networking::WinSock::{AF_INET, AF_INET6},
};

#[derive(Clone, Copy)]
enum Protocol {
    Tcp4 = 0,
    Tcp6 = 1,
    Udp4 = 2,
    Udp6 = 3,
}

impl Protocol {
    fn name(self) -> &'static str {
        match self {
            Self::Tcp4 => "tcp4",
            Self::Tcp6 => "tcp6",
            Self::Udp4 => "udp4",
            Self::Udp6 => "udp6",
        }
    }
}

#[derive(Clone, Copy)]
struct Endpoint {
    address: IpAddr,
    scope: u32,
    port: u16,
}

impl Endpoint {
    fn ipv4(address: u32, port: u32) -> Self {
        Self {
            address: Ipv4Addr::from(address.to_ne_bytes()).into(),
            scope: 0,
            port: u16::from_be(port as u16),
        }
    }

    fn ipv6(address: [u8; 16], scope: u32, port: u32) -> Self {
        Self {
            address: Ipv6Addr::from(address).into(),
            // Windows 系统表中的接口编号与 netstat 显示的编号一致。
            scope,
            port: u16::from_be(port as u16),
        }
    }

    fn address_text(self) -> String {
        if self.scope == 0 {
            self.address.to_string()
        } else {
            format!("{}%{}", self.address, self.scope)
        }
    }

    fn address_number(self) -> u128 {
        match self.address {
            IpAddr::V4(address) => u32::from(address).into(),
            IpAddr::V6(address) => u128::from(address),
        }
    }
}

#[derive(Clone, Copy)]
struct Connection {
    protocol: Protocol,
    local: Endpoint,
    remote: Option<Endpoint>,
    state: &'static str,
    pid: u32,
}

impl Connection {
    fn tcp(protocol: Protocol, local: Endpoint, remote: Endpoint, state: u32, pid: u32) -> Self {
        let state = tcp_state(state);
        Self {
            protocol,
            local,
            remote: (state != "LISTEN").then_some(remote),
            state,
            pid,
        }
    }

    fn udp(protocol: Protocol, local: Endpoint, pid: u32) -> Self {
        Self {
            protocol,
            local,
            remote: None,
            state: "UDP",
            pid,
        }
    }

    fn key(self) -> String {
        let remote = self.remote.unwrap_or_else(|| Endpoint::ipv4(0, 0));
        // 连接状态可能在分页之间改变，不作为端点定位的一部分。
        format!(
            "{:x}{:032x}{:08x}{:04x}{:032x}{:08x}{:04x}{:08x}",
            self.protocol as u8,
            self.local.address_number(),
            self.local.scope,
            self.local.port,
            remote.address_number(),
            remote.scope,
            remote.port,
            self.pid,
        )
    }

    fn wire(self, owners: &HashMap<u32, processes::ConnectionOwner>) -> Value {
        let mut row = json!({
            "protocol": self.protocol.name(),
            "localAddress": self.local.address_text(),
            "localPort": self.local.port,
            "remoteAddress": self.remote.map(Endpoint::address_text),
            "remotePort": self.remote.map(|remote| remote.port),
            "state": self.state,
            "pid": self.pid,
            "processName": process_name(self.pid, owners),
        });
        if let Some(owner) = owners.get(&self.pid) {
            if let Some(started_at) = &owner.started_at {
                row["startedAt"] = json!(started_at);
            }
            if let Some(program_key) = &owner.program_key {
                row["programKey"] = json!(program_key);
            }
        }
        row
    }
}

fn tcp_state(state: u32) -> &'static str {
    match state as i32 {
        MIB_TCP_STATE_CLOSED => "CLOSED",
        MIB_TCP_STATE_LISTEN => "LISTEN",
        MIB_TCP_STATE_SYN_SENT => "SYN_SENT",
        MIB_TCP_STATE_SYN_RCVD => "SYN_RECEIVED",
        MIB_TCP_STATE_ESTAB => "ESTABLISHED",
        MIB_TCP_STATE_FIN_WAIT1 => "FIN_WAIT_1",
        MIB_TCP_STATE_FIN_WAIT2 => "FIN_WAIT_2",
        MIB_TCP_STATE_CLOSE_WAIT => "CLOSE_WAIT",
        MIB_TCP_STATE_CLOSING => "CLOSING",
        MIB_TCP_STATE_LAST_ACK => "LAST_ACK",
        MIB_TCP_STATE_TIME_WAIT => "TIME_WAIT",
        MIB_TCP_STATE_DELETE_TCB => "DELETE_TCB",
        _ => "UNKNOWN",
    }
}

fn process_name(pid: u32, owners: &HashMap<u32, processes::ConnectionOwner>) -> Option<&str> {
    match pid {
        // 连接表中的 PID 0 表示 Windows 未提供所属进程。
        0 => None,
        _ => owners
            .get(&pid)
            .map(|owner| owner.name.as_str())
            .filter(|name| !name.trim().is_empty())
            .or((pid == 4).then_some("System")),
    }
}

// 调用方只传由整数和整数字节数组组成的 Win32 表行，这些类型的所有位模式均有效。
unsafe fn table_rows<Row: Copy>(
    storage: &[u32],
    size: usize,
    offset: usize,
) -> Result<Vec<Row>, Failure> {
    let count = *storage.first().ok_or(Failure::WindowsUnavailable)? as usize;
    if size > std::mem::size_of_val(storage)
        || offset < size_of::<u32>()
        || size < offset
        || count > (size - offset) / size_of::<Row>()
    {
        return Err(Failure::WindowsUnavailable);
    }
    let bytes = storage.as_ptr().cast::<u8>();
    Ok((0..count)
        .map(|index| unsafe {
            bytes
                .add(offset + index * size_of::<Row>())
                .cast::<Row>()
                .read_unaligned()
        })
        .collect())
}

// Row 必须与 API 返回的表行类型相匹配，并允许任意整数位模式。
unsafe fn read_table<Row: Copy>(
    fetch: impl Fn(*mut c_void, *mut u32) -> u32,
    offset: usize,
) -> Result<Vec<Row>, Failure> {
    const MAX_TABLE_BYTES: u32 = 64 * 1024 * 1024;
    let mut bytes = 0;
    match fetch(null_mut(), &mut bytes) {
        ERROR_SUCCESS if bytes == 0 => return Ok(Vec::new()),
        ERROR_INSUFFICIENT_BUFFER => {}
        _ => return Err(Failure::WindowsUnavailable),
    }
    for _ in 0..5 {
        if !(size_of::<u32>() as u32..=MAX_TABLE_BYTES).contains(&bytes) {
            return Err(Failure::WindowsUnavailable);
        }
        let words = (bytes as usize).div_ceil(size_of::<u32>());
        let mut storage = Vec::<u32>::new();
        storage
            .try_reserve_exact(words)
            .map_err(|_| Failure::WindowsUnavailable)?;
        storage.resize(words, 0);
        match fetch(storage.as_mut_ptr().cast(), &mut bytes) {
            ERROR_SUCCESS => return unsafe { table_rows::<Row>(&storage, bytes as usize, offset) },
            // 两次 Windows 调用之间可能出现新端点，按 API 更新的字节数重试。
            ERROR_INSUFFICIENT_BUFFER => continue,
            _ => return Err(Failure::WindowsUnavailable),
        }
    }
    Err(Failure::WindowsUnavailable)
}

fn current_connections() -> Result<Vec<Connection>, Failure> {
    let tcp = |family, buffer, length| unsafe {
        GetExtendedTcpTable(
            buffer,
            length,
            0,
            u32::from(family),
            TCP_TABLE_OWNER_PID_ALL,
            0,
        )
    };
    let udp = |family, buffer, length| unsafe {
        GetExtendedUdpTable(buffer, length, 0, u32::from(family), UDP_TABLE_OWNER_PID, 0)
    };
    // 每种查询均使用对应的 SDK 表布局，偏移量包含表头后的对齐填充。
    let (tcp4, tcp6, udp4, udp6) = unsafe {
        (
            read_table::<MIB_TCPROW_OWNER_PID>(
                |buffer, length| tcp(AF_INET, buffer, length),
                offset_of!(MIB_TCPTABLE_OWNER_PID, table),
            )?,
            read_table::<MIB_TCP6ROW_OWNER_PID>(
                |buffer, length| tcp(AF_INET6, buffer, length),
                offset_of!(MIB_TCP6TABLE_OWNER_PID, table),
            )?,
            read_table::<MIB_UDPROW_OWNER_PID>(
                |buffer, length| udp(AF_INET, buffer, length),
                offset_of!(MIB_UDPTABLE_OWNER_PID, table),
            )?,
            read_table::<MIB_UDP6ROW_OWNER_PID>(
                |buffer, length| udp(AF_INET6, buffer, length),
                offset_of!(MIB_UDP6TABLE_OWNER_PID, table),
            )?,
        )
    };
    Ok(tcp4
        .into_iter()
        .map(|row| {
            Connection::tcp(
                Protocol::Tcp4,
                Endpoint::ipv4(row.dwLocalAddr, row.dwLocalPort),
                Endpoint::ipv4(row.dwRemoteAddr, row.dwRemotePort),
                row.dwState,
                row.dwOwningPid,
            )
        })
        .chain(tcp6.into_iter().map(|row| {
            Connection::tcp(
                Protocol::Tcp6,
                Endpoint::ipv6(row.ucLocalAddr, row.dwLocalScopeId, row.dwLocalPort),
                Endpoint::ipv6(row.ucRemoteAddr, row.dwRemoteScopeId, row.dwRemotePort),
                row.dwState,
                row.dwOwningPid,
            )
        }))
        .chain(udp4.into_iter().map(|row| {
            Connection::udp(
                Protocol::Udp4,
                Endpoint::ipv4(row.dwLocalAddr, row.dwLocalPort),
                row.dwOwningPid,
            )
        }))
        .chain(udp6.into_iter().map(|row| {
            Connection::udp(
                Protocol::Udp6,
                Endpoint::ipv6(row.ucLocalAddr, row.dwLocalScopeId, row.dwLocalPort),
                row.dwOwningPid,
            )
        }))
        .collect())
}

fn connection_page(
    connections: Vec<Connection>,
    owners: &HashMap<u32, processes::ConnectionOwner>,
    cursor: Option<&str>,
) -> Result<Value, Failure> {
    let mut sorted: Vec<_> = connections
        .into_iter()
        .map(|connection| (connection.key(), connection))
        .collect();
    sorted.sort_unstable_by(|(left, a), (right, b)| left.cmp(right).then(a.state.cmp(b.state)));
    let mut previous = String::new();
    let mut occurrence = 0u32;
    let mut entries = Vec::new();
    for (key, connection) in sorted {
        if key == previous {
            // UDP 等可能出现端点和 PID 全同的行，保留每一条的分页位置。
            occurrence += 1;
        } else {
            previous = key;
            occurrence = 0;
        }
        let key = format!("{previous}{occurrence:08x}");
        if cursor.is_some_and(|after| key.as_str() <= after) {
            continue;
        }
        entries.push((key, connection.wire(owners)));
        if entries.len() > PAGE_ROWS {
            break;
        }
    }
    let mut response = result();
    response["connections"] = json!({"rows": []});
    page(response, "connections", "rows", entries, None)
}

pub(super) fn read(cursor: Option<&str>) -> Result<Value, Failure> {
    let (connections, owners) = snapshot_with_owners(&mut processes::ExecutableKeys::default())?;
    connection_page(connections, &owners, cursor)
}

fn snapshot_with_owners(
    keys: &mut processes::ExecutableKeys,
) -> Result<(Vec<Connection>, HashMap<u32, processes::ConnectionOwner>), Failure> {
    let connections = current_connections()?;
    let pids: HashSet<_> = connections
        .iter()
        .map(|row| row.pid)
        .filter(|pid| *pid != 0)
        .collect();
    let owners = processes::connection_owners(&pids, keys);
    Ok((connections, owners))
}

pub(super) fn snapshot(keys: &mut processes::ExecutableKeys) -> Result<Vec<Value>, Failure> {
    let (connections, owners) = snapshot_with_owners(keys)?;
    Ok(connections
        .into_iter()
        .map(|row| row.wire(&owners))
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        commands::{self, Request},
        protocol,
    };
    use std::cell::Cell;

    fn owner(name: impl Into<String>) -> processes::ConnectionOwner {
        processes::ConnectionOwner {
            name: name.into(),
            started_at: None,
            program_key: None,
        }
    }

    #[test]
    fn socket_rows_convert_network_byte_order_and_omit_unused_remote_endpoints() {
        let loopback = u32::from_ne_bytes([127, 0, 0, 1]);
        let port = 0xaabb_0000 | u32::from(43210u16.to_be());
        let ipv4 = Endpoint::ipv4(loopback, port);
        assert_eq!(ipv4.address_text(), "127.0.0.1");
        assert_eq!(ipv4.port, 43210);

        let octets = "fe80::42".parse::<Ipv6Addr>().unwrap().octets();
        let ipv6 = Endpoint::ipv6(octets, 21, port);
        assert_eq!(ipv6.address_text(), "fe80::42%21");
        assert_eq!(ipv6.port, 43210);
        let unspecified = Endpoint::ipv6([0; 16], 0, 0);
        assert_eq!(unspecified.address_text(), "::");

        let names = HashMap::new();
        let listening = Connection::tcp(Protocol::Tcp4, ipv4, ipv4, MIB_TCP_STATE_LISTEN as u32, 0);
        let udp = Connection::udp(Protocol::Udp6, ipv6, 4);
        assert_eq!(listening.wire(&names)["state"], "LISTEN");
        assert_eq!(udp.wire(&names)["state"], "UDP");
        for connection in [listening, udp] {
            assert!(connection.wire(&names)["remoteAddress"].is_null());
            assert!(connection.wire(&names)["remotePort"].is_null());
        }
        let established =
            Connection::tcp(Protocol::Tcp6, ipv6, ipv6, MIB_TCP_STATE_ESTAB as u32, 8).wire(&names);
        assert_eq!(established["remoteAddress"], "fe80::42%21");
        assert_eq!(established["remotePort"], 43210);
    }

    #[test]
    fn maps_tcp_states_and_gracefully_falls_back_on_missing_process_names() {
        let state_names = [
            "CLOSED",
            "LISTEN",
            "SYN_SENT",
            "SYN_RECEIVED",
            "ESTABLISHED",
            "FIN_WAIT_1",
            "FIN_WAIT_2",
            "CLOSE_WAIT",
            "CLOSING",
            "LAST_ACK",
            "TIME_WAIT",
            "DELETE_TCB",
        ];
        for (number, expected) in (1..).zip(state_names) {
            assert_eq!(tcp_state(number), expected);
        }
        assert_eq!(tcp_state(u32::MAX), "UNKNOWN");
        let names = HashMap::from([
            (0, owner("空闲进程")),
            (10, owner("合成应用.exe")),
            (11, owner(" ")),
        ]);
        assert_eq!(process_name(0, &names), None);
        assert_eq!(process_name(4, &names), Some("System"));
        assert_eq!(process_name(10, &names), Some("合成应用.exe"));
        assert_eq!(process_name(11, &names), None);
        assert_eq!(process_name(99, &names), None);
    }

    #[test]
    fn table_read_checks_bounds_and_retries_when_windows_grows_the_buffer() {
        let calls = Cell::new(0);
        let rows = unsafe {
            read_table::<u32>(
                |buffer, bytes| {
                    let call = calls.get();
                    calls.set(call + 1);
                    match call {
                        0 => {
                            assert!(buffer.is_null());
                            *bytes = 8;
                            ERROR_INSUFFICIENT_BUFFER
                        }
                        1 => {
                            assert_eq!(*bytes, 8);
                            *bytes = 12;
                            ERROR_INSUFFICIENT_BUFFER
                        }
                        _ => {
                            assert_eq!(*bytes, 12);
                            let values = [2u32, 7, 15];
                            std::ptr::copy_nonoverlapping(
                                values.as_ptr(),
                                buffer.cast(),
                                values.len(),
                            );
                            ERROR_SUCCESS
                        }
                    }
                },
                4,
            )
        }
        .unwrap();
        assert_eq!(rows, [7, 15]);
        assert_eq!(calls.get(), 3);
        for (buffer, bytes, offset) in [(&[5, 7][..], 8, 4), (&[1, 7][..], 16, 4), (&[0][..], 3, 4)]
        {
            assert_eq!(
                unsafe { table_rows::<u32>(buffer, bytes, offset) },
                Err(Failure::WindowsUnavailable)
            );
        }
    }

    #[test]
    fn connection_pages_preserve_duplicates_and_respect_the_line_budget() {
        let addresses =
            |port: u16| Endpoint::ipv4(u32::from_ne_bytes([192, 0, 2, 1]), u32::from(port.to_be()));
        let shared = Connection::udp(Protocol::Udp4, addresses(2999), 1024);
        let connections = (3000..3450)
            .rev()
            .map(|port| Connection::udp(Protocol::Udp4, addresses(port), 1024))
            .chain(std::iter::repeat_n(shared, 400))
            .collect::<Vec<_>>();
        let names = HashMap::from([(1024, owner("\"合成应用\"".repeat(64)))]);
        let mut cursor = None;
        let mut ports = Vec::new();
        loop {
            let response = connection_page(connections.clone(), &names, cursor.as_deref()).unwrap();
            let rows = response["connections"]["rows"].as_array().unwrap();
            assert!(!rows.is_empty() && rows.len() < PAGE_ROWS);
            assert!(protocol::fits(&response));
            ports.extend(rows.iter().map(|row| row["localPort"].as_u64().unwrap()));
            let Some(next) = response["nextCursor"].as_str() else {
                break;
            };
            assert!(cursor.as_deref().is_none_or(|before| before < next));
            let request =
                serde_json::to_vec(&json!({"input":{"command":"connections","cursor":next}}))
                    .unwrap();
            assert!(matches!(
                commands::parse(&request),
                Ok(Request::Connections { .. })
            ));
            cursor = Some(next.to_owned());
        }
        assert_eq!(
            ports,
            std::iter::repeat_n(2999, 400)
                .chain(3000..3450)
                .collect::<Vec<_>>()
        );
    }
}
