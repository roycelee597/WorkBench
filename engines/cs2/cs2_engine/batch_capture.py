import json
import math
import os
import re
import shutil
import tempfile
import time
from collections.abc import Callable, Sequence
from contextlib import suppress
from dataclasses import asdict, dataclass, replace
from pathlib import Path
from typing import Literal

from .compilation import _read_video_info
from .disk_space import raw_bytes, require_free_space
from .gameinfo import GameInfoProtection, new_recording_job_name
from .module_control import check_cancelled
from .record_task import RecordError, RecordTask
from .recording import (
    CaptureTools,
    RecordedClip,
    _capture_sequence,
    _capture_tools,
    _ensure_cs2_closed,
    _ensure_steam_running,
    _publish_video,
    _recovery_dir,
    _run_encoder,
    _stage_demo,
    _staging_root,
    _verify_writable,
)
from .recording_commands import (
    _DEMO_VIEW_CONFIG,
    _POV_SCRIPT,
    CROSSHAIR_SOURCES,
    CaptureCrosshairs,
    CrosshairSource,
    _console_path,
    _hud_commands,
    _validated_target,
    hlae_argv,
)
from .recording_crosshair import CROSSHAIR_SCRIPT, CROSSHAIR_SETUP
from .windows_job import WindowsJob, WindowsProcess

_WRITE_RESERVE = 64 * 1024**2
_MARKER_WRITE_FAILED = "marker-write-failed.xml"
type TakeReason = Literal[
    "recorded",
    "seek_timeout",
    "seek_past_start",
    "armed_past_start",
    "armed_observer",
    "armed_crosshair",
    "armed_observer_and_crosshair",
    "view_lost",
    "rewind_round_end",
    "encode_failed",
    "session_failed",
]
_SKIP_MARKERS: tuple[TakeReason, ...] = (
    "seek_timeout",
    "seek_past_start",
    "armed_past_start",
    "armed_observer",
    "armed_crosshair",
    "armed_observer_and_crosshair",
    "view_lost",
    "rewind_round_end",
)
_CLIP_MARKERS = {
    **{f"ready-{source}": ("recorded", source) for source in CROSSHAIR_SOURCES},
    **{f"skip-{reason}": (reason, None) for reason in _SKIP_MARKERS},
}
_MARKER_PATTERN = re.compile(
    r"[0-9]+\.([a-z_-]+)\.(-1|[0-9]{1,10})\.(-1|[0-9]{1,10})\.(-1|[0-9]{1,10})"
)


@dataclass(frozen=True)
class TakeResult:
    reason: TakeReason
    observed_tick: int | None = None
    seek_from_tick: int | None = None
    armed_tick: int | None = None
    crosshair: CrosshairSource | None = None


def _read_clip_marker(markers: Path, index: int) -> TakeResult | None:
    for path in markers.glob(f"{index}.*"):
        match = _MARKER_PATTERN.fullmatch(path.name)
        if match is None or match[1] not in _CLIP_MARKERS:
            continue
        try:
            if path.stat().st_size == 0:
                continue
        except FileNotFoundError:
            continue
        reason, source = _CLIP_MARKERS[match[1]]
        observed, seek_from, armed = (
            None if value == "-1" else int(value) for value in match.groups()[1:]
        )
        return TakeResult(reason, observed, seek_from, armed, source)
    return None


def _write_batch_config(
    profile: Path,
    demo: Path,
    tasks: Sequence[RecordTask],
    captures: Sequence[Path],
    crosshairs: Sequence[CaptureCrosshairs],
    *,
    round_end_ticks: Sequence[int] = (),
) -> None:
    markers = profile.parent / "markers"
    options = {
        "hud": _hud_commands(tasks[0].hide_all_ui),
        "markers": markers.as_posix(),
        "markerWriteFailure": (markers.parent / _MARKER_WRITE_FAILED).as_posix(),
        "roundEndTicks": sorted(set(round_end_ticks)),
        "clips": [
            {
                "target": _validated_target(task.player_id),
                "start": task.segment.start_tick,
                "end": task.segment.end_tick,
                "death": task.death_tick,
                "nameCommand": f"mirv_streams record name {_console_path(capture)}",
                "demoCrosshair": crosshair.demo,
                "personalCrosshair": crosshair.personal,
                "xray": f"spec_show_xray {int(task.xray)}",
            }
            for task, capture, crosshair in zip(tasks, captures, crosshairs, strict=True)
        ],
    }
    markers.mkdir()
    folder = profile / "cfg"
    folder.mkdir(parents=True)
    script = folder / "workbench_p3.js"
    script_options = f"const options = {json.dumps(options)};\n"
    script.write_text(
        script_options + CROSSHAIR_SCRIPT + _POV_SCRIPT + _BATCH_SCRIPT,
        encoding="ascii",
    )
    # 沿用 P2 启动命令的 cfg 入口，配置仍只写入本次隔离目录。
    (folder / "workbench_p2.cfg").write_text(
        'mirv_script_load "mirv_script_spec_lock.js"\n'
        f"mirv_script_load {_console_path(script)}\n"
        "demo_ui_mode 0\n"
        f"{_DEMO_VIEW_CONFIG}"
        f"{CROSSHAIR_SETUP}"
        f"playdemo {_console_path(demo)}\n",
        encoding="ascii",
    )


def _report_avoided_rewind(
    markers: Path,
    index: int,
    previous_id: int,
    next_id: int,
    warning: Callable[[str], None],
) -> None:
    for path in markers.glob(f"{index}.rewind-avoided.*"):
        match = re.fullmatch(rf"{index}\.rewind-avoided\.([0-9]+)\.([0-9]+)\.([0-9]+)", path.name)
        if match is None:
            continue
        source, target, round_end = map(int, match.groups())
        if target < round_end <= source:
            warning(
                f"本轮第 {index} 段（高光 {previous_id}）到第 {index + 1} 段（高光 {next_id}）"
                f"已跳过从 tick {source} 到 tick {target} 的回跳，"
                f"避免跨过已播放的回合结束 tick {round_end}。"
            )
            return


def _verify_capture_path(capture: Path) -> None:
    # capture.parent 是建好会话目录时取得的绝对路径。
    if capture.resolve() != capture or capture.is_junction() or capture.is_symlink():
        raise RecordError("OUTPUT_WRITE_FAILED", "录制原始文件目录已被重定向。")


def _verify_raw_writable(capture: Path) -> None:
    # 捕获文件夹尚未创建时检查其父目录。已有录制还要检查保存 TGA/WAV 的子目录。
    _verify_capture_path(capture)
    if not capture.exists():
        _verify_writable(capture.parent)
        return

    def traversal_failed(error: OSError) -> None:
        raise error

    try:
        for directory, children, _ in capture.walk(on_error=traversal_failed):
            children[:] = [name for name in children if not (directory / name).is_junction()]
            _verify_writable(directory)
    except OSError:
        raise RecordError("OUTPUT_WRITE_FAILED", "无法访问批量录制原始文件目录。") from None


def _wait_for_clip(
    job: WindowsJob,
    launch: WindowsProcess,
    markers: Path,
    capture: Path,
    index: int,
    output_dir: Path,
    timeout: float,
) -> TakeResult:
    deadline = time.monotonic() + timeout
    next_space_check = 0.0
    while True:
        check_cancelled()
        now = time.monotonic()
        if (markers.parent / _MARKER_WRITE_FAILED).is_file():
            raise RecordError("OUTPUT_WRITE_FAILED", "HLAE 无法写入批量录制标记。")
        if now >= next_space_check:
            require_free_space(markers, _WRITE_RESERVE)
            require_free_space(output_dir, _WRITE_RESERVE)
            next_space_check = now + 0.25
        if result := _read_clip_marker(markers, index):
            return result
        exited = launch.poll() not in (None, 0) or not job.active_processes()
        if exited or now >= deadline:
            _verify_writable(markers)
            _verify_raw_writable(capture)
            reason = (
                "批量回放在当前片段结束前退出。" if exited else "等待当前片段离线录制结束超时。"
            )
            raise RecordError("RECORD_FAILED", reason)
        time.sleep(0.1)


def _encode_clip(
    tools: CaptureTools, task: RecordTask, capture: Path, output: Path, elapsed: float
) -> RecordedClip:
    raw = _capture_sequence(
        list(capture.rglob("*.tga")) + list(capture.glob("take*/audio.wav")),
        math.ceil(task.segment.duration_s * 60),
        task.capture_size,
        pad_tail=task.death_tick is not None,
    )
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="encode-", dir=capture.parent) as encoding:
        temporary = Path(encoding) / "clip.mp4"
        with WindowsJob() as encoder_job:
            duration = _run_encoder(
                encoder_job, tools, raw, temporary, Path(encoding) / "probe.json"
            )
            probe = _read_video_info(
                encoder_job, tools.ffprobe, temporary, Path(encoding) / "full-probe.json"
            )
        size = temporary.stat().st_size
        _publish_video(temporary, output)
    return RecordedClip(
        output,
        "hlae",
        duration,
        elapsed,
        size,
        tail_padding_frames=raw.tail_padding_frames,
        probe=asdict(probe),
        source_size=raw.source_size,
    )


def _retain_raw(capture: Path, raw_root: Path, output: Path) -> Path:
    raw_root.mkdir(exist_ok=True)
    if raw_root.is_symlink() or raw_root.is_junction():
        raise OSError("批次原始文件目录不能是链接。")
    destination = raw_root / output.stem
    try:
        capture.replace(destination)
    except OSError:
        with suppress(OSError):
            raw_root.rmdir()
        raise
    return destination


def record_multiple(
    items: Sequence[tuple[RecordTask, Path]],
    worker_command: Sequence[str],
    notify: Callable[[str, int, str], None],
    warning: Callable[[str], None],
    *,
    crosshairs: Sequence[CaptureCrosshairs],
    completed: dict[int, RecordedClip],
    raw_root: Path,
    round_end_ticks: Sequence[int] = (),
    on_take: Callable[[int, TakeResult], None] = lambda *_: None,
) -> dict[int, RecordedClip]:
    """一次离线游戏会话，逐段录制、编码并发布。"""
    if not items:
        return {}
    if os.name != "nt":
        raise RecordError("RECORD_FAILED", "批量录制需要 Windows。")
    first, _ = items[0]
    if first.method == "startmovie":
        return {}

    tools = _capture_tools(first)
    try:
        first.work_dir.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(
            prefix="workbench-cs2-", dir=_staging_root(first.work_dir)
        ) as scratch:
            private = Path(scratch).resolve()
            staged = _stage_demo(first.demo_path, private, 0)
            profile = private / "profile"
            markers = private / "markers"
            captures = [private / f"take-{index:04d}" for index in range(len(items))]
            _write_batch_config(
                profile,
                staged,
                [task for task, _ in items],
                captures,
                crosshairs,
                round_end_ticks=round_end_ticks,
            )
            job_name = new_recording_job_name()
            with (
                WindowsJob(job_name) as job,
                GameInfoProtection(
                    tools.gameinfo, _recovery_dir(), worker_command, job_name=job_name
                ),
            ):
                started = None
                try:
                    _ensure_cs2_closed()
                    _ensure_steam_running()
                    check_cancelled()
                    require_free_space(
                        private, raw_bytes(first.segment.duration_s, first.capture_size)
                    )
                    notify("record", 0, "已校验 gameinfo.gi，正在启动批量离线回放。")
                    started = time.monotonic()
                    try:
                        launch = job.start(
                            hlae_argv(tools.hlae, tools.cs2, profile, aspect=first.aspect),
                            cwd=tools.hlae.parent,
                        )
                    except OSError:
                        raise RecordError("RECORD_FAILED", "无法启动受托管的 CS2 进程。") from None
                    for index, (task, output) in enumerate(items):
                        capture = captures[index]
                        try:
                            result = _wait_for_clip(
                                job,
                                launch,
                                markers,
                                capture,
                                index,
                                output.parent,
                                max(90, task.segment.duration_s * 8 + 30),
                            )
                        except RecordError as error:
                            if error.code == "OUTPUT_WRITE_FAILED":
                                raise
                            on_take(index, TakeResult("session_failed"))
                            if not completed:
                                raise
                            warning(f"批量回放未完整退出。{error}")
                            break
                        finally:
                            if index and round_end_ticks:
                                # 只转发诊断信息，不更改本段的成功、失败或取消状态。
                                with suppress(OSError):
                                    _report_avoided_rewind(
                                        markers,
                                        index,
                                        items[index - 1][0].segment.index,
                                        task.segment.index,
                                        warning,
                                    )
                        if result.crosshair is not None:
                            _verify_capture_path(capture)
                            try:
                                completed[index] = replace(
                                    _encode_clip(
                                        tools, task, capture, output, time.monotonic() - started
                                    ),
                                    crosshair_source=result.crosshair,
                                )
                            except RecordError as error:
                                if error.code == "OUTPUT_WRITE_FAILED":
                                    raise
                                _verify_raw_writable(capture)
                                result = replace(result, reason="encode_failed")
                                warning(f"批量回放第 {index + 1} 段未通过校验。{error}")
                        on_take(index, result)
                        _verify_capture_path(capture)
                        if task.keep_raw and index in completed:
                            raw_output = _retain_raw(capture, raw_root, output)
                            completed[index] = replace(completed[index], raw_output=raw_output)
                        elif capture.exists():
                            shutil.rmtree(capture)
                        clip = completed.get(index)
                        if clip is not None and clip.tail_padding_frames:
                            warning(
                                f"批量回放第 {index + 1} 段"
                                f"补齐了 {clip.tail_padding_frames} 帧末尾画面。"
                            )
                        notify("record", index + 1, f"已处理批量回放第 {index + 1} 段。")
                        if index + 1 < len(items):
                            next_task, _ = items[index + 1]
                            require_free_space(
                                private,
                                raw_bytes(next_task.segment.duration_s, next_task.capture_size),
                            )
                        (markers / f"{index}.continue").touch(exist_ok=False)
                    else:
                        # 给游戏处理最后一次确认及正常退出的机会。超时仍由 Job 清理。
                        deadline = time.monotonic() + 15
                        while job.active_processes() and time.monotonic() < deadline:
                            check_cancelled()
                            time.sleep(0.1)
                finally:
                    job.terminate()
                    if started is not None:
                        elapsed = time.monotonic() - started
                        for index, clip in completed.items():
                            completed[index] = replace(clip, capture_elapsed_s=elapsed)
    except OSError:
        raise RecordError("OUTPUT_WRITE_FAILED", "批量录制的临时数据或成品无法读写。") from None
    return completed


# 每次跳转保留两秒预滚。停录后进入暂停，等引擎编码、验证和处理原始文件。
# 快进跨过的 tick 不计为连续回放。落地后的正常推进会重新开始统计。
# 回跳跨过已播完的回合可能保留胜利横幅。起点在前面时改用当前 tick 预滚。
# 跳转后旧观战目标可能短暂仍然有效。视角和准星均确认并到达开录窗口后再解锁。
_BATCH_SCRIPT = """
let position = -1;
let clip = null;
let phase = "load";
let seek = 0;
let seekFrom;
let seekIssuedAt = -1;
let armedAt = -1;
let deadline = 0;
let observer;
let pendingMarker = "";
let acknowledgement;
let crosshair;
let playbackTick;
const playedRoundEnds = new Set();
// The separate, empty campath is a marker writer only and never controls the camera.
const markerWriter = new AdvancedfxCampath();

function marker(suffix) {
    return `${options.markers}/${position}.${suffix}`;
}

function restoreView(event) {
    if (phase !== "armed" && phase !== "record") return;
    return observer.view(clip.death, phase === "record", event);
}

function observePlayback(tick) {
    if (playbackTick !== undefined && tick > playbackTick) {
        for (const roundEnd of options.roundEndTicks) {
            if (playbackTick < roundEnd && roundEnd <= tick) playedRoundEnds.add(roundEnd);
        }
    }
    playbackTick = tick;
}

function startNext(tick) {
    position += 1;
    if (position >= options.clips.length) {
        phase = "done";
        mirv.exec("quit");
        return;
    }
    clip = options.clips[position];
    observer = undefined;
    crosshair = undefined;
    seek = Math.max(0, clip.start - 128);
    seekIssuedAt = Number.isInteger(tick) && tick >= 0 ? tick : -1;
    armedAt = -1;
    let roundEnd;
    if (position > 0 && tick > seek) {
        for (const end of options.roundEndTicks) {
            if (seek < end && end <= tick && playedRoundEnds.has(end)) roundEnd = end;
        }
    }
    if (roundEnd !== undefined) {
        markerWriter.save(marker(`rewind-avoided.${tick}.${seek}.${roundEnd}`));
        if (tick >= clip.start) { finishClip(false, "rewind_round_end", tick); return; }
        seek = tick;
    }
    seekFrom = position > 0 && tick > seek ? tick : undefined;
    phase = "seek";
    deadline = Date.now() + 25000;
    mirv.exec("mirv_script_spec_lock 0; demo_resume");
    if (seekFrom !== undefined || tick + 1 < seek) {
        playbackTick = undefined;
        mirv.exec(`demo_gototick ${seek}`);
    }
}

function finishClip(recording, reason, tick) {
    phase = "flush";
    deadline = Date.now() + 1000;
    const suffix = reason === "recorded" ? `ready-${crosshair.source}` : `skip-${reason}`;
    const observed = Number.isInteger(tick) && tick >= 0 ? tick : -1;
    pendingMarker = `${suffix}.${observed}.${seekIssuedAt}.${armedAt}`;
    if (recording) mirv.exec("mirv_streams record end");
    mirv.exec("mirv_script_spec_lock 0; demo_pause");
}

mirv.events.cViewRenderSetupView.on("workbench-p3", restoreView);
mirv.events.clientFrameStageNotify.on("workbench-p3", (event) => {
    if (event.isBefore || phase === "done") return;
    const tick = mirv.getDemoTick();
    if (typeof tick === "number" && tick >= 0 && phase !== "seek") observePlayback(tick);
    if (phase === "flush") {
        if (Date.now() >= deadline) {
            if (!markerWriter.save(marker(pendingMarker))) {
                markerWriter.save(options.markerWriteFailure);
                phase = "done";
                mirv.exec("quit");
                return;
            }
            acknowledgement = new AdvancedfxPath(marker("continue"));
            phase = "encode";
        }
        return;
    }
    if (phase === "encode") {
        if (Date.now() < deadline) return;
        deadline = Date.now() + 100;
        if (acknowledgement.isFile()) startNext(tick);
        return;
    }
    if (!mirv.isPlayingDemo()) {
        if (phase === "record") {
            finishClip(true, observer.lostView() ? "view_lost" : "recorded", tick);
        }
        if (phase === "seek" && Date.now() >= deadline) finishClip(false, "seek_timeout", tick);
        return;
    }
    if (typeof tick !== "number" || tick < 0) return;
    if (phase === "load") {
        if (tick < Math.min(96, Math.max(0, options.clips[0].start - 2))) return;
        mirv.exec("mirv_streams record screen enabled 1; " +
            "mirv_streams record screen settings afxClassic; " +
            "mirv_streams record fps 60; mirv_streams record startMovieWav 1");
        startNext(tick);
        return;
    }
    if (phase === "seek") {
        if (Date.now() >= deadline) { finishClip(false, "seek_timeout", tick); return; }
        if (tick < seek || (seekFrom !== undefined && tick >= seekFrom)) return;
        seekFrom = undefined;
        observePlayback(tick);
        if (tick >= clip.start) { finishClip(false, "seek_past_start", tick); return; }
        const index = targetIndex(clip.target);
        if (!index) return;
        observer = firstPerson(clip.target, index, tick);
        crosshair = applyCrosshair(clip.demoCrosshair, clip.personalCrosshair);
        mirv.exec(clip.xray);
        mirv.exec(options.hud);
        mirv.exec(clip.nameCommand);
        if (mirv.isDemoPaused()) mirv.exec("demo_resume");
        armedAt = tick;
        phase = "armed";
        return;
    }
    if (phase === "armed" && tick > armedAt) {
        const inWindow = tick >= clip.start && tick <= clip.start + 2 && tick < clip.end;
        const crosshairReady = crosshair.done && Boolean(crosshair.source);
        const ready = observer.ready(tick, inWindow && crosshairReady);
        if (tick < clip.start) return;
        if (!inWindow) {
            const reason = ready
                ? (crosshairReady ? "armed_past_start" : "armed_crosshair")
                : (crosshairReady ? "armed_observer" : "armed_observer_and_crosshair");
            finishClip(false, reason, tick);
            return;
        }
        if (!ready || !crosshairReady) return;
        phase = "record";
        mirv.exec(options.hud);
        mirv.exec(clip.xray);
        mirv.exec("stopsound");
        mirv.exec("mirv_streams record start");
    }
    if (phase === "record" && (tick >= clip.end || observer.lostView())) {
        finishClip(true, observer.lostView() ? "view_lost" : "recorded", tick);
    }
});
"""
