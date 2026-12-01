import io
import json
import os
import sys
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace

import pytest

from cs2_engine import __main__ as cli
from cs2_engine import batch, disk_space, module_tasks
from cs2_engine.models import Demo, Kill, Player, Round
from cs2_engine.module_control import check_cancelled
from cs2_engine.module_tasks import ModuleTool
from cs2_engine.record_task import RecordError
from cs2_engine.recording import RecordedClip

_PLAYER = "00000000000000001"
_VICTIM = "00000000000000002"


def _messages(capsys):
    output = capsys.readouterr()
    assert output.err == ""
    return [json.loads(line) for line in output.out.splitlines()]


def _stdin(monkeypatch, payload):
    input_ = json.dumps(payload, ensure_ascii=False) + "\n"
    monkeypatch.setattr(sys, "stdin", io.TextIOWrapper(io.BytesIO(input_.encode("utf-8"))))


@pytest.fixture
def synthetic(tmp_path, monkeypatch):
    demo = tmp_path / "录像.dem"
    demo.write_bytes(b"synthetic")
    output, work = tmp_path / "output", tmp_path / "work"
    tools = [str(tmp_path / name) for name in ("cs2.exe", "HLAE.exe", "ffmpeg.exe")]
    fake_demo = Demo(
        64,
        (Player(_PLAYER, "同名"), Player(_VICTIM, "同名")),
        (
            Round(
                1,
                80,
                600,
                2,
                (Kill(320, _PLAYER, _VICTIM, 2, 3, "knife"),),
            ),
        ),
    )
    monkeypatch.setattr(cli, "_parse_demo", lambda path: fake_demo if path == demo else None)
    monkeypatch.setattr(cli, "validate_tool", lambda task: {"kind": task.tool, "valid": True})

    def request(operation, **fields):
        return {
            "input": {
                "operation": operation,
                "playerId": _PLAYER,
                "selectedIds": [1],
                "platform": "完美",
                "matchTime": "2026-12-01_2130",
                **fields,
            },
            "paths": [str(path) for path in (demo, output, work)],
            "execPaths": tools,
        }

    return SimpleNamespace(demo=demo, output=output, work=work, tools=tools, request=request)


def test_native_inspect_outputs_players_and_numbered_highlights(monkeypatch, capsys, synthetic):
    _stdin(
        monkeypatch,
        {
            "input": {"operation": "inspect", "playerId": _PLAYER},
            "paths": [str(synthetic.demo)],
            "execPaths": [],
        },
    )
    assert cli.main([]) == 0
    *progress, result = _messages(capsys)
    assert {event["stage"] for event in progress} == {"parse", "score"}
    assert all(isinstance(event["done"], int) and event["message"] for event in progress)
    assert result["inspect"]["players"] == [
        {"name": "同名", "steamid64": _PLAYER},
        {"name": "同名", "steamid64": _VICTIM},
    ]
    (highlight,) = result["inspect"]["highlights"]
    assert (highlight["id"], highlight["round"]) == (1, 1)
    assert highlight["types"] == ["knife", "special"]


def test_native_request_cannot_use_paths_in_input(monkeypatch, capsys, synthetic):
    _stdin(
        monkeypatch,
        {
            "input": {"operation": "inspect", "demoPath": str(synthetic.demo)},
            "paths": [],
            "execPaths": [],
        },
    )
    assert cli.main([]) != 0
    (error,) = _messages(capsys)
    assert error["code"] == "INVALID_TASK"


def test_native_metadata_uses_only_demo_handle(monkeypatch, capsys, synthetic):
    stamp = datetime(2026, 12, 1, 21, 30).timestamp()
    os.utime(synthetic.demo, (stamp, stamp))
    _stdin(
        monkeypatch,
        {
            "input": {"operation": "demo_metadata"},
            "paths": [str(synthetic.demo)],
            "execPaths": [],
        },
    )
    assert cli.main([]) == 0
    assert _messages(capsys) == [
        {
            "type": "result",
            "metadata": {"platform": "其他", "matchTime": "2026-12-01_2130", "timeSource": "file"},
        }
    ]


@pytest.mark.parametrize(
    "override",
    [
        {"platform": "..\\官匹"},
        {"platform": "CON"},
        {"platform": None},
        {"matchTime": "2026-12-01_21:30"},
        {"matchTime": "2026-02-29_2130"},
        {"matchTime": "2026-12-01_2400"},
        {"matchTime": None},
    ],
)
def test_native_batch_rejects_invalid_output_naming(monkeypatch, capsys, synthetic, override):
    _stdin(monkeypatch, synthetic.request("preflight", **override))
    assert cli.main([]) != 0
    (error,) = _messages(capsys)
    assert error["code"] == "INVALID_TASK"
    assert not synthetic.output.exists()


def test_native_preflight_reports_each_volume_and_never_launches(monkeypatch, capsys, synthetic):
    def volume(path):
        if path.is_relative_to(synthetic.output):
            return 1, "D:", synthetic.output
        assert path == synthetic.work
        return 2, "E:", synthetic.work

    def disk_usage(path):
        return SimpleNamespace(free=1 if path == synthetic.work else 10**10)

    monkeypatch.setattr(disk_space, "_find_volume", volume)
    monkeypatch.setattr(disk_space, "disk_usage", disk_usage)
    monkeypatch.setattr(batch, "record_batch", lambda *_a, **_k: pytest.fail("预检启动了录制"))
    _stdin(monkeypatch, synthetic.request("preflight", aspect="4:3-stretched", xray=True))
    assert cli.main([]) == 0
    result = _messages(capsys)[-1]["preflight"]
    assert result["sufficient"] is False
    output, work = result["volumes"]
    assert output["label"] == "D:" and output["missingBytes"] == 0
    assert work["label"] == "E:" and work["missingBytes"] == work["requiredBytes"] - 1
    assert not synthetic.work.exists()
    assert not synthetic.output.exists()


@pytest.mark.parametrize("victims", [False, True])
def test_native_record_uses_selected_settings(monkeypatch, capsys, synthetic, victims):
    def record_batch(
        template, clips, _worker, _progress, _warning, *, victim_compilation, on_cancel, naming
    ):
        assert template.xray and template.keep_raw
        assert template.aspect == "4:3-stretched"
        assert victim_compilation is victims and callable(on_cancel)
        assert naming.folder == "完美_2026-12-01_2130"
        assert [clip.perspective for clip in clips] == (
            ["player", "victim"] if victims else ["player"]
        )
        if victims:
            assert clips[1].segment.end_tick == 320 + 2 * 64
        return {
            "output_dir": str(synthetic.output),
            "segments": [],
            "compilations": {"player": {"output": str(synthetic.output / "高光合集.mp4")}},
            "failures": [],
        }

    monkeypatch.setattr(batch, "record_batch", record_batch)
    _stdin(
        monkeypatch,
        synthetic.request(
            "record",
            aspect="4:3-stretched",
            xray=True,
            keepRaw=True,
            victimCompilation=victims,
            victimAfter=2,
        ),
    )
    assert cli.main([]) == 0
    result = _messages(capsys)[-1]["batch"]
    assert Path(result["summary"]).name == "batch-results.json"


def test_native_cancel_emits_saved_summary_before_terminal_error(monkeypatch, capsys, synthetic):
    marker = synthetic.demo.parent / "cancel"

    def record_multiple(items, *_args, completed, **_kwargs):
        _, output = items[0]
        output.write_bytes(b"verified synthetic video")
        completed[0] = RecordedClip(output, "hlae", 1, 2, 24)
        marker.touch()
        check_cancelled()

    monkeypatch.setattr(
        batch, "_capture_tools", lambda _task: SimpleNamespace(gameinfo=synthetic.demo)
    )
    monkeypatch.setattr(batch, "check_recording_space", lambda *_args, **_kwargs: None)
    monkeypatch.setattr(batch, "recorded_crosshairs", lambda *_args: set())
    monkeypatch.setattr(batch, "record_multiple", record_multiple)
    _stdin(
        monkeypatch,
        {**synthetic.request("record", victimCompilation=True), "cancelFile": str(marker)},
    )
    assert cli.main([]) != 0
    *_, result, error = _messages(capsys)
    assert error["type"] == "error" and error["code"] == "CANCELLED"
    saved = result["batch"]
    assert saved["cancelled"] is True and len(saved["segments"]) == 1
    assert Path(saved["output_dir"]) == synthetic.output / "完美_2026-12-01_2130"
    assert len(saved["uncompleted"]) == 1
    assert json.loads(Path(saved["summary"]).read_text(encoding="utf-8"))["cancelled"]
    assert Path(saved["segments"][0]["output"]).is_file()


def test_run_task_file_accepts_batch_paths_and_options(tmp_path):
    path = tmp_path / "task.json"
    path.write_text(
        json.dumps(
            {
                "schema_version": 1,
                "mode": "record-batch",
                "demo_path": "match.dem",
                "output_dir": "out",
                "cs2_path": "cs2.exe",
                "hlae_path": "hlae.exe",
                "ffmpeg_path": "ffmpeg.exe",
                "player": {"steamid64": _PLAYER},
                "selected_ids": [1, 2],
                "xray": True,
                "victim_compilation": True,
                "victim_after": 2.5,
                "platform": "5E",
                "match_time": "2026-11-30_1820",
            }
        )
    )
    task = cli.read_task(path)
    assert task.selected_ids == (1, 2)
    assert task.xray and task.victim_compilation and task.victim_after == 2.5
    assert task.naming.folder == "5E_2026-11-30_1820"
    assert task.work_dir == tmp_path / "out" / ".cs2-work"


@pytest.mark.parametrize(
    ("version", "error"),
    [
        ((2, 193, 1, 0), "HLAE_TOO_OLD"),
        (None, "HLAE_VERSION_UNKNOWN"),
        ((2, 193, 2, 0), None),
    ],
)
def test_tool_validation_checks_hlae_version_without_running_it(
    tmp_path, monkeypatch, version, error
):
    executable = tmp_path / "HLAE.exe"
    monkeypatch.setattr(module_tasks, "_hlae_location", lambda p: p)
    monkeypatch.setattr(module_tasks, "_file_version", lambda _path: version)
    task = ModuleTool("hlae", executable)
    if error:
        with pytest.raises(RecordError) as failure:
            module_tasks.validate_tool(task)
        assert failure.value.code == error
    else:
        assert module_tasks.validate_tool(task) == {
            "kind": "hlae",
            "valid": True,
            "version": "2.193.2.0",
        }
