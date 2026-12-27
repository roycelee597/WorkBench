mod aggregation;

use crate::{
    commands::{HistoryRange, HistorySort},
    protocol::Failure,
};
use chrono::{DateTime, SecondsFormat, Utc};
use serde_json::Value;
use sqlx::{
    Connection, Row, SqliteConnection,
    sqlite::{SqliteAutoVacuum, SqliteConnectOptions, SqliteJournalMode, SqliteSynchronous},
};
use std::{
    future::Future,
    path::{Path, PathBuf},
    time::{Duration, SystemTime},
};

pub const LATEST_TIMESTAMP: i64 = 253_402_300_799_999;
const SAMPLE_INTERVAL: i64 = 10_000;
const CONTIGUOUS_LIMIT: i64 = 15_000;
const RETENTION: i64 = 30 * 24 * 60 * 60 * 1_000;
const CLEANUP_INTERVAL: i64 = 60 * 60 * 1_000;
pub const TOP_PROCESSES: usize = 10;
const SCHEMA_VERSION: i64 = 1;

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS samples (
    at INTEGER PRIMARY KEY, cpu REAL, memory REAL, mem_used INTEGER,
    disk_read INTEGER, disk_write INTEGER, net_receive INTEGER, net_send INTEGER, gpu REAL
);
CREATE TABLE IF NOT EXISTS processes (
    id INTEGER PRIMARY KEY, pid INTEGER NOT NULL, name TEXT NOT NULL, started_at TEXT NOT NULL,
    UNIQUE (pid, name, started_at)
);
CREATE TABLE IF NOT EXISTS sample_processes (
    sampled_at INTEGER NOT NULL REFERENCES samples(at) ON DELETE CASCADE,
    rank INTEGER NOT NULL CHECK(rank BETWEEN 0 AND 9),
    process_id INTEGER NOT NULL REFERENCES processes(id),
    cpu_hundredths INTEGER, memory_hundredths INTEGER, gpu_hundredths INTEGER,
    gpu_memory_hundredths INTEGER,
    PRIMARY KEY (sampled_at, rank)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS sample_processes_by_process ON sample_processes(process_id);
CREATE TABLE IF NOT EXISTS maintenance (key TEXT PRIMARY KEY, value INTEGER NOT NULL) WITHOUT ROWID;
PRAGMA user_version = 1;
";

const SYSTEM_COLUMNS: &str =
    "at, cpu, memory, mem_used, disk_read, disk_write, net_receive, net_send, gpu";

#[derive(Clone, Debug, Default, PartialEq)]
pub struct SystemReadings {
    pub cpu: Option<f64>,
    pub memory: Option<f64>,
    pub mem_used: Option<i64>,
    pub disk_read: Option<i64>,
    pub disk_write: Option<i64>,
    pub net_receive: Option<i64>,
    pub net_send: Option<i64>,
    pub gpu: Option<f64>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct SampleProcess {
    pub pid: u32,
    pub name: String,
    pub started_at: Option<String>,
    pub cpu_percent: Option<f64>,
    pub memory_mib: Option<f64>,
    pub gpu_percent: Option<f64>,
    pub gpu_memory_mib: Option<f64>,
}

pub fn now_millis() -> Result<i64, Failure> {
    let elapsed = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map_err(|_| Failure::WindowsUnavailable)?;
    i64::try_from(elapsed.as_millis())
        .ok()
        .filter(|&at| at <= LATEST_TIMESTAMP)
        .ok_or(Failure::WindowsUnavailable)
}

pub fn iso_time(at: i64) -> String {
    DateTime::<Utc>::from_timestamp_millis(at)
        .unwrap_or(DateTime::UNIX_EPOCH)
        .to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn db_path() -> Result<PathBuf, Failure> {
    let path = std::env::var_os("WORKBENCH_MONITOR_HISTORY_PATH")
        .map(PathBuf::from)
        .ok_or(Failure::HistoryUnavailable)?;
    if path.is_absolute()
        && path
            .file_name()
            .is_some_and(|name| name == "history.sqlite")
    {
        Ok(path)
    } else {
        Err(Failure::HistoryUnavailable)
    }
}

fn run_db<T>(operation: impl Future<Output = Result<T, sqlx::Error>>) -> Result<T, Failure> {
    // 工作者仅服务一次请求。驱动原始错误可能包含路径，禁止写入 stdout 日志。
    tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .map_err(|_| Failure::HistoryUnavailable)?
        .block_on(operation)
        .map_err(|_| Failure::HistoryUnavailable)
}

fn connection_options(path: &Path) -> SqliteConnectOptions {
    SqliteConnectOptions::new()
        .filename(path)
        .foreign_keys(true)
        .busy_timeout(Duration::from_millis(1_500))
        .pragma("trusted_schema", "OFF")
}

async fn open_writer(path: &Path) -> Result<SqliteConnection, sqlx::Error> {
    let options = connection_options(path)
        .create_if_missing(true)
        .journal_mode(SqliteJournalMode::Wal)
        .synchronous(SqliteSynchronous::Normal)
        .auto_vacuum(SqliteAutoVacuum::Incremental)
        .pragma("wal_autocheckpoint", "256")
        .pragma("journal_size_limit", "2097152");
    let mut connection = SqliteConnection::connect_with(&options).await?;
    let version = schema_version(&mut connection).await?;
    if version == 0 {
        let mut transaction = connection.begin().await?;
        sqlx::raw_sql(SCHEMA).execute(&mut *transaction).await?;
        transaction.commit().await?;
    } else if version != SCHEMA_VERSION {
        return Err(sqlx::Error::Protocol("不支持的历史库版本".into()));
    }
    Ok(connection)
}

async fn open_reader(path: &Path) -> Result<Option<SqliteConnection>, sqlx::Error> {
    if !path.try_exists()? {
        return Ok(None);
    }
    let options = connection_options(path)
        .read_only(true)
        .pragma("temp_store", "MEMORY");
    let mut connection = SqliteConnection::connect_with(&options).await?;
    match schema_version(&mut connection).await? {
        SCHEMA_VERSION => Ok(Some(connection)),
        // 第一个采样还未提交时，读者看到的是尚未建立表的空库。
        0 => {
            connection.close().await?;
            Ok(None)
        }
        _ => Err(sqlx::Error::Protocol("不支持的历史库版本".into())),
    }
}

async fn schema_version(connection: &mut SqliteConnection) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar("PRAGMA user_version")
        .fetch_one(connection)
        .await
}

fn hundredths(value: Option<f64>) -> Option<i64> {
    value
        .filter(|value| value.is_finite() && *value >= 0.0)
        .map(|value| (value * 100.0).round() as i64)
}

async fn store_sample(
    connection: &mut SqliteConnection,
    at: i64,
    system: &SystemReadings,
    processes: &[SampleProcess],
) -> Result<(), sqlx::Error> {
    let mut transaction = connection.begin().await?;
    let inserted = sqlx::query(
        "INSERT INTO samples (at, cpu, memory, mem_used, disk_read, disk_write, net_receive, net_send, gpu)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (at) DO NOTHING",
    ).bind(at).bind(system.cpu).bind(system.memory).bind(system.mem_used)
        .bind(system.disk_read).bind(system.disk_write).bind(system.net_receive).bind(system.net_send)
        .bind(system.gpu).execute(&mut *transaction).await?.rows_affected();
    if inserted != 0 {
        for (rank, process) in processes.iter().take(TOP_PROCESSES).enumerate() {
            let name: String = process
                .name
                .chars()
                .filter(|character| !character.is_control())
                .take(256)
                .collect();
            let started_at = process.started_at.as_deref().unwrap_or("");
            sqlx::query("INSERT INTO processes (pid, name, started_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING")
                .bind(i64::from(process.pid)).bind(&name).bind(started_at)
                .execute(&mut *transaction).await?;
            let process_id: i64 = sqlx::query_scalar(
                "SELECT id FROM processes WHERE pid = ? AND name = ? AND started_at = ?",
            )
            .bind(i64::from(process.pid))
            .bind(&name)
            .bind(started_at)
            .fetch_one(&mut *transaction)
            .await?;
            sqlx::query("INSERT INTO sample_processes VALUES (?, ?, ?, ?, ?, ?, ?)")
                .bind(at)
                .bind(rank as i64)
                .bind(process_id)
                .bind(hundredths(process.cpu_percent))
                .bind(hundredths(process.memory_mib))
                .bind(hundredths(process.gpu_percent))
                .bind(hundredths(process.gpu_memory_mib))
                .execute(&mut *transaction)
                .await?;
        }
    }

    let previous: Option<i64> =
        sqlx::query_scalar("SELECT value FROM maintenance WHERE key = 'pruned_at'")
            .fetch_optional(&mut *transaction)
            .await?;
    let prune =
        previous.is_none_or(|time| at.saturating_sub(time) >= CLEANUP_INTERVAL || at < time);
    if prune {
        sqlx::query("DELETE FROM samples WHERE at < ?")
            .bind(at.saturating_sub(RETENTION))
            .execute(&mut *transaction)
            .await?;
        sqlx::query("DELETE FROM processes WHERE NOT EXISTS (SELECT 1 FROM sample_processes WHERE process_id = processes.id)")
            .execute(&mut *transaction).await?;
        sqlx::query("INSERT INTO maintenance VALUES ('pruned_at', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
            .bind(at).execute(&mut *transaction).await?;
    }
    transaction.commit().await?;
    if prune {
        // 最多回收约 8 MiB 空闲页，避免大批清理时强制重写整库。
        sqlx::query("PRAGMA incremental_vacuum(2048)")
            .execute(connection)
            .await?;
    }
    Ok(())
}

#[cfg(windows)]
pub fn record(
    at: i64,
    system: &SystemReadings,
    processes: &[SampleProcess],
) -> Result<(), Failure> {
    let path = db_path()?;
    run_db(async {
        let mut connection = open_writer(&path).await?;
        let stored = store_sample(&mut connection, at, system, processes).await;
        stored.and(connection.close().await)
    })
}

struct Sample {
    at: i64,
    system: SystemReadings,
}

fn decode_sample(row: sqlx::sqlite::SqliteRow) -> Result<Sample, sqlx::Error> {
    Ok(Sample {
        at: row.try_get(0)?,
        system: SystemReadings {
            cpu: row.try_get(1)?,
            memory: row.try_get(2)?,
            mem_used: row.try_get(3)?,
            disk_read: row.try_get(4)?,
            disk_write: row.try_get(5)?,
            net_receive: row.try_get(6)?,
            net_send: row.try_get(7)?,
            gpu: row.try_get(8)?,
        },
    })
}

pub fn query(
    range: HistoryRange,
    metric: Option<String>,
    sort: HistorySort,
) -> Result<Value, Failure> {
    let end = now_millis()?;
    let begin = end.saturating_sub(range.milliseconds());
    let path = db_path()?;
    run_db(async {
        let Some(mut reader) = open_reader(&path).await? else {
            return Ok(aggregation::history_value(
                &[],
                begin,
                end,
                metric.as_deref(),
                Vec::new(),
            ));
        };
        // 两个查询用相同读事务视图，避免与后台 WAL 写入交错时统计不一致。
        let mut transaction = reader.begin().await?;
        let samples = sqlx::query(&format!(
            "SELECT {SYSTEM_COLUMNS} FROM samples WHERE at BETWEEN ? AND ? ORDER BY at"
        ))
        .bind(begin)
        .bind(end)
        .try_map(decode_sample)
        .fetch_all(&mut *transaction)
        .await?;
        let processes = read_processes(&mut transaction, begin, end, sort).await?;
        transaction.commit().await?;
        reader.close().await?;
        Ok(aggregation::history_value(
            &samples,
            begin,
            end,
            metric.as_deref(),
            processes,
        ))
    })
}

async fn read_processes(
    connection: &mut SqliteConnection,
    begin: i64,
    end: i64,
    sort: HistorySort,
) -> Result<Vec<Value>, sqlx::Error> {
    let order = match sort {
        HistorySort::Cpu | HistorySort::Disk | HistorySort::Network => "average_cpu",
        HistorySort::CpuPeak => "peak_cpu",
        HistorySort::Memory => "peak_memory",
        HistorySort::Gpu => "average_gpu",
    };
    // 先用数值 ID 聚合并取得前 60 个，再读取名称。采集未提供进程级磁盘、网络时不填假数据。
    let statement = format!(
        "WITH leaders AS (
            SELECT process_id, AVG(cpu_hundredths) AS average_cpu, MAX(cpu_hundredths) AS peak_cpu,
                MAX(memory_hundredths) AS peak_memory, AVG(gpu_hundredths) AS average_gpu
            FROM sample_processes WHERE sampled_at BETWEEN ? AND ?
            GROUP BY process_id ORDER BY {order} DESC, process_id LIMIT 60
        ) SELECT p.name, p.pid, NULLIF(p.started_at, '') AS started_at,
            l.average_cpu / 100.0, l.peak_cpu / 100.0, l.peak_memory / 100.0, l.average_gpu / 100.0
        FROM leaders l JOIN processes p ON p.id = l.process_id
        ORDER BY l.{order} DESC, l.process_id"
    );
    sqlx::query(&statement).bind(begin).bind(end).try_map(|row: sqlx::sqlite::SqliteRow| {
        use serde_json::json;
        Ok(json!({
            "name": row.try_get::<String,_>(0)?, "pid": row.try_get::<i64,_>(1)?,
            "startedAt": row.try_get::<Option<String>,_>(2)?, "cpuAveragePercent": row.try_get::<Option<f64>,_>(3)?,
            "cpuPeakPercent": row.try_get::<Option<f64>,_>(4)?, "memoryPeakMiB": row.try_get::<Option<f64>,_>(5)?,
            "gpuAveragePercent": row.try_get::<Option<f64>,_>(6)?,
        }))
    }).fetch_all(connection).await
}

pub fn moment(timestamp: i64) -> Result<Value, Failure> {
    let now = now_millis()?;
    let path = db_path()?;
    run_db(async {
        let value = if let Some(mut reader) = open_reader(&path).await? {
            let mut transaction = reader.begin().await?;
            let value = read_moment(&mut transaction, timestamp, now).await?;
            transaction.commit().await?;
            reader.close().await?;
            value
        } else {
            None
        };
        Ok(serde_json::json!({"type":"result","status":"ready","source":"windows","moment":value}))
    })
}

async fn read_moment(
    connection: &mut SqliteConnection,
    timestamp: i64,
    now: i64,
) -> Result<Option<Value>, sqlx::Error> {
    let cutoff = now.saturating_sub(RETENTION);
    let radius = CONTIGUOUS_LIMIT / 2;
    if timestamp < cutoff || timestamp > now {
        return Ok(None);
    }
    let sample = sqlx::query(&format!(
        "SELECT {SYSTEM_COLUMNS} FROM samples WHERE at BETWEEN ? AND ? ORDER BY abs(at - ?), at LIMIT 1"
    )).bind((timestamp - radius).max(cutoff)).bind((timestamp + radius).min(now)).bind(timestamp)
        .try_map(decode_sample).fetch_optional(&mut *connection).await?;
    let Some(sample) = sample else {
        return Ok(None);
    };
    let processes = sqlx::query(
        "SELECT p.name, p.pid, sp.cpu_hundredths / 100.0, sp.memory_hundredths / 100.0,
                sp.gpu_hundredths / 100.0, sp.gpu_memory_hundredths / 100.0
         FROM sample_processes sp JOIN processes p ON p.id = sp.process_id WHERE sp.sampled_at = ? ORDER BY sp.rank"
    ).bind(sample.at).try_map(|row: sqlx::sqlite::SqliteRow| {
        use serde_json::json;
        Ok(json!({
            "name": row.try_get::<String,_>(0)?, "pid": row.try_get::<i64,_>(1)?,
            "cpuPercent": row.try_get::<Option<f64>,_>(2)?, "memoryMiB": row.try_get::<Option<f64>,_>(3)?,
            "gpuPercent": row.try_get::<Option<f64>,_>(4)?, "gpuMemoryMiB": row.try_get::<Option<f64>,_>(5)?,
        }))
    }).fetch_all(connection).await?;
    Ok(Some(
        serde_json::json!({"at":iso_time(sample.at),"system":aggregation::system_values(&sample.system),"processes":processes}),
    ))
}

impl HistoryRange {
    fn milliseconds(self) -> i64 {
        let hours = match self {
            Self::Hour => 1,
            Self::SixHours => 6,
            Self::Day => 24,
            Self::Week => 24 * 7,
            Self::Month => 24 * 30,
        };
        hours * 60 * 60 * 1_000
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const NOW: i64 = 2_000_000_000_000;

    fn system(cpu: f64) -> SystemReadings {
        SystemReadings {
            cpu: Some(cpu),
            net_receive: Some(2500),
            ..SystemReadings::default()
        }
    }

    fn process(pid: u32, cpu: f64) -> SampleProcess {
        SampleProcess {
            pid,
            name: format!("synthetic-{pid}.exe"),
            started_at: Some(iso_time(NOW - RETENTION - 60_000)),
            cpu_percent: Some(cpu),
            memory_mib: Some(21.125),
            gpu_percent: None,
            gpu_memory_mib: None,
        }
    }

    #[test]
    fn creates_wal_schema_with_an_independent_read_snapshot_and_limits_top_processes() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("history.sqlite");
        run_db(async {
            assert!(open_reader(&path).await?.is_none());
            assert!(!path.exists());
            let mut writer = open_writer(&path).await?;
            let mode: String = sqlx::query_scalar("PRAGMA journal_mode")
                .fetch_one(&mut writer)
                .await?;
            let auto_vacuum: i64 = sqlx::query_scalar("PRAGMA auto_vacuum")
                .fetch_one(&mut writer)
                .await?;
            assert_eq!(mode, "wal");
            assert_eq!(auto_vacuum, 2);

            let top: Vec<_> = (1..=15)
                .map(|pid| process(pid, f64::from(16 - pid)))
                .collect();
            let first = NOW - SAMPLE_INTERVAL;
            store_sample(&mut writer, first, &system(31.5), &top).await?;
            let mut reader = open_reader(&path).await?.unwrap();
            let mut snapshot = reader.begin().await?;
            let first_moment = read_moment(&mut snapshot, first, NOW).await?.unwrap();
            assert_eq!(first_moment["at"], iso_time(first));
            assert_eq!(first_moment["system"]["memory"], Value::Null);
            assert_eq!(first_moment["system"]["netReceive"], json!(2500.0));
            assert_eq!(
                first_moment["processes"].as_array().unwrap().len(),
                TOP_PROCESSES
            );
            assert_eq!(first_moment["processes"][0]["pid"], 1);
            assert_eq!(first_moment["processes"][0]["memoryMiB"], 21.13);
            assert!(first_moment["processes"][0]["gpuPercent"].is_null());

            store_sample(&mut writer, NOW, &system(45.5), &[process(1, 9.0)]).await?;
            assert!(read_moment(&mut snapshot, NOW, NOW).await?.is_none());
            snapshot.commit().await?;
            let second_moment = read_moment(&mut reader, NOW, NOW).await?.unwrap();
            assert_eq!(second_moment["system"]["cpu"], 45.5);
            assert_eq!(second_moment["processes"][0]["cpuPercent"], 9.0);
            let leaders = read_processes(&mut reader, first, NOW, HistorySort::CpuPeak).await?;
            assert_eq!(leaders.len(), TOP_PROCESSES);
            assert_eq!(leaders[0]["pid"], 1);
            assert_eq!(leaders[0]["cpuAveragePercent"], 12.0);
            assert_eq!(leaders[0]["cpuPeakPercent"], 15.0);
            writer.close().await?;
            reader.close().await?;
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn hourly_retention_prunes_old_samples_and_orphan_processes_but_keeps_the_cutoff() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("history.sqlite");
        run_db(async {
            let mut writer = open_writer(&path).await?;
            let cutoff = NOW - RETENTION;
            store_sample(&mut writer, cutoff - 1, &system(25.0), &[process(210, 5.0)]).await?;
            store_sample(&mut writer, cutoff, &system(30.0), &[process(211, 10.0)]).await?;
            let early_watermark: i64 =
                sqlx::query_scalar("SELECT value FROM maintenance WHERE key = 'pruned_at'")
                    .fetch_one(&mut writer)
                    .await?;
            assert_eq!(early_watermark, cutoff - 1);
            store_sample(&mut writer, NOW, &system(40.0), &[process(211, 20.0)]).await?;
            let timestamps: Vec<i64> = sqlx::query_scalar("SELECT at FROM samples ORDER BY at")
                .fetch_all(&mut writer)
                .await?;
            assert_eq!(timestamps, [cutoff, NOW]);
            let identities: Vec<i64> = sqlx::query_scalar("SELECT pid FROM processes")
                .fetch_all(&mut writer)
                .await?;
            assert_eq!(identities, [211]);
            let ranks: i64 = sqlx::query_scalar("SELECT count(*) FROM sample_processes")
                .fetch_one(&mut writer)
                .await?;
            assert_eq!(ranks, 2);
            writer.close().await?;
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn moment_selects_a_nearby_sample_but_never_the_middle_of_a_gap_or_an_expired_sample() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("history.sqlite");
        run_db(async {
            let mut writer = open_writer(&path).await?;
            let first = NOW - 60_000;
            store_sample(&mut writer, first, &system(25.0), &[process(202, 5.0)]).await?;
            store_sample(&mut writer, NOW, &system(40.0), &[process(211, 20.0)]).await?;
            let mut reader = open_reader(&path).await?.unwrap();
            let nearby = read_moment(&mut reader, first + 5_000, NOW).await?.unwrap();
            assert_eq!(nearby["at"], iso_time(first));
            assert_eq!(nearby["processes"][0]["pid"], 202);
            assert!(
                read_moment(&mut reader, first + 30_000, NOW)
                    .await?
                    .is_none()
            );
            assert!(
                read_moment(&mut reader, NOW - RETENTION - 1, NOW)
                    .await?
                    .is_none()
            );
            assert!(read_moment(&mut reader, NOW + 1, NOW).await?.is_none());
            writer.close().await?;
            reader.close().await?;
            Ok(())
        })
        .unwrap();
    }
}
