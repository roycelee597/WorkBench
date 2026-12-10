import io
import json
import os
import sys
import zipfile
from datetime import datetime
from pathlib import Path
from stat import FILE_ATTRIBUTE_REPARSE_POINT, S_IFDIR, S_IFLNK, S_IFREG
from types import SimpleNamespace

import pytest

from cs2_engine import __main__ as cli
from cs2_engine import batch, demo_metadata, disk_space, module_tasks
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
def production_layout(tmp_path, monkeypatch):
    appdata = tmp_path / "LocalAppData"
    module = appdata / "com.royce.workbench" / "modules" / "com.royce.workbench.cs2"
    scratch = module / "cache" / ("a" * 32)
    scratch.mkdir(parents=True)
    data = module / "data"
    data.mkdir()
    monkeypatch.setenv("LOCALAPPDATA", str(appdata))
    monkeypatch.setenv("TEMP", str(scratch))
    monkeypatch.setenv("TMP", str(scratch))
    monkeypatch.chdir(data)
    return SimpleNamespace(scratch=scratch, marker=scratch / "cancel", data=data)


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


def test_native_inspect_calculates_all_content_choices_from_one_parse(
    monkeypatch, capsys, synthetic
):
    parse = cli._parse_demo
    calls = []

    def observe(path):
        calls.append(path)
        return parse(path)

    monkeypatch.setattr(cli, "_parse_demo", observe)
    _stdin(
        monkeypatch,
        {
            "input": {"operation": "inspect", "playerId": _PLAYER, "includeRecordingChoices": True},
            "paths": [str(synthetic.demo)],
        },
    )
    assert cli.main([]) == 0
    assert calls == [synthetic.demo]
    result = _messages(capsys)[-1]["inspect"]
    choices = result["recordingChoices"]
    assert set(choices) == {"h", "s", "k", "hs", "hk", "sk", "hsk"}
    assert choices["h"] == choices["hsk"] == result["highlights"]
    assert not choices["s"]
    assert choices["k"][0]["types"] == ["kill"]


def test_native_preflight_checks_the_selected_content(monkeypatch, capsys, synthetic):
    def requirements(_output, _work, durations, **options):
        assert tuple(durations) == (4.5, 4)
        assert options["split_duration_s"] == 0
        return []

    monkeypatch.setattr(cli, "recording_space_requirements", requirements)
    _stdin(
        monkeypatch,
        synthetic.request(
            "preflight",
            recordingContent={"highlights": False, "kills": True},
            victimCompilation=True,
        ),
    )
    assert cli.main([]) == 0
    assert _messages(capsys)[-1]["preflight"]["sufficient"]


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


def test_archive_import_reuses_native_metadata_and_demo_workflow(
    monkeypatch, capsys, synthetic, production_layout, tmp_path
):
    archive_path = tmp_path / "g123-fixture.ZIP"
    contents = b"PBDEMS2\0" + os.urandom(32)
    with zipfile.ZipFile(archive_path, "w") as fixture:
        fixture.writestr(zipfile.ZipInfo("nested/fixture.DEM", (2026, 7, 5, 12, 30, 0)), contents)
    directory = production_layout.scratch.parent / "demo-imports" / ("b" * 32)
    directory.mkdir(parents=True)
    envelope = {
        "paths": [str(archive_path)],
        "cancelFile": str(production_layout.marker),
    }
    _stdin(monkeypatch, {**envelope, "input": {"operation": "archive_list"}})
    assert cli.main([]) == 0
    (listing,) = _messages(capsys)
    (entry,) = listing["archiveEntries"]
    assert entry["name"] == "nested/fixture.DEM"
    assert entry["sizeBytes"] == len(contents)
    assert not list(directory.iterdir())

    monkeypatch.setattr(demo_metadata, "_header_and_rules", lambda _path: {})
    _stdin(
        monkeypatch,
        {
            **envelope,
            "archiveDirectory": str(directory),
            "input": {"operation": "archive_extract", "entryId": entry["id"]},
        },
    )
    assert cli.main([]) == 0
    *events, result = _messages(capsys)
    assert events[-1]["done"] == 100 and events[-1]["total"] == 100
    assert result["archiveExtract"] == {
        "name": "fixture.DEM",
        "metadata": {"platform": "5E", "matchTime": "2026-07-05_1230", "timeSource": "archive"},
    }
    imported = directory / "demo.dem"
    assert imported.read_bytes() == contents
    cached = {**envelope, "archiveDirectory": str(directory), "paths": [str(imported)]}
    _stdin(monkeypatch, {**cached, "input": {"operation": "demo_metadata"}})
    assert cli.main([]) == 0
    assert _messages(capsys)[-1]["metadata"] == result["archiveExtract"]["metadata"]

    observed = []

    def parse(path):
        observed.append(path)
        return Demo(64, (), ())

    monkeypatch.setattr(cli, "_parse_demo", parse)
    _stdin(monkeypatch, {**cached, "input": {"operation": "inspect"}})
    assert cli.main([]) == 0
    assert _messages(capsys)[-1]["inspect"] == {"players": [], "highlights": []}
    assert observed == [imported]


def test_archive_directory_uses_canonical_cache_when_cancel_path_has_alias(
    monkeypatch, production_layout, tmp_path
):
    cache = production_layout.scratch.parent
    imported = cache / "demo-imports" / ("b" * 32)
    imported.mkdir(parents=True)
    alias = tmp_path / "cache-alias"
    scratch = alias / production_layout.scratch.name
    scratch.mkdir(parents=True)
    resolve = Path.resolve

    def resolve_cache(path, *, strict=False):
        return resolve(cache if path == alias else path, strict=strict)

    monkeypatch.setattr(Path, "resolve", resolve_cache)
    assert module_tasks._archive_directory(str(imported), scratch / "cancel") == imported


@pytest.mark.parametrize("misuse", ["missing-scope", "wrong-scope", "another-file", "output"])
def test_imported_demo_cache_does_not_authorize_arbitrary_paths(
    monkeypatch, capsys, synthetic, production_layout, misuse
):
    directory = production_layout.scratch.parent / "demo-imports" / ("b" * 32)
    directory.mkdir(parents=True)
    demo = directory / "demo.dem"
    demo.touch()
    request = {
        **synthetic.request("inspect"),
        "input": {"operation": "inspect"},
        "paths": [str(demo)],
        "execPaths": [],
        "cancelFile": str(production_layout.marker),
        "archiveDirectory": str(directory),
    }
    if misuse == "missing-scope":
        request.pop("archiveDirectory")
    elif misuse == "wrong-scope":
        request["archiveDirectory"] = str(production_layout.scratch)
    elif misuse == "another-file":
        request["paths"] = [str(directory / "another.dem")]
    else:
        request = synthetic.request("preflight")
        request["paths"][:2] = [str(demo), str(directory)]
        request["archiveDirectory"] = str(directory)
        request["cancelFile"] = str(production_layout.marker)
    _stdin(monkeypatch, request)
    assert cli.main([]) != 0
    (error,) = _messages(capsys)
    assert error["code"] in ("INVALID_TASK", "PERMISSION_DENIED")
    assert str(directory) not in error["message"]


@pytest.mark.parametrize(
    ("operation", "result_key"),
    [("validate_tool", "tool"), ("demo_metadata", "metadata"), ("inspect", "inspect")],
)
def test_native_requests_accept_production_layout_cancel_marker(
    monkeypatch, capsys, synthetic, production_layout, operation, result_key
):
    fields = {"operation": operation}
    path = synthetic.demo
    if operation == "validate_tool":
        fields["tool"] = "ffmpeg"
        path = synthetic.tools[2]
    _stdin(
        monkeypatch,
        {
            "input": fields,
            "paths": [str(path)],
            "cancelFile": str(production_layout.marker),
        },
    )
    assert cli.main([]) == 0
    result = _messages(capsys)[-1]
    assert result["type"] == "result" and result_key in result
    assert not production_layout.marker.exists()
    assert not list(production_layout.data.iterdir())


@pytest.mark.parametrize(
    ("field", "index", "name"),
    [
        ("paths", 0, "fixture.dem"),
        ("paths", 1, "output"),
        ("paths", 2, "work"),
        ("execPaths", 2, "ffmpeg.exe"),
    ],
)
def test_native_requests_still_reject_user_paths_in_production_layout(
    monkeypatch, capsys, synthetic, production_layout, field, index, name
):
    payload = synthetic.request("preflight")
    payload[field][index] = str(production_layout.scratch / name)
    payload["cancelFile"] = str(production_layout.marker)
    _stdin(monkeypatch, payload)
    assert cli.main([]) != 0
    assert _messages(capsys) == [
        {
            "type": "error",
            "code": "PERMISSION_DENIED",
            "message": "录制任务不能使用正式版 WorkBench 数据目录。",
        }
    ]


@pytest.mark.parametrize(
    "path_kind", ["relative", "wrong_filename", "wrong_directory", "missing_directory"]
)
def test_native_requests_reject_invalid_cancel_marker_paths(production_layout, path_kind):
    scratch = production_layout.scratch
    marker = {
        "relative": Path(scratch.name) / "cancel",
        "wrong_filename": scratch / "cancel.txt",
        "wrong_directory": scratch.with_name("unexpected") / "cancel",
        "missing_directory": scratch.with_name("b" * 32) / "cancel",
    }[path_kind]
    source = io.BytesIO(json.dumps({"cancelFile": str(marker)}).encode())
    with pytest.raises(RecordError, match="取消标记") as failure:
        module_tasks.read_module_task(source)
    assert failure.value.code == "INVALID_TASK"


@pytest.mark.parametrize(
    ("target", "mode", "attributes"),
    [
        ("scratch", S_IFLNK, 0),
        ("scratch", S_IFDIR, FILE_ATTRIBUTE_REPARSE_POINT),
        ("marker", S_IFLNK, 0),
        ("marker", S_IFREG, FILE_ATTRIBUTE_REPARSE_POINT),
    ],
)
def test_native_requests_reject_linked_cancel_marker_or_parent(
    monkeypatch, production_layout, target, mode, attributes
):
    subject = getattr(production_layout, target)
    real_lstat = Path.lstat

    def lstat(path):
        if path == subject:
            return SimpleNamespace(st_mode=mode, st_file_attributes=attributes)
        return real_lstat(path)

    monkeypatch.setattr(Path, "lstat", lstat)
    source = io.BytesIO(json.dumps({"cancelFile": str(production_layout.marker)}).encode())
    with pytest.raises(RecordError, match="必须是普通") as failure:
        module_tasks.read_module_task(source)
    assert failure.value.code == "INVALID_TASK"


def test_native_respects_preexisting_cancel_marker(
    monkeypatch, capsys, tmp_path, production_layout
):
    production_layout.marker.touch()
    _stdin(
        monkeypatch,
        {
            "input": {"operation": "validate_tool", "tool": "ffmpeg"},
            "paths": [str(tmp_path / "ffmpeg.exe")],
            "cancelFile": str(production_layout.marker),
        },
    )
    assert cli.main([]) != 0
    assert _messages(capsys)[-1]["code"] == "CANCELLED"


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


def test_native_preflight_checks_the_retained_multikill_takes(monkeypatch, capsys, synthetic):
    kills = tuple(
        Kill(tick, _PLAYER, f"bot:{slot}", 2, 3, "deagle")
        for slot, tick in enumerate((320, 384, 1500), 1)
    )
    demo = Demo(64, (Player(_PLAYER, "合成玩家"),), (Round(1, 80, 2000, 2, kills),))
    monkeypatch.setattr(cli, "_parse_demo", lambda _path: demo)

    def requirements(output, work, durations, **options):
        assert (output, work) == (synthetic.output, synthetic.work)
        assert tuple(durations) == (5.5, 4.5)
        assert options["split_duration_s"] == 10
        return []

    monkeypatch.setattr(cli, "recording_space_requirements", requirements)
    _stdin(monkeypatch, synthetic.request("preflight"))
    assert cli.main([]) == 0
    assert _messages(capsys)[-1]["preflight"] == {"volumes": [], "sufficient": True}


@pytest.mark.parametrize("operation", ["preflight", "record"])
@pytest.mark.parametrize(
    "fields",
    [
        {"hideAllUi": "true"},
        {"xrayByHighlight": None},
        {"xrayByHighlight": [True]},
        {"xrayByHighlight": {"1": 1}},
        {"xrayByHighlight": {"1": "false"}},
        {"xrayByHighlight": {"01": True}},
        {"xrayByHighlight": {"2": True}},
        {"xrayByHighlight": {"victim": True}},
        {"recordingContent": {"highlights": False}},
        {"recordingContent": {"highlights": False, "kills": "true"}},
        {"recordingContent": {"unknown": True}},
        {"recordingContent": None},
        {"unexpectedSetting": True},
    ],
)
def test_native_batch_rejects_invalid_hud_and_xray_options(
    monkeypatch, capsys, synthetic, operation, fields
):
    _stdin(monkeypatch, synthetic.request(operation, **fields))
    assert cli.main([]) != 0
    (error,) = _messages(capsys)
    assert error["code"] == "INVALID_TASK"
    assert not synthetic.output.exists()


@pytest.mark.parametrize("victims", [False, True])
def test_native_record_uses_selected_settings(monkeypatch, capsys, synthetic, victims):
    synthetic_token = "CS" + "A" * 44

    def record_batch(
        template,
        clips,
        _worker,
        _progress,
        _warning,
        *,
        victim_compilation,
        on_cancel,
        naming,
        round_end_ticks,
        on_take_warning,
    ):
        assert template.xray and template.hide_all_ui and template.keep_raw
        assert template.aspect == "4:3-stretched"
        assert template.capture_size == (1440, 1080)
        assert template.player_id == _PLAYER
        assert template.my_crosshair_code == synthetic_token
        assert synthetic_token not in repr(template)
        assert victim_compilation is victims and callable(on_cancel)
        assert naming.folder == "完美_2026-12-01_2130"
        assert tuple(round_end_ticks) == (600,)
        on_take_warning(
            code="CS2_BATCH_TAKE", highlightId=1, perspective="player", take=1, reason="view_lost"
        )
        assert [clip.perspective for clip in clips] == (
            ["player", "victim"] if victims else ["player"]
        )
        assert [clip.target_id for clip in clips] == ([_PLAYER, _VICTIM] if victims else [_PLAYER])
        assert [clip.xray for clip in clips] == ([False, None] if victims else [False])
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
            hideAllUi=True,
            xrayByHighlight={"1": False},
            keepRaw=True,
            victimCompilation=victims,
            victimAfter=2,
            myCrosshairCode=synthetic_token,
        ),
    )
    assert cli.main([]) == 0
    messages = _messages(capsys)
    assert synthetic_token not in json.dumps(messages)
    assert messages[-2] == {
        "type": "warning",
        "code": "CS2_BATCH_TAKE",
        "highlightId": 1,
        "perspective": "player",
        "take": 1,
        "reason": "view_lost",
    }
    result = messages[-1]["batch"]
    assert Path(result["summary"]).name == "batch-results.json"


@pytest.mark.parametrize(("fields", "expected"), [({}, 1), ({"victimAfter": 1.5}, 1.5)])
def test_native_victim_after_defaults_to_one_and_respects_an_explicit_value(
    synthetic, fields, expected
):
    request = synthetic.request("record", **fields)
    task, _ = module_tasks.read_module_task(io.BytesIO(json.dumps(request).encode()))
    assert task.victim_after == expected


def test_native_rejects_unsafe_crosshair_input_without_echoing_it(monkeypatch, capsys, synthetic):
    invalid = 'invalid; echo "fixture"'
    _stdin(monkeypatch, synthetic.request("record", myCrosshairCode=invalid))
    assert cli.main([]) != 0
    messages = _messages(capsys)
    assert messages[-1]["code"] == "INVALID_TASK"
    assert all("fixture" not in message.get("message", "") for message in messages)


def test_native_preflight_lacks_crosshair_input(monkeypatch, capsys, synthetic):
    _stdin(monkeypatch, synthetic.request("preflight", myCrosshairCode="CS" + "A" * 44))
    assert cli.main([]) != 0
    assert _messages(capsys)[-1]["code"] == "INVALID_TASK"


def test_native_cancel_emits_saved_summary_before_terminal_error(
    monkeypatch, capsys, synthetic, production_layout
):
    marker = production_layout.marker

    def record_multiple(items, *_args, completed, **_kwargs):
        ((item, output),) = items
        assert item.death_tick is None
        output.write_bytes(b"verified synthetic video")
        completed[0] = RecordedClip(output, "hlae", 1, 2, 24)
        marker.touch()
        check_cancelled()

    monkeypatch.setattr(
        batch, "_capture_tools", lambda _task: SimpleNamespace(gameinfo=synthetic.demo)
    )
    monkeypatch.setattr(batch, "check_recording_space", lambda *_args, **_kwargs: None)
    monkeypatch.setattr(batch, "recorded_crosshairs", lambda *_args: {})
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


@pytest.mark.parametrize(("timing", "expected"), [({}, 1), ({"victim_after": 2.5}, 2.5)])
def test_run_task_file_accepts_batch_paths_and_options(tmp_path, timing, expected):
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
                "hide_all_ui": True,
                "xray_by_highlight": {"2": False},
                "victim_compilation": True,
                **timing,
                "platform": "5E",
                "match_time": "2026-11-30_1820",
            }
        )
    )
    task = cli.read_task(path)
    assert task.selected_ids == (1, 2)
    assert task.hide_all_ui and task.xray_by_highlight == {2: False}
    assert task.xray and task.victim_compilation and task.victim_after == expected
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
