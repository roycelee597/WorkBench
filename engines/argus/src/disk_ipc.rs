//! 增强磁盘读取固定协议。管道只接收版本化的快照请求并返回纯数值数据。

pub mod identity;

pub use identity::{
    INSTALL_FOLDER, INSTALL_MARKER, SERVICE_BINARY, service_name, valid_instance, valid_owner_sid,
    valid_sha256,
};
#[cfg(windows)]
pub use identity::{current_owner_sid, installed_directory, read_install_marker};

pub const MAX_ROWS: usize = 4_096;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Counter {
    pub pid: u32,
    pub creation: u64,
    pub read: u64,
    pub written: u64,
}

#[derive(Debug, Eq, PartialEq)]
pub struct Snapshot {
    pub epoch: u64,
    pub sampled_ms: u64,
    pub rows: Vec<Counter>,
}

#[cfg(any(windows, test))]
mod wire {
    use super::{Counter, MAX_ROWS, Snapshot};
    use std::{collections::HashSet, io};

    pub const REQUEST: &[u8; 8] = b"WBDK\x01\x01\x00\x00";
    const UNAVAILABLE: u8 = 0x80;
    const SNAPSHOT: u8 = 0x81;
    pub const HEADER_SIZE: usize = 24;
    pub const ROW_SIZE: usize = 28;

    pub fn invalid() -> io::Error {
        io::Error::new(io::ErrorKind::InvalidData, "增强磁盘协议数据无效")
    }

    pub fn request(bytes: &[u8]) -> io::Result<()> {
        if bytes == REQUEST {
            Ok(())
        } else {
            Err(invalid())
        }
    }

    fn valid_counter(row: &Counter) -> bool {
        row.pid != 0 && row.creation != 0
    }

    pub fn response(snapshot: Option<Snapshot>) -> Vec<u8> {
        let snapshot = snapshot.filter(|snapshot| {
            snapshot.rows.len() <= MAX_ROWS
                && snapshot.epoch != 0
                && snapshot.rows.iter().all(valid_counter)
        });
        let count = snapshot.as_ref().map_or(0, |snapshot| snapshot.rows.len());
        let mut bytes = Vec::with_capacity(HEADER_SIZE + count * ROW_SIZE);
        bytes.extend_from_slice(&REQUEST[..5]);
        bytes.push(if snapshot.is_some() {
            SNAPSHOT
        } else {
            UNAVAILABLE
        });
        bytes.extend_from_slice(&(count as u16).to_le_bytes());
        if let Some(snapshot) = snapshot {
            bytes.extend_from_slice(&snapshot.epoch.to_le_bytes());
            bytes.extend_from_slice(&snapshot.sampled_ms.to_le_bytes());
            for row in snapshot.rows {
                bytes.extend_from_slice(&row.pid.to_le_bytes());
                bytes.extend_from_slice(&row.creation.to_le_bytes());
                bytes.extend_from_slice(&row.read.to_le_bytes());
                bytes.extend_from_slice(&row.written.to_le_bytes());
            }
        } else {
            bytes.extend_from_slice(&[0; 16]);
        }
        bytes
    }

    pub struct Header {
        epoch: u64,
        sampled_ms: u64,
        count: usize,
    }

    fn u64_at(bytes: &[u8], offset: usize) -> u64 {
        u64::from_le_bytes(bytes[offset..offset + 8].try_into().unwrap())
    }

    pub fn parse_header(bytes: &[u8; HEADER_SIZE]) -> io::Result<Option<Header>> {
        if bytes[..5] != REQUEST[..5] {
            return Err(invalid());
        }
        let count = usize::from(u16::from_le_bytes([bytes[6], bytes[7]]));
        let epoch = u64_at(bytes, 8);
        let sampled_ms = u64_at(bytes, 16);
        match bytes[5] {
            SNAPSHOT if epoch != 0 && count <= MAX_ROWS => Ok(Some(Header {
                epoch,
                sampled_ms,
                count,
            })),
            UNAVAILABLE if count == 0 && epoch == 0 && sampled_ms == 0 => Ok(None),
            _ => Err(invalid()),
        }
    }

    impl Header {
        pub fn payload_size(&self) -> usize {
            self.count * ROW_SIZE
        }

        pub fn parse_payload(self, bytes: &[u8]) -> io::Result<Snapshot> {
            if bytes.len() != self.payload_size() {
                return Err(invalid());
            }
            let mut rows = Vec::with_capacity(self.count);
            let mut pids = HashSet::with_capacity(self.count);
            for bytes in bytes.chunks_exact(ROW_SIZE) {
                let row = Counter {
                    pid: u32::from_le_bytes(bytes[..4].try_into().unwrap()),
                    creation: u64_at(bytes, 4),
                    read: u64_at(bytes, 12),
                    written: u64_at(bytes, 20),
                };
                if !valid_counter(&row) || !pids.insert(row.pid) {
                    return Err(invalid());
                }
                rows.push(row);
            }
            Ok(Snapshot {
                epoch: self.epoch,
                sampled_ms: self.sampled_ms,
                rows,
            })
        }
    }
}

#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub use self::windows::{Client, serve};

#[cfg(test)]
mod tests {
    use super::{wire::*, *};

    #[test]
    fn request_is_exact_width_version_and_opcode() {
        assert!(request(REQUEST).is_ok());
        let mut changed = *REQUEST;
        for position in 0..changed.len() {
            changed[position] ^= 1;
            assert!(request(&changed).is_err());
            changed[position] ^= 1;
        }
        assert!(request(&REQUEST[..7]).is_err());
        assert!(request(&REQUEST.repeat(2)).is_err());
        assert!(request(&vec![0; 65_536]).is_err());
    }

    #[test]
    fn numeric_snapshot_round_trips_and_fails_closed_on_malformed_replies() {
        let snapshot = Snapshot {
            epoch: 3,
            sampled_ms: 500,
            rows: vec![Counter {
                pid: 162,
                creation: 500_000,
                read: u64::MAX,
                written: 400,
            }],
        };
        let bytes = response(Some(Snapshot {
            rows: snapshot.rows.clone(),
            ..snapshot
        }));
        let header = (&bytes[..HEADER_SIZE]).try_into().unwrap();
        let data = &bytes[HEADER_SIZE..];
        assert_eq!(
            parse_header(header)
                .unwrap()
                .unwrap()
                .parse_payload(data)
                .unwrap(),
            snapshot
        );
        assert!(
            parse_header(header)
                .unwrap()
                .unwrap()
                .parse_payload(&data[..5])
                .is_err()
        );
        let mut corrupt = *header;
        corrupt[6..8].copy_from_slice(&((MAX_ROWS + 1) as u16).to_le_bytes());
        assert!(parse_header(&corrupt).is_err());
        assert!(
            parse_header(response(None).as_slice().try_into().unwrap())
                .unwrap()
                .is_none()
        );

        let duplicated = response(Some(Snapshot {
            epoch: 3,
            sampled_ms: 500,
            rows: snapshot.rows.repeat(2),
        }));
        let header = duplicated[..HEADER_SIZE].try_into().unwrap();
        assert!(
            parse_header(header)
                .unwrap()
                .unwrap()
                .parse_payload(&duplicated[HEADER_SIZE..])
                .is_err()
        );
    }

    #[test]
    fn service_and_pipe_identity_accepts_only_recognized_instances_and_user_sids() {
        assert_eq!(
            service_name("com.royce.workbench").unwrap(),
            "WorkBenchDisk.com.royce.workbench"
        );
        assert!(valid_instance("com.royce.workbench.cs2-check-disk07"));
        assert!(!valid_instance("com.royce.workbench.cs2-check-../"));
        assert!(!valid_instance("com.royce.workbench.cs2-check-a"));
        assert!(!valid_instance("com.royce.workbench.cs2-check-UPPER"));
        assert!(valid_owner_sid("S-1-5-21-1000-1001-1002-1003"));
        assert!(valid_owner_sid("S-1-12-1-1000-1001-1002-1003"));
        assert!(!valid_owner_sid("S-1-1-0"));
        assert!(!valid_owner_sid("S-1-5-21-1-2-03-4"));
        assert!(!valid_owner_sid("S-1-5-21-1-2-3-4)(A;;GA;;;WD)"));
    }
}
