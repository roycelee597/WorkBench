use std::{
    env, fs,
    io::{BufRead, Write, stdin, stdout},
    process::Command,
    thread,
    time::Duration,
};

fn main() {
    let mode = env::args().nth(1);
    if mode.as_deref() == Some("--wait-child") {
        thread::sleep(Duration::from_secs(5));
        fs::write("escaped-child", "fixture descendant survived").unwrap();
        return;
    }
    assert_eq!(mode.as_deref(), Some("--mcp"));
    let mut output = stdout().lock();
    for (index, line) in stdin().lock().lines().enumerate() {
        let line = line.unwrap();
        assert!(line.contains(r#""jsonrpc":"2.0""#));
        assert!(line.contains(r#""method":"tools/call""#));
        assert!(line.contains(&format!(r#""id":{}"#, index + 1)));
        let text = if line.contains(r#""name":"get_overview""#) {
            r#"{\"cpu\":{\"usagePercent\":23.5},\"perProcessNetwork\":false}"#
        } else if line.contains(r#""name":"list_processes""#) {
            assert!(line.contains(r#""nameContains":"4812""#));
            assert!(line.contains(r#""sortBy":"disk""#));
            r#"{\"processes\":[],\"shown\":0,\"matched\":0,\"note\":\"synthetic raw note\"}"#
        } else if line.contains(r#""name":"get_process""#) {
            assert!(line.contains(r#""pid":4812"#));
            r#"{\"pid\":4812,\"name\":\"System Fixture\",\"cpuPercent\":10,\"privateMemoryMiB\":20,\"path\":\"private-fixture-path\",\"windows\":[\"private-fixture-title\"]}"#
        } else if line.contains(r#""name":"list_history_metrics""#) {
            r#"{\"metrics\":[{\"key\":\"cpu\",\"label\":\"CPU\",\"unit\":\"%\"}]}"#
        } else if line.contains(r#""name":"get_history_series""#) {
            assert!(line.contains(r#""keys":["cpu"]"#));
            assert!(line.contains(r#""points":160"#));
            r#"{\"at\":[\"2026-01-01T00:00:00Z\"],\"series\":{\"cpu\":{\"mean\":[32.1],\"max\":[40.9],\"unit\":\"%\"}},\"gaps\":[]}"#
        } else if line.contains(r#""name":"find_history_events""#) {
            r#"{\"events\":[]}"#
        } else if line.contains(r#""name":"get_history_processes""#) {
            assert!(line.contains(r#""sortBy":"cpuPeak""#));
            r#"{\"processes\":[]}"#
        } else if line.contains(r#""name":"get_history_moment""#) {
            assert!(line.contains(r#""at":"2026-01-01T00:00:00.000Z""#));
            r#"{\"at\":\"2026-01-01T00:00:00Z\",\"system\":{\"cpu\":23.5},\"processes\":[]}"#
        } else if line.contains(r#""name":"list_services""#) {
            assert!(line.contains(r#""nameContains":"fixture""#));
            assert!(line.contains(r#""state":"running""#));
            r#"{\"services\":[{\"name\":\"FixtureSvc\",\"state\":\"running\",\"startType\":\"automatic\"}]}"#
        } else if line.contains(r#""name":"list_startup_items""#) {
            r#"{\"items\":[{\"name\":\"FixtureStartup\",\"enabled\":true,\"program\":\"private-fixture-path\"}]}"#
        } else if line.contains(r#""name":"fixture_timeout""#) {
            let mut child = Command::new(env::current_exe().unwrap())
                .arg("--wait-child")
                .spawn()
                .unwrap();
            fs::write("waiting", child.id().to_string()).unwrap();
            thread::sleep(Duration::from_secs(5));
            fs::write("escaped", "fixture survived").unwrap();
            child.wait().unwrap();
            return;
        } else {
            panic!("测试假程序收到未知调用");
        };
        writeln!(
            output,
            r#"{{"jsonrpc":"2.0","id":{},"result":{{"content":[{{"type":"text","text":"{}"}}],"isError":false}}}}"#,
            index + 1,
            text
        )
        .unwrap();
        output.flush().unwrap();
    }
    fs::write("stdin-closed", "正常退出").unwrap();
}
