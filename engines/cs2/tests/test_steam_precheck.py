import subprocess

import pytest

from cs2_engine import recording
from cs2_engine.recording import SteamPrecheckFailed


@pytest.fixture
def tasklist(tmp_path, monkeypatch):
    windows = tmp_path / "Windows"
    monkeypatch.setenv("SystemRoot", str(windows))
    monkeypatch.setattr(subprocess, "CREATE_NO_WINDOW", 0x08000000, raising=False)

    def fake_tasklist(stdout=b"", *, error=None):
        def run(args, **options):
            assert args == [
                str(windows / "System32" / "tasklist.exe"),
                "/FI",
                "IMAGENAME eq steam.exe",
                "/FO",
                "CSV",
                "/NH",
            ]
            assert options == {
                "capture_output": True,
                "check": True,
                "timeout": 10,
                "creationflags": subprocess.CREATE_NO_WINDOW,
            }
            if error is not None:
                raise error
            return subprocess.CompletedProcess(args, 0, stdout, b"")

        monkeypatch.setattr(subprocess, "run", run)

    return fake_tasklist


def test_steam_precheck_accepts_the_exact_process_name_case_insensitively(tasklist):
    tasklist(b'"Steam.EXE","1234","Console","1","16,384 K"\r\n')
    recording._ensure_steam_running()


@pytest.mark.parametrize(
    "stdout",
    [
        "信息: 没有运行的任务匹配指定标准。".encode(),
        b'"steamservice.exe","1234","Services","0","9,876 K"\r\n',
    ],
)
def test_steam_precheck_rejects_missing_process_with_login_hint(tasklist, stdout):
    tasklist(stdout)
    with pytest.raises(SteamPrecheckFailed) as error:
        recording._ensure_steam_running()
    assert error.value.code == "RECORD_FAILED"
    assert str(error.value) == "请先打开并登录 Steam，再开始录制。"


@pytest.mark.parametrize(
    "query_error",
    [
        OSError("synthetic query error"),
        subprocess.CalledProcessError(1, ["synthetic"]),
        subprocess.TimeoutExpired(["synthetic"], 10),
    ],
)
def test_steam_precheck_reports_failed_tasklist_query(tasklist, query_error):
    tasklist(error=query_error)
    with pytest.raises(SteamPrecheckFailed) as error:
        recording._ensure_steam_running()
    assert error.value.code == "RECORD_FAILED"
    assert str(error.value) == "无法检查 Steam 是否已启动。"


def test_steam_precheck_reports_missing_system_root(monkeypatch):
    monkeypatch.delenv("SystemRoot", raising=False)
    monkeypatch.setattr(subprocess, "run", lambda *_: pytest.fail("启动了无路径的 tasklist"))
    with pytest.raises(SteamPrecheckFailed) as error:
        recording._ensure_steam_running()
    assert error.value.code == "RECORD_FAILED"
    assert str(error.value) == "无法检查 Steam 是否已启动。"
