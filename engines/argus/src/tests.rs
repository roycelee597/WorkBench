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
    serde_json::from_slice(&output::encode(commands::execute(&mut mcp, command))).unwrap()
}

#[test]
fn fake_argus_batches_processes_and_removes_paths_titles_and_raw_notes() {
    let (directory, executable) = fixture();
    let data = invoke(
        &executable,
        json!({"command":"processes","search":"4812","pid":4812,"sort":"diskWrite","grouped":true}),
    );
    assert_eq!(data["status"], "ready");
    assert_eq!(data["overview"]["cpu"]["usagePercent"], 23.5);
    assert_eq!(data["processes"]["processes"][0]["pid"], 4812);
    assert_eq!(data["processes"]["shown"], 1);
    assert_eq!(data["processes"]["matched"], 1);
    assert!(data["processes"].get("programs").is_none());
    assert_eq!(data["process"]["name"], "System Fixture");
    assert!(!data.to_string().contains("private-fixture"));
    assert!(!data.to_string().contains("synthetic raw note"));
    assert!(directory.path().join("stdin-closed").is_file());
}

#[test]
fn fake_argus_batches_history_and_supports_moment_service_and_startup_reads() {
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
    let services = invoke(
        &executable,
        json!({"command":"services","search":"fixture","state":"running"}),
    );
    assert_eq!(services["services"]["services"][0]["name"], "FixtureSvc");
    let startup = invoke(&executable, json!({"command":"startup"}));
    assert_eq!(startup["startup"]["items"][0]["enabled"], true);
    assert!(!startup.to_string().contains("private-fixture"));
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
