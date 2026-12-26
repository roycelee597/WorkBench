use super::*;
use std::{path::PathBuf, process::Command, time::Instant};
use tempfile::TempDir;

fn fixture() -> (TempDir, PathBuf) {
    let directory = tempfile::tempdir().unwrap();
    let executable = directory
        .path()
        .join(format!("argus{}", std::env::consts::EXE_SUFFIX));
    let source = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/argus.rs");
    let status = Command::new(std::env::var_os("RUSTC").unwrap_or_else(|| "rustc".into()))
        .arg(source)
        .arg("--edition=2024")
        .arg("-o")
        .arg(&executable)
        .status()
        .expect("需要 Rust 编译器来创建本次测试的合成程序");
    assert!(status.success());
    (directory, executable)
}

fn invoke(executable: &std::path::Path, input: Value) -> Value {
    let mut mcp = Mcp::launch(executable, REQUEST_TIMEOUT).unwrap();
    let line = serde_json::to_vec(&json!({"input":input,"paths":[],"execPaths":[]})).unwrap();
    let command = commands::parse(&line).unwrap();
    serde_json::from_slice(&output::encode(commands::execute_history(
        &mut mcp, command,
    )))
    .unwrap()
}

#[test]
fn fake_argus_status_still_probes_history_connection() {
    let (directory, executable) = fixture();
    let data = invoke(&executable, json!({"command":"status"}));
    assert_eq!(data, json!({"type":"result","status":"ready"}));
    assert!(directory.path().join("stdin-closed").is_file());
}

#[test]
fn fake_argus_batches_history_and_supports_moment_reads() {
    let (_directory, executable) = fixture();
    let history = invoke(
        &executable,
        json!({"command":"history","range":"1h","sort":"cpuPeak"}),
    );
    assert_eq!(history["status"], "ready");
    assert_eq!(history["metrics"]["metrics"][0]["key"], "cpu");
    assert_eq!(history["series"]["series"]["cpu"]["mean"][0], 32.1);
    assert_eq!(history["events"]["events"], json!([]));
    assert_eq!(history["processes"]["processes"], json!([]));
    let moment = invoke(
        &executable,
        json!({"command":"history_moment","timestamp":1767225600000_i64}),
    );
    assert_eq!(moment["moment"]["system"]["cpu"], 23.5);
}

#[test]
fn fake_argus_is_terminated_after_read_timeout() {
    let (directory, executable) = fixture();
    let started = Instant::now();
    {
        let mut mcp = Mcp::launch(&executable, Duration::from_secs(1)).unwrap();
        let result = mcp.call("fixture_timeout", json!({}));
        assert_eq!(result, Err(mcp::Failure::Timeout));
        assert!(directory.path().join("waiting").is_file());
    }
    assert!(started.elapsed() < Duration::from_secs(4));
    assert!(!directory.path().join("escaped").exists());
    assert!(!directory.path().join("escaped-child").exists());
    // Windows 在程序及后代仍在使用同一可执行文件时拒绝删除它。
    #[cfg(windows)]
    std::fs::remove_file(executable).unwrap();
}
