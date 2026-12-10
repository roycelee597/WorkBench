import errno
import json
from dataclasses import asdict, dataclass, replace
from pathlib import Path
from types import SimpleNamespace

import pytest

from cs2_engine import __main__ as cli
from cs2_engine import batch, compilation, disk_space
from cs2_engine.batch_plan import BatchClip
from cs2_engine.models import Demo, Player
from cs2_engine.record_task import RecordError, RecordTask, Segment
from cs2_engine.recording import CaptureTools, RecordedClip, SteamPrecheckFailed

_PLAYER = "00000000000000001"
_VICTIM = "00000000000000002"


@dataclass(frozen=True)
class _Probe:
    video_duration_s: float = 1.0
    audio_duration_s: float = 1.0


def _task_and_tools(tmp_path):
    demo = tmp_path / "session.dem"
    demo.write_bytes(b"PBDEMS2\x00synthetic")
    tools = CaptureTools(
        tmp_path / "cs2.exe",
        tmp_path / "gameinfo.gi",
        tmp_path / "HLAE.exe",
        tmp_path / "ffmpeg.exe",
        tmp_path / "ffprobe.exe",
    )
    return RecordTask(
        demo,
        tmp_path / "work",
        tmp_path / "output",
        tools.cs2,
        tools.hlae,
        tools.ffmpeg,
        _PLAYER,
        Segment(1, 100, 164, 1),
        "auto",
    ), tools


@pytest.mark.parametrize("perspective", ["both", "player", "victim"])
@pytest.mark.parametrize("kinds", [("clutch", "multikill"), ("sniper", "kill")])
def test_batch_separates_perspectives_without_changing_outputs(
    tmp_path, monkeypatch, perspective, kinds
):
    task, tools = _task_and_tools(tmp_path)
    first, second = kinds
    players = (
        BatchClip("player", Segment(3, 320, 640, 5), 2, first, _PLAYER),
        BatchClip("player", Segment(4, 960, 1152, 3), 3, second, _PLAYER),
    )
    victims = (
        BatchClip("victim", Segment(3, 224, 384, 2.5), 2, first, _VICTIM, 1, 352),
        BatchClip("victim", Segment(3, 520, 624, 1.625), 2, first, _VICTIM, 2, 560),
    )
    groups = {"player": players, "victim": victims}
    expected = ("player", "victim") if perspective == "both" else (perspective,)
    clips = [clip for view in expected for clip in groups[view]]
    sessions = []
    compositions = {}
    progress = []
    round_ends = (600, 1152)

    # 以原先混排的顺序录会从已结束的回合跳回受害者片段的预滚位置。
    assert victims[1].segment.start_tick - 128 < round_ends[0] <= players[0].segment.end_tick

    def record_multiple(items, _worker, notify, _warning, *, completed, round_end_ticks, **_):
        assert not completed and tuple(round_end_ticks) == round_ends
        view = expected[len(sessions)]
        entries = groups[view]
        sessions.append(view)
        assert [(item.segment, item.death_tick, path.name) for item, path in items] == [
            (clip.segment, clip.death_tick, clip.filename) for clip in entries
        ]
        assert all(path.parent.name == f"{view}-clips" for _, path in items)
        for index, (item, output) in enumerate(items):
            output.write_bytes(b"verified synthetic video")
            completed[index] = RecordedClip(output, "hlae", item.segment.duration_s, 2, 24)
            notify("record", index + 1, "已录制合成片段。")
        return completed

    def compile_videos(_ffmpeg, _ffprobe, inputs, output, *, work_dir):
        assert work_dir == task.work_dir
        compositions[output.name] = [path.name for path in inputs]
        output.write_bytes(b"verified synthetic compilation")
        return _Probe()

    monkeypatch.setattr(batch, "_capture_tools", lambda _task: tools)
    monkeypatch.setattr(batch, "recorded_crosshairs", lambda *_args: {})
    monkeypatch.setattr(batch, "record_multiple", record_multiple)
    monkeypatch.setattr(batch, "compile_videos", compile_videos)
    monkeypatch.setattr(
        batch, "record_segment", lambda *_args, **_kwargs: pytest.fail("启动了单段重试")
    )
    summary = batch.record_batch(
        task,
        tuple(reversed(clips)),
        ["synthetic"],
        lambda *event: progress.append(event),
        lambda message: pytest.fail(message),
        victim_compilation="victim" in expected,
        round_end_ticks=round_ends,
    )

    assert sessions == list(expected)
    assert summary["single_session_segments"] == len(clips)
    assert summary["single_session_elapsed_s"] == 2 * len(expected)
    assert summary["individual_attempts"] == 0
    assert [
        (row["id"], row["kill_index"], row["kind"], Path(row["output"]).name)
        for row in summary["segments"]
    ] == [(clip.segment.index, clip.kill_index, clip.kind, clip.filename) for clip in clips]
    saved = Path(summary["output_dir"]) / "batch-results.json"
    persisted = json.loads(saved.read_text(encoding="utf-8"))
    assert persisted["segments"] == summary["segments"]
    assert compositions == {
        ("高光合集.mp4" if view == "player" else "受害者合集.mp4"): [
            clip.filename for clip in groups[view]
        ]
        for view in expected
    }
    capture_progress = [event[1:] for event in progress if event[0] == "record"]
    if perspective == "both":
        assert capture_progress == [
            (index, len(clips), f"第 {number}/2 轮（{label}）：已录制合成片段。")
            for number, label in [(1, "玩家高光"), (2, "受害者片段")]
            for index in range(number * 2 - 1, number * 2 + 1)
        ]
    else:
        assert capture_progress == [(1, 2, "已录制合成片段。"), (2, 2, "已录制合成片段。")]


@pytest.mark.parametrize("global_xray", [False, True])
def test_batch_retries_missing_segments_and_skips_a_failed_victim(
    tmp_path, monkeypatch, global_xray
):
    task, tools = _task_and_tools(tmp_path)
    task = replace(
        task,
        keep_raw=True,
        aspect="4:3-stretched",
        my_crosshair_code="fixture-personal",
        xray=global_xray,
        hide_all_ui=True,
    )
    clips = (
        BatchClip("player", task.segment, 4, "multikill", _PLAYER, xray=not global_xray),
        BatchClip("victim", Segment(1, 120, 184, 1), 4, "multikill", _VICTIM, 1, 168),
        BatchClip("victim", Segment(1, 140, 204, 1), 4, "multikill", _VICTIM, 2, 188),
    )
    retries = []
    compositions = {}
    warnings = []
    progress = []
    queries = []

    def recorded_crosshairs(demo, targets):
        assert demo == task.demo_path
        assert progress[-1] == "正在读取准星…"
        queries.append(targets)
        return {(_PLAYER, 100): "fixture-player", (_VICTIM, 140): "fixture-victim"}

    def record_multiple(items, *_args, crosshairs, completed, raw_root, round_end_ticks, on_take):
        assert not completed and not round_end_ticks
        assert all(choice.personal is not None for choice in crosshairs)
        assert all(item.hide_all_ui for item, _ in items)
        item, target = items[0]
        if item.death_tick is not None:
            assert [take.death_tick for take, _ in items] == [168, 188]
            assert [take.xray for take, _ in items] == [global_xray, global_xray]
            assert [choice.demo is not None for choice in crosshairs] == [False, True]
            on_take(0, batch.TakeResult("armed_observer", 123, 4, 10))
            on_take(1, batch.TakeResult("seek_timeout", 201, 184))
            return completed
        assert len(items) == 1 and item.xray is not global_xray
        assert crosshairs[0].demo is not None
        target.write_bytes(b"synthetic")
        raw = raw_root / target.stem
        raw.mkdir(parents=True)
        (raw / "frame.tga").write_bytes(b"bulk frame")
        completed[0] = RecordedClip(
            target,
            "hlae",
            1,
            2,
            9,
            raw_output=raw,
            probe=asdict(_Probe()),
            source_size=item.capture_size,
            crosshair_source="demo",
        )
        on_take(0, batch.TakeResult("recorded", 164, 0, 5))
        return completed

    def record_segment(item, *_args, crosshairs):
        retries.append((item.death_tick, crosshairs.demo is not None))
        assert item.xray is global_xray and item.hide_all_ui
        if item.death_tick == 168:
            raise RecordError("RECORD_FAILED", "片段未生成。")
        assert item.output_dir == item.work_dir and item.work_dir.parent == task.work_dir
        target = item.output_dir / "temporary.mp4"
        target.write_bytes(b"synthetic")
        raw = item.work_dir / "raw-synthetic"
        raw.mkdir()
        (raw / "frame.tga").write_bytes(b"retry frame")
        return RecordedClip(
            target,
            "hlae",
            1,
            3,
            9,
            tail_padding_frames=2,
            raw_output=raw,
            source_size=item.capture_size,
            crosshair_source="personal",
        )

    def compile_videos(_ffmpeg, _ffprobe, inputs, output, *, work_dir):
        assert work_dir == task.work_dir
        compositions[output.name] = [path.name for path in inputs]
        output.write_bytes(b"synthetic")
        return _Probe()

    monkeypatch.setattr(batch, "_capture_tools", lambda _task: tools)
    monkeypatch.setattr(batch, "recorded_crosshairs", recorded_crosshairs)
    monkeypatch.setattr(
        batch,
        "crosshair_candidate",
        lambda value: {"code": value, "rgb": (1, 2, 3)} if value else None,
    )
    monkeypatch.setattr(batch, "record_multiple", record_multiple)
    monkeypatch.setattr(batch, "record_segment", record_segment)
    monkeypatch.setattr(batch, "probe_video", lambda *_args, **_kwargs: _Probe())
    monkeypatch.setattr(batch, "compile_videos", compile_videos)

    take_warnings = []
    summary = batch.record_batch(
        task,
        clips,
        ["synthetic"],
        lambda *args: progress.append(args[-1]),
        warnings.append,
        on_take_warning=lambda **fields: take_warnings.append(fields),
    )
    saved = Path(summary["output_dir"]) / "batch-results.json"

    saved_result = saved.read_text(encoding="utf-8")
    assert all(
        token not in saved_result
        for token in ("fixture-personal", "fixture-player", "fixture-victim")
    )
    assert json.loads(saved_result) == summary
    assert summary["aspect"] == "4:3-stretched"
    assert queries == [[(_PLAYER, 100), (_VICTIM, 120), (_VICTIM, 140)]]
    assert progress.count("正在读取准星…") == 1
    assert retries == [(168, False), (188, True)]
    assert compositions == {
        "高光合集.mp4": [clips[0].filename],
        "受害者合集.mp4": [clips[2].filename],
    }
    assert summary["single_session_segments"] == 1
    assert summary["single_session_elapsed_s"] == 2
    assert summary["individual_attempts"] == 2
    assert [(row["take"], row["reason"]) for row in summary["batch_takes"]] == [
        (1, "recorded"),
        (1, "armed_observer"),
        (2, "seek_timeout"),
    ]
    assert summary["batch_takes"][2]["observed_tick"] == 201
    assert [row["code"] for row in take_warnings] == ["CS2_BATCH_TAKE"] * 2
    assert [row["reason"] for row in take_warnings] == ["armed_observer", "seek_timeout"]
    assert [(row["id"], row["kill_index"]) for row in summary["segments"]] == [(1, None), (1, 2)]
    assert [row["tail_padding_frames"] for row in summary["segments"]] == [0, 2]
    assert [row["crosshair_source"] for row in summary["segments"]] == ["demo", "personal"]
    assert all(row["crosshair_confirmed"] is True for row in summary["segments"])
    assert [(row["source_width"], row["source_height"]) for row in summary["segments"]] == [
        (1440, 1080),
        (1440, 1080),
    ]
    (raw_root,) = task.work_dir.glob("batch-raw-*")
    bulk_raw, retry_raw = [Path(row["raw_output"]) for row in summary["segments"]]
    assert [bulk_raw, retry_raw] == [
        raw_root / Path(clip.filename).stem for clip in (clips[0], clips[2])
    ]
    assert (bulk_raw / "frame.tga").read_bytes() == b"bulk frame"
    assert (retry_raw / "frame.tga").read_bytes() == b"retry frame"
    assert len(summary["failures"]) == 1
    assert summary["failures"][0]["kill_index"] == 1
    assert summary["failures"][0]["message"] == "片段未生成。"
    assert _VICTIM not in repr(summary)
    assert any("片段未生成" in line for line in warnings)
    assert any("补齐 2 帧" in line for line in warnings)


@pytest.mark.parametrize("outcome", ["bulk", "retry", "failed", "cancelled"])
def test_batch_publishes_split_highlight_only_after_every_take_is_ready(
    tmp_path, monkeypatch, outcome
):
    task, tools = _task_and_tools(tmp_path)
    first = task.segment
    last = Segment(1, 900, 1028, 2)
    highlight = BatchClip(
        "player",
        Segment(1, first.start_tick, last.end_tick, 3, (first, last)),
        4,
        "multikill",
        _PLAYER,
        xray=True,
    )
    victim = BatchClip("victim", Segment(1, 120, 184, 1), 4, "multikill", _VICTIM, 1, 168)
    joins = []
    compilations = {}
    retries = []
    sessions = []

    def capture(item, path):
        content = f"合成片段 {item.segment.start_tick}".encode()
        path.write_bytes(content)
        return RecordedClip(path, "hlae", item.segment.duration_s, 2, len(content))

    def check_space(_output, _work, durations, **kwargs):
        assert list(durations) == [1, 2, 1]
        assert kwargs["split_duration_s"] == 3

    def record_multiple(items, *_args, completed, **_kwargs):
        assert not completed
        segments = [
            (item.segment.start_tick, item.segment.end_tick, item.xray, item.death_tick)
            for item, _ in items
        ]
        assert all(not item.segment.parts and item.segment.index == 1 for item, _ in items)
        if items[0][0].death_tick is not None:
            sessions.append("victim")
            assert segments == [(120, 184, False, 168)]
            assert retries == ([last.start_tick] if outcome in {"retry", "failed"} else [])
            item, path = items[0]
            completed[0] = capture(item, path)
            return completed
        sessions.append("player")
        assert segments == [(100, 164, True, None), (900, 1028, True, None)]
        for index, (item, path) in enumerate(items if outcome == "bulk" else items[:1]):
            completed[index] = capture(item, path)
        if outcome == "cancelled":
            raise KeyboardInterrupt
        if outcome == "failed":
            raise RecordError("RECORD_FAILED", "合成玩家会话提前关闭。")
        return completed

    def record_segment(item, *_args, **_kwargs):
        assert item.segment == last and item.xray
        retries.append(item.segment.start_tick)
        if outcome == "failed":
            raise RecordError("RECORD_FAILED", "合成片段视角未确认。")
        return capture(item, item.output_dir / "retry.mp4")

    def join(_ffmpeg, _ffprobe, inputs, output, *, work_dir):
        assert output.parent.name == "player-clips" and output.name == highlight.filename
        assert all(path.is_relative_to(work_dir) for path in inputs)
        joins.append([path.name for path in inputs])
        output.write_bytes(b"\n".join(path.read_bytes() for path in inputs))
        return compilation.VideoInfo(3, 3, 3, 1920, 1080, 60, "1:1", "h264", "aac", 180)

    def compile_final(_ffmpeg, _ffprobe, inputs, output, *, work_dir):
        assert work_dir == task.work_dir
        compilations[output.name] = [path.name for path in inputs]
        output.write_bytes(b"synthetic compilation")
        return _Probe()

    monkeypatch.setattr(batch, "_capture_tools", lambda _task: tools)
    monkeypatch.setattr(batch, "check_recording_space", check_space)
    monkeypatch.setattr(batch, "recorded_crosshairs", lambda *_args: {})
    monkeypatch.setattr(batch, "record_multiple", record_multiple)
    monkeypatch.setattr(batch, "record_segment", record_segment)
    monkeypatch.setattr(batch, "probe_video", lambda *_args, **_kwargs: _Probe())
    monkeypatch.setattr(compilation, "compile_videos", join)
    monkeypatch.setattr(batch, "compile_videos", compile_final)

    def run():
        return batch.record_batch(task, (highlight, victim), ["synthetic"], lambda *_: None, print)

    if outcome == "cancelled":
        with pytest.raises(KeyboardInterrupt):
            run()
        (summary_path,) = task.output_dir.rglob("batch-results.json")
        summary = json.loads(summary_path.read_text(encoding="utf-8"))
        assert summary["cancelled"] is True
        assert [(row["id"], row["perspective"]) for row in summary["uncompleted"]] == [
            (1, "player"),
            (1, "victim"),
        ]
        assert compilations == {}
        assert sessions == ["player"]
    else:
        summary = run()
        assert sessions == ["player", "victim"]
        assert compilations["受害者合集.mp4"] == [victim.filename]
    assert len(retries) == (1 if outcome in {"retry", "failed"} else 0)
    rows = summary["segments"]
    if outcome == "cancelled":
        assert rows == []
    else:
        assert Path(rows[-1]["output"]).name == victim.filename
    if outcome in {"failed", "cancelled"}:
        assert joins == [] and not list(task.output_dir.rglob(highlight.filename))
        if outcome == "failed":
            assert [row["perspective"] for row in rows] == ["victim"]
            assert "高光合集.mp4" not in compilations
            assert [(row.get("id"), row["code"]) for row in summary["failures"]] == [
                (1, "RECORD_FAILED"),
                (None, "COMPILE_FAILED"),
            ]
    else:
        assert joins == [
            [f"{Path(highlight.filename).stem}-part-{number:02d}.mp4" for number in (1, 2)]
        ]
        assert compilations["高光合集.mp4"] == [highlight.filename]
        player = rows[0]
        assert player["id"] == 1 and player["perspective"] == "player"
        assert player["probe"]["duration_s"] == 3
        assert Path(player["output"]).read_text(encoding="utf-8") == "合成片段 100\n合成片段 900"
    assert not list(tmp_path.rglob("*-part-*.mp4"))
    assert not list(task.work_dir.glob(".takes-*"))


def test_batch_leaves_no_unverified_mp4_or_victim_without_a_living_frame(tmp_path, monkeypatch):
    task, tools = _task_and_tools(tmp_path)
    clips = (
        BatchClip("player", task.segment, 4, "multikill", _PLAYER),
        BatchClip("victim", Segment(1, 120, 184, 1), 4, "multikill", _VICTIM, 1, 120),
    )

    def record_segment(item, *_args, crosshairs):
        assert crosshairs.demo is None and crosshairs.personal is None
        target = item.output_dir / "unverified.mp4"
        target.write_bytes(b"invalid")
        return RecordedClip(target, "hlae", 1, 1, 7)

    def probe_video(*_args, **_kwargs):
        raise RecordError("FFMPEG_FAILED", "音视频时长不符。")

    monkeypatch.setattr(batch, "_capture_tools", lambda _task: tools)
    monkeypatch.setattr(batch, "recorded_crosshairs", lambda *_args: {})
    monkeypatch.setattr(batch, "record_segment", record_segment)
    monkeypatch.setattr(batch, "probe_video", probe_video)
    summary = batch.record_batch(task, clips, ["synthetic"], lambda *_: None, lambda _: None)

    assert summary["segments"] == []
    assert summary["individual_attempts"] == 1
    assert [error["code"] for error in summary["failures"]] == [
        "RECORD_FAILED",
        "FFMPEG_FAILED",
        "COMPILE_FAILED",
        "COMPILE_FAILED",
    ]
    assert next(tmp_path.rglob("*.mp4"), None) is None


@pytest.mark.parametrize("use_bulk", [True, False])
def test_batch_reports_steam_precheck_error_without_retrying(tmp_path, monkeypatch, use_bulk):
    task, tools = _task_and_tools(tmp_path)
    if not use_bulk:
        task = replace(task, method="startmovie")
    clips = (
        BatchClip("player", task.segment, 4, "multikill", _PLAYER),
        BatchClip("victim", Segment(1, 120, 184, 1), 4, "multikill", _VICTIM, 1, 168),
    )
    attempts = []
    warnings = []

    def bulk(*_args, **_kwargs):
        attempts.append("bulk")
        raise SteamPrecheckFailed("请先打开并登录 Steam，再开始录制。")

    def single(*_args, **_kwargs):
        attempts.append("single")
        raise SteamPrecheckFailed("请先打开并登录 Steam，再开始录制。")

    monkeypatch.setattr(batch, "_capture_tools", lambda _task: tools)
    monkeypatch.setattr(batch, "recorded_crosshairs", lambda *_args: {})
    monkeypatch.setattr(batch, "record_multiple", bulk)
    monkeypatch.setattr(batch, "record_segment", single)
    with pytest.raises(SteamPrecheckFailed) as error:
        batch.record_batch(task, clips, ["synthetic"], lambda *_: None, warnings.append)
    assert error.value.code == "RECORD_FAILED"
    assert str(error.value) == "请先打开并登录 Steam，再开始录制。"
    assert attempts == (["bulk"] if use_bulk else ["single"])
    assert warnings == []


@pytest.mark.parametrize("cancel_in", ["player", "victim"])
def test_batch_cancellation_preserves_completed_sessions_and_does_not_start_fallback(
    tmp_path, monkeypatch, cancel_in
):
    task, tools = _task_and_tools(tmp_path)
    clips = (
        BatchClip("player", task.segment, 1, "multikill", _PLAYER),
        BatchClip("victim", Segment(1, 120, 184, 1), 1, "multikill", _VICTIM, 1, 168),
        BatchClip("victim", Segment(1, 200, 264, 1), 1, "multikill", _VICTIM, 2, 240),
    )
    published = []
    sessions = []
    warnings = []

    def cancel(items, *_args, completed, **_kwargs):
        item, output = items[0]
        view = "player" if item.death_tick is None else "victim"
        sessions.append(view)
        assert [item.segment for item, _ in items] == [
            clip.segment for clip in clips if clip.perspective == view
        ]
        assert not completed
        output.write_bytes(b"verified MP4")
        completed[0] = RecordedClip(output, "hlae", 1, 2, 12, probe=asdict(_Probe()))
        published.append(output)
        if view == cancel_in:
            raise KeyboardInterrupt

    monkeypatch.setattr(batch, "_capture_tools", lambda _task: tools)
    monkeypatch.setattr(batch, "recorded_crosshairs", lambda *_args: {})
    monkeypatch.setattr(batch, "record_multiple", cancel)
    monkeypatch.setattr(
        batch, "record_segment", lambda *_args, **_kwargs: pytest.fail("entered retry after cancel")
    )
    with pytest.raises(KeyboardInterrupt):
        batch.record_batch(task, clips, ["synthetic"], lambda *_: None, warnings.append)

    assert sessions == (["player"] if cancel_in == "player" else ["player", "victim"])
    assert all(path.read_bytes() == b"verified MP4" for path in published)
    (summary_path,) = tmp_path.rglob("batch-results.json")
    summary = json.loads(summary_path.read_text(encoding="utf-8"))
    assert summary["cancelled"] is True
    assert [item["output"] for item in summary["segments"]] == [str(path) for path in published]
    assert all(item["probe"] == asdict(_Probe()) for item in summary["segments"])
    assert [(item["perspective"], item["kill_index"]) for item in summary["uncompleted"]] == [
        ("victim", index) for index in range(len(published), 3)
    ]
    assert summary["single_session_segments"] == len(published)
    assert summary["individual_attempts"] == 0
    assert str(summary_path) in warnings[-1]
    assert not list(tmp_path.rglob(".batch-summary-*"))


def test_cli_reports_disk_shortage_and_exits_before_capture(tmp_path, monkeypatch, capsys):
    task, tools = _task_and_tools(tmp_path)
    clips = (
        BatchClip("player", task.segment, 1, "multikill", _PLAYER),
        BatchClip("victim", Segment(1, 120, 184, 1), 1, "multikill", _VICTIM, 1, 168),
    )
    monkeypatch.setattr(
        cli, "_parse_demo", lambda _path: Demo(64, (Player(_PLAYER, "Synthetic"),), ())
    )
    monkeypatch.setattr(cli, "score_demo", lambda *_args, **_kwargs: [{"kind": "synthetic"}])
    monkeypatch.setattr(cli, "plan_batch", lambda *_args, **_kwargs: clips)
    monkeypatch.setattr(batch, "_capture_tools", lambda _task: tools)
    monkeypatch.setattr(disk_space, "disk_usage", lambda _path: SimpleNamespace(free=100_000_000))
    for callback in ("recorded_crosshairs", "record_multiple", "record_segment"):
        monkeypatch.setattr(
            batch,
            callback,
            lambda *_args, **_kwargs: pytest.fail("Batch ran past disk-space preflight"),
        )

    exit_code = cli.main(
        [
            "record-batch",
            "--demo",
            str(task.demo_path),
            "--player",
            "Synthetic",
            "--all",
            "--out",
            str(task.output_dir),
            "--work-dir",
            str(task.work_dir),
            "--cs2-path",
            str(tools.cs2),
            "--hlae-path",
            str(tools.hlae),
            "--ffmpeg-path",
            str(tools.ffmpeg),
        ]
    )

    assert exit_code == 1
    final = json.loads(capsys.readouterr().out.splitlines()[-1])
    assert final["type"] == "error" and final["code"] == "OUTPUT_WRITE_FAILED"
    assert (task.work_dir.drive or "/") in final["message"]
    assert "需要约 " in final["message"] and "可用 0.10 GB，还差 " in final["message"]
    assert not task.output_dir.exists()
    assert not task.work_dir.exists()
    assert not list(tmp_path.rglob("*.mp4"))
    assert not list(tmp_path.rglob(".batch-summary-*"))


@pytest.mark.parametrize("failure_stage", ["bulk", "fallback", "output-summary"])
def test_batch_storage_failure_preserves_clips_and_lists_disjoint_outcomes(
    tmp_path, monkeypatch, failure_stage
):
    task, tools = _task_and_tools(tmp_path)
    clips = (
        BatchClip("player", task.segment, 1, "multikill", _PLAYER),
        *(
            BatchClip(
                "victim", Segment(1, start, start + 64, 1), 1, "multikill", who, kill, start + 40
            )
            for kill, (start, who) in enumerate(
                ((120, _VICTIM), (140, _VICTIM), (160, _VICTIM), (180, None)), 1
            )
        ),
    )

    def record_multiple(items, *_args, completed, **_kwargs):
        item, output = items[0]
        if item.death_tick is not None:
            assert failure_stage == "fallback"
            return completed
        assert len(items) == 1
        output.write_bytes(b"verified MP4")
        completed[0] = RecordedClip(output, "hlae", 1, 2, 12, probe=asdict(_Probe()))
        if failure_stage != "fallback":
            raise RecordError("OUTPUT_WRITE_FAILED", "合成磁盘空间不足。")
        return completed

    def record_segment(item, *_args, **_kwargs):
        assert failure_stage == "fallback"
        if item.segment.start_tick == 120:
            raise RecordError("RECORD_FAILED", "合成回放错误。")
        assert item.segment.start_tick == 140
        (item.output_dir / "incomplete.mp4").write_bytes(b"partial")
        raise OSError(errno.ENOSPC, "synthetic disk full")

    monkeypatch.setattr(batch, "_capture_tools", lambda _task: tools)
    monkeypatch.setattr(batch, "recorded_crosshairs", lambda *_args: {})
    monkeypatch.setattr(batch, "record_multiple", record_multiple)
    monkeypatch.setattr(batch, "record_segment", record_segment)
    monkeypatch.setattr(
        batch, "compile_videos", lambda *_args, **_kwargs: pytest.fail("Composed after disk error")
    )
    if failure_stage == "output-summary":
        save_summary = batch._save_summary

        def save_summary_on_work_disk(reserved, target, summary):
            if target.is_relative_to(task.output_dir):
                raise OSError(errno.ENOSPC, "synthetic output disk full")
            save_summary(reserved, target, summary)

        monkeypatch.setattr(batch, "_save_summary", save_summary_on_work_disk)

    summary = batch.record_batch(task, clips, ["synthetic"], lambda *_: None, lambda _: None)

    saved = Path(summary.pop("summary"))
    assert json.loads(saved.read_text(encoding="utf-8")) == summary
    assert summary["error"]["code"] == "OUTPUT_WRITE_FAILED"
    assert summary["cancelled"] is False
    (completed,) = summary["segments"]
    assert Path(completed["output"]).read_bytes() == b"verified MP4"
    assert summary["single_session_segments"] == 1
    assert [row["kill_index"] for row in summary["failures"]] == (
        [4, 1, 2] if failure_stage == "fallback" else [4]
    )
    assert [row["kill_index"] for row in summary["uncompleted"]] == (
        [3] if failure_stage == "fallback" else [1, 2, 3]
    )
    if failure_stage == "output-summary":
        assert saved.is_relative_to(task.work_dir)
        assert list(task.work_dir.iterdir()) == [saved.parent]
    else:
        assert saved.is_relative_to(task.output_dir)
        assert list(task.work_dir.iterdir()) == []
    assert not list(tmp_path.rglob(".batch-summary-*"))


def test_batch_keeps_published_compilation_if_second_compilation_runs_out_of_space(
    tmp_path, monkeypatch
):
    task, tools = _task_and_tools(tmp_path)
    clips = (
        BatchClip("player", task.segment, 1, "multikill", _PLAYER),
        BatchClip("victim", Segment(1, 120, 184, 1), 1, "multikill", _VICTIM, 1, 168),
    )

    def record_multiple(items, *_args, completed, **_kwargs):
        for index, (_, output) in enumerate(items):
            output.write_bytes(b"verified MP4")
            completed[index] = RecordedClip(output, "hlae", 1, 2, 12, probe=asdict(_Probe()))
        return completed

    def compile_videos(_ffmpeg, _ffprobe, _inputs, output, *, work_dir):
        assert work_dir == task.work_dir
        if output.name == "受害者合集.mp4":
            raise RecordError("OUTPUT_WRITE_FAILED", "合成磁盘空间不足。")
        output.write_bytes(b"verified compilation")
        return _Probe()

    monkeypatch.setattr(batch, "_capture_tools", lambda _task: tools)
    monkeypatch.setattr(batch, "recorded_crosshairs", lambda *_args: {})
    monkeypatch.setattr(batch, "record_multiple", record_multiple)
    monkeypatch.setattr(batch, "compile_videos", compile_videos)
    summary = batch.record_batch(task, clips, ["synthetic"], lambda *_: None, lambda _: None)

    assert summary["error"]["code"] == "OUTPUT_WRITE_FAILED"
    assert len(summary["segments"]) == 2
    assert summary["uncompleted"] == []
    assert list(summary["compilations"]) == ["player"]
    assert Path(summary["compilations"]["player"]["output"]).read_bytes() == b"verified compilation"
    assert summary["failures"][0]["compilation"] == "受害者合集.mp4"
    assert not list(tmp_path.rglob("受害者合集.mp4"))


def test_failed_raw_retention_keeps_already_published_mp4_in_summary(tmp_path, monkeypatch):
    task, tools = _task_and_tools(tmp_path)
    task = replace(task, keep_raw=True)
    clips = (
        BatchClip("player", task.segment, 1, "multikill", _PLAYER),
        BatchClip("victim", Segment(1, 120, 184, 1), 1, "multikill", _VICTIM, 1, 168),
    )

    def record_segment(item, *_args, **_kwargs):
        assert item.death_tick is None and item.keep_raw
        output = item.output_dir / "recording.mp4"
        output.write_bytes(b"verified MP4")
        raw = item.work_dir / "retained-raw"
        raw.mkdir()
        (raw / "frame.tga").write_bytes(b"synthetic raw")
        return RecordedClip(output, "hlae", 1, 2, 12, raw_output=raw)

    replace_path = Path.replace

    def fail_to_keep_raw(source, destination):
        if source.name == "retained-raw":
            raise OSError(errno.EACCES, "synthetic raw retention failure")
        return replace_path(source, destination)

    monkeypatch.setattr(Path, "replace", fail_to_keep_raw)
    monkeypatch.setattr(batch, "_capture_tools", lambda _task: tools)
    monkeypatch.setattr(batch, "recorded_crosshairs", lambda *_args: {})
    monkeypatch.setattr(batch, "record_multiple", lambda *_args, completed, **_kwargs: completed)
    monkeypatch.setattr(batch, "record_segment", record_segment)
    monkeypatch.setattr(batch, "probe_video", lambda *_args, **_kwargs: _Probe())

    summary = batch.record_batch(task, clips, ["synthetic"], lambda *_: None, lambda _: None)

    assert summary["error"]["code"] == "OUTPUT_WRITE_FAILED"
    (completed,) = summary["segments"]
    assert completed["raw_output"] is None
    assert Path(completed["output"]).read_bytes() == b"verified MP4"
    assert summary["failures"] == []
    assert [item["kill_index"] for item in summary["uncompleted"]] == [1]
    assert list(task.work_dir.iterdir()) == []


def test_list_command_prints_number_round_type_tags_and_duration(tmp_path, monkeypatch, capsys):
    demo = tmp_path / "session.dem"
    monkeypatch.setattr(
        cli, "_parse_demo", lambda _path: Demo(64, (Player(_PLAYER, "Synthetic"),), ())
    )
    monkeypatch.setattr(
        cli,
        "score_demo",
        lambda *_args, **_kwargs: [
            {"round": 4, "types": ["multikill"], "tags": ["3k"], "duration_s": 1.5}
        ],
    )

    assert cli.main(["list-highlights", "--demo", str(demo), "--player", "Synthetic"]) == 0
    output = capsys.readouterr().out
    assert "1\t4\tmultikill / 3k\t1.50" in output
    assert _PLAYER not in output
