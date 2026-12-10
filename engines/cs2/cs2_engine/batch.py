import json
import os
from collections.abc import Callable, Sequence
from dataclasses import asdict, replace
from pathlib import Path
from stat import S_ISREG
from tempfile import NamedTemporaryFile, TemporaryDirectory, mkdtemp
from time import monotonic

from .batch_capture import TakeResult, _retain_raw, record_multiple
from .batch_plan import BatchClip
from .compilation import compile_videos, join_recorded_takes, probe_video
from .crosshair import crosshair_candidate
from .demo_metadata import read_demo_metadata
from .disk_space import check_recording_space
from .module_control import check_cancelled
from .output_naming import (
    BATCH_SUMMARY,
    COMPILATION_NAMES,
    BatchNaming,
    create_batch_directory,
    raw_batch_directory,
)
from .parser import recorded_crosshairs
from .record_task import RecordError, RecordTask, validate_record_path
from .recording import (
    RecordedClip,
    SteamPrecheckFailed,
    _capture_tools,
    _demo_size,
    _publish_video,
    _staging_root,
    record_segment,
)
from .recording_commands import CaptureCrosshairs

type Notify = Callable[[str, int, int, str], None]

_TAKE_WARNINGS = {
    "seek_timeout": "等待 Demo 跳转超时",
    "seek_past_start": "回放已超过开录窗口",
    "armed_past_start": "视角与准星已确认，回调已超过开录窗口",
    "armed_observer": "开录窗口内未确认第一人称视角",
    "armed_crosshair": "开录窗口内未完成准星确认",
    "armed_observer_and_crosshair": "开录窗口内未完成视角和准星确认",
    "view_lost": "录制中失去目标第一人称视角",
    "rewind_round_end": "开录起点已过去，回跳会跨过已播放的回合结束",
    "encode_failed": "批量录制原始画面或成品未通过校验",
    "session_failed": "批量回放未能处理该段",
}


def _clip_fields(clip: BatchClip) -> dict:
    return {
        "id": clip.segment.index,
        "round": clip.round_number,
        "kind": clip.kind,
        "perspective": clip.perspective,
        "kill_index": clip.kill_index,
        "start_tick": clip.segment.start_tick,
        "end_tick": clip.segment.end_tick,
        "death_tick": clip.death_tick,
        "crosshair_source": None,
        "crosshair_confirmed": None,
    }


def recordable_clip(clip: BatchClip) -> bool:
    return (
        clip.target_id is not None
        and clip.segment.start_tick < clip.segment.end_tick
        and (clip.death_tick is None or clip.segment.start_tick < clip.death_tick)
    )


def _failure(error: RecordError, **fields: object) -> dict:
    return {**fields, "code": error.code, "message": str(error)}


def _clip_path(directory: Path, clip: BatchClip) -> Path:
    return directory / f"{clip.perspective}-clips" / clip.filename


def _capture_work(
    template: RecordTask,
    clips: Sequence[BatchClip],
    directory: Path,
    work_dir: Path,
    takes_dir: Path,
) -> list[tuple[BatchClip, RecordTask, Path]]:
    work = []
    for clip in clips:
        path = _clip_path(directory, clip)
        xray = (
            clip.xray if clip.perspective == "player" and clip.xray is not None else template.xray
        )
        for index, segment in enumerate(clip.segment.takes, 1):
            destination = (
                takes_dir / f"{path.stem}-part-{index:02d}.mp4" if clip.segment.parts else path
            )
            task = replace(
                template,
                work_dir=work_dir,
                output_dir=destination.parent,
                segment=segment,
                player_id=clip.target_id,
                death_tick=clip.death_tick,
                xray=xray,
            )
            work.append((clip, task, destination))

    # 玩家录完再录受害者，每个会话按 take 的起始 tick 排序。
    work.sort(key=lambda item: (item[0].perspective, item[1].segment.start_tick))
    return work


def _recording_order(row: dict) -> tuple:
    return (
        row["perspective"],
        row["death_tick"] if row["death_tick"] is not None else row["start_tick"],
        row["id"],
    )


def _published_size(path: Path) -> int:
    try:
        metadata = path.lstat()
    except OSError:
        return 0
    return metadata.st_size if S_ISREG(metadata.st_mode) else 0


def _clip_key(row: dict) -> tuple[str, int, int | None]:
    return row["perspective"], row["id"], row["kill_index"]


def _recorded_row(clip: BatchClip, output: RecordedClip, *, bulk: bool) -> dict:
    source_width, source_height = output.source_size or (None, None)
    return {
        **_clip_fields(clip),
        "output": str(output.output),
        "recording_method": output.method,
        "recording_elapsed_s": None if bulk else round(output.capture_elapsed_s, 3),
        "size_bytes": output.size_bytes,
        "tail_padding_frames": output.tail_padding_frames,
        "source_width": source_width,
        "source_height": source_height,
        "crosshair_source": output.crosshair_source,
        "crosshair_confirmed": output.crosshair_confirmed,
        "raw_output": str(output.raw_output) if output.raw_output is not None else None,
        "probe": output.probe,
    }


def _complete_interruption(directory: Path, clips: Sequence[BatchClip], summary: dict) -> None:
    # 成品只有校验通过后才会原子发布。中断若发生在登记结果之前，只确认已发布的路径。
    recordings = summary["segments"]
    known = {row["output"] for row in recordings}
    failed = {_clip_key(row) for row in summary["failures"] if "id" in row}
    uncompleted = []
    for clip in clips:
        path = _clip_path(directory, clip)
        fields = _clip_fields(clip)
        if str(path) in known or _clip_key(fields) in failed:
            continue
        size = _published_size(path)
        if size:
            recordings.append(
                dict(
                    fields,
                    output=str(path),
                    recording_method=None,
                    recording_elapsed_s=None,
                    size_bytes=size,
                    tail_padding_frames=None,
                    source_width=None,
                    source_height=None,
                    raw_output=None,
                    probe=None,
                )
            )
        else:
            uncompleted.append(fields)
    recordings.sort(key=_recording_order)
    for view, filename in COMPILATION_NAMES.items():
        path = directory / filename
        if view not in summary["compilations"] and _published_size(path):
            summary["compilations"][view] = {"output": str(path), "probe": None}
    summary["uncompleted"] = uncompleted


def _reserve_summary(directory: Path, count: int) -> Path:
    path = None
    try:
        # 实际写满预留文件，输出卷写满时仍可就地写汇总并原子改名。
        with NamedTemporaryFile(prefix=".batch-summary-", dir=directory, delete=False) as stream:
            path = Path(stream.name)
            block = os.urandom(65536)
            for _ in range((1024**2 + count * 2048 + len(block) - 1) // len(block)):
                stream.write(block)
            stream.flush()
            os.fsync(stream.fileno())
    except BaseException:
        if path is not None:
            path.unlink(missing_ok=True)
        raise
    return path


def _save_summary(reserved: Path, target: Path, summary: dict) -> None:
    with reserved.open("r+b") as stream:
        stream.write((json.dumps(summary, ensure_ascii=False, allow_nan=False) + "\n").encode())
        stream.truncate()
        stream.flush()
        os.fsync(stream.fileno())
    reserved.replace(target)


def _save_interruption(
    reserved: Path, directory: Path, work_dir: Path, summary: dict, warning: Callable[[str], None]
) -> Path | None:
    target = directory / BATCH_SUMMARY
    try:
        _save_summary(reserved, target, summary)
    except OSError:
        # 输出卷无法发布时，在工作卷保留同名汇总，便于找回已有成品。
        try:
            rescue = Path(mkdtemp(prefix="batch-results-", dir=work_dir))
            try:
                temporary = _reserve_summary(rescue, len(summary["uncompleted"]))
                try:
                    target = rescue / target.name
                    _save_summary(temporary, target, summary)
                finally:
                    temporary.unlink(missing_ok=True)
            except OSError:
                rescue.rmdir()
                raise
        except OSError:
            warning("无法在成品盘或工作盘写入批量录制汇总。")
            return None
    warning(f"已保存中断时的批量录制汇总。{target}")
    return target


def record_batch(
    template: RecordTask,
    clips: Sequence[BatchClip],
    worker_command: Sequence[str],
    notify: Notify,
    warning: Callable[[str], None],
    *,
    victim_compilation: bool = True,
    on_cancel: Callable[[dict], None] | None = None,
    naming: BatchNaming | None = None,
    round_end_ticks: Sequence[int] = (),
    on_take_warning: Callable[..., None] | None = None,
) -> dict:
    """完成能录制的片段，并拼接选用的视角。"""
    check_cancelled()
    started = monotonic()
    tools = _capture_tools(template)
    work_dir = _staging_root(template.work_dir)
    output_root = validate_record_path(template.output_dir)
    failures = []
    planned = []
    views = tuple(
        (view, name)
        for view, name in COMPILATION_NAMES.items()
        if view == "player" or victim_compilation
    )
    if not victim_compilation:
        clips = tuple(clip for clip in clips if clip.perspective == "player")
    for clip in clips:
        if not recordable_clip(clip):
            failures.append(
                _failure(
                    RecordError("RECORD_FAILED", "片段没有可录制的玩家视角或有效时长。"),
                    **_clip_fields(clip),
                )
            )
            continue
        planned.append(clip)
    if planned:
        check_recording_space(
            output_root,
            work_dir,
            (part.duration_s for clip in planned for part in clip.segment.takes),
            capture_size=template.capture_size,
            demo_bytes=_demo_size(template.demo_path),
            keep_raw=template.keep_raw,
            native_dir=tools.gameinfo.parent if template.method == "startmovie" else None,
            split_duration_s=sum(clip.segment.duration_s for clip in planned if clip.segment.parts),
        )
    try:
        if naming is None:
            metadata = read_demo_metadata(template.demo_path)
            naming = BatchNaming.from_fields(metadata["platform"], metadata["matchTime"])
        directory = create_batch_directory(output_root, naming)
        work_dir.mkdir(parents=True, exist_ok=True)
        for view, _ in views:
            (directory / f"{view}-clips").mkdir()
    except OSError:
        raise RecordError("OUTPUT_WRITE_FAILED", "无法创建批量录制输出目录。") from None

    try:
        reserved = _reserve_summary(directory, len(clips))
    except OSError:
        raise RecordError("OUTPUT_WRITE_FAILED", "无法为批量录制汇总预留空间。") from None
    bulk: dict[int, RecordedClip] = {}
    raw_root = raw_batch_directory(work_dir)
    work = []
    crosshairs = []
    takes_workspace = None
    attempted_bulk = False
    bulk_elapsed = []
    batch_takes: dict[int, dict] = {}
    pending_parts: dict[BatchClip, list[tuple[RecordedClip, bool]]] = {}
    failed_splits: set[BatchClip] = set()
    recordings = []
    compilations = {}
    retries = 0

    def report() -> dict:
        return {
            "output_dir": str(directory),
            "aspect": template.aspect,
            "segments": recordings,
            "compilations": compilations,
            "failures": failures,
            "single_session_attempted": attempted_bulk,
            "single_session_segments": len(bulk),
            "single_session_elapsed_s": round(sum(bulk_elapsed), 3) if bulk_elapsed else None,
            "batch_takes": [batch_takes[index] for index in sorted(batch_takes)],
            "individual_attempts": retries,
            "elapsed_s": round(monotonic() - started, 3),
        }

    def capture_session(start: int, end: int, prefix: str) -> None:
        notify("batch-record", start, len(work), f"{prefix}正在启动 CS2 批量录制。")
        captured: dict[int, RecordedClip] = {}

        def report_session(stage: str, current: int, message: str) -> None:
            notify(stage, start + current, len(work), prefix + message)

        def report_take(index: int, result: TakeResult) -> None:
            clip, task, _ = work[start + index]
            batch_takes[start + index] = {
                "highlight_id": clip.segment.index,
                "perspective": clip.perspective,
                "take": index + 1,
                "kill_index": clip.kill_index,
                "start_tick": task.segment.start_tick,
                "end_tick": task.segment.end_tick,
                "reason": result.reason,
                "observed_tick": result.observed_tick,
                "seek_from_tick": result.seek_from_tick,
                "armed_tick": result.armed_tick,
            }
            if result.reason != "recorded":
                message = (
                    f"{prefix}第 {index + 1} 段（高光 {clip.segment.index}）："
                    f"{_TAKE_WARNINGS[result.reason]}。"
                )
                if on_take_warning is None:
                    warning(message)
                else:
                    on_take_warning(
                        code="CS2_BATCH_TAKE",
                        highlightId=clip.segment.index,
                        perspective=clip.perspective,
                        take=index + 1,
                        reason=result.reason,
                        message=message,
                    )

        try:
            record_multiple(
                [(task, path) for _, task, path in work[start:end]],
                worker_command,
                report_session,
                warning,
                crosshairs=crosshairs[start:end],
                completed=captured,
                raw_root=raw_root,
                round_end_ticks=round_end_ticks,
                on_take=report_take,
            )
        except RecordError as error:
            if isinstance(error, SteamPrecheckFailed) or error.code == "OUTPUT_WRITE_FAILED":
                raise
            warning(f"{prefix}整批录制未完成。{error}将逐段重试。")
        finally:
            # 会话自己的编号从 0 开始，中断时也保留已发布片段的全局位置。
            bulk.update((start + index, output) for index, output in captured.items())
            if captured:
                bulk_elapsed.append(max(clip.capture_elapsed_s for clip in captured.values()))
        if len(captured) < end - start:
            for index in range(end - start):
                if index not in captured and start + index not in batch_takes:
                    report_take(index, TakeResult("session_failed"))
            warning(f"{prefix}未完成的片段将各自重新启动 CS2 录制。")

    try:
        check_cancelled()
        takes_dir = work_dir
        if any(clip.segment.parts for clip in planned):
            takes_workspace = TemporaryDirectory(prefix=".takes-", dir=work_dir)
            takes_dir = Path(takes_workspace.name)
        work = _capture_work(template, planned, directory, work_dir, takes_dir)
        attempted_bulk = len(work) > 1 and template.method != "startmovie"
        if work:
            notify("batch-record", 0, len(work), "正在读取准星…")
            targets = [(task.player_id, task.segment.start_tick) for _, task, _ in work]
            available = recorded_crosshairs(template.demo_path, targets)
            personal = crosshair_candidate(template.my_crosshair_code)
            crosshairs = [
                CaptureCrosshairs(crosshair_candidate(available.get(target)), personal)
                for target in targets
            ]

        player_count = sum(clip.perspective == "player" for clip, _, _ in work)
        separate_sessions = 0 < player_count < len(work)
        prefix = ""
        for index, (clip, task, path) in enumerate(work):
            check_cancelled()
            if index == 0 or (separate_sessions and index == player_count):
                end = len(work)
                if separate_sessions:
                    if index == 0:
                        prefix, end = "第 1/2 轮（玩家高光）：", player_count
                    else:
                        prefix = "第 2/2 轮（受害者片段）："
                if attempted_bulk:
                    capture_session(index, end, prefix)
                check_cancelled()
            if clip in failed_splits:
                continue
            output_path = _clip_path(directory, clip)
            try:
                output = bulk.get(index)
                from_bulk = output is not None
                if output is None:
                    retries += 1
                    notify("batch-record", index, len(work), f"{prefix}正在单独录制 {path.stem}。")
                    with TemporaryDirectory(prefix=".retry-", dir=work_dir) as temporary:
                        workspace = Path(temporary)
                        output = record_segment(
                            replace(task, work_dir=workspace, output_dir=workspace),
                            worker_command,
                            lambda *_: None,
                            warning,
                            crosshairs=crosshairs[index],
                        )
                        verification = probe_video(tools.ffprobe, output.output, work_dir=workspace)
                        _publish_video(output.output, path)
                        raw = output.raw_output
                        output = replace(
                            output, output=path, raw_output=None, probe=asdict(verification)
                        )
                        if not clip.segment.parts:
                            row = _recorded_row(clip, output, bulk=False)
                            recordings.append(row)
                        if output.tail_padding_frames:
                            warning(f"{path.stem} 已在片尾补齐 {output.tail_padding_frames} 帧。")
                        if raw is not None:
                            retained = _retain_raw(raw, raw_root, path)
                            output = replace(output, raw_output=retained)
                            if not clip.segment.parts:
                                row["raw_output"] = str(retained)
                if clip.segment.parts:
                    parts = pending_parts.setdefault(clip, [])
                    parts.append((output, from_bulk))
                    if len(parts) == len(clip.segment.parts):
                        takes = [part for part, _ in parts]
                        bulk_seconds = max(
                            (part.capture_elapsed_s for part, shared in parts if shared), default=0
                        )
                        elapsed = bulk_seconds + sum(
                            part.capture_elapsed_s for part, shared in parts if not shared
                        )
                        joined = join_recorded_takes(
                            tools,
                            takes,
                            output_path,
                            work_dir=work_dir,
                            elapsed_s=elapsed,
                            raw_directory=raw_root / output_path.stem,
                        )
                        recordings.append(
                            _recorded_row(clip, joined, bulk=all(shared for _, shared in parts))
                        )
                        del pending_parts[clip]
                        for part in takes:
                            part.output.unlink()
                elif from_bulk:
                    recordings.append(_recorded_row(clip, output, bulk=True))
            except (RecordError, OSError) as error:
                if isinstance(error, SteamPrecheckFailed):
                    raise
                if isinstance(error, OSError):
                    error = RecordError("OUTPUT_WRITE_FAILED", "无法写入单段成品。")
                if not _published_size(output_path):
                    failures.append(_failure(error, **_clip_fields(clip)))
                if clip.segment.parts:
                    failed_splits.add(clip)
                    pending_parts.pop(clip, None)
                warning(f"{path.stem} 录制失败。{error}")
                if error.code == "OUTPUT_WRITE_FAILED":
                    raise error from None
            notify(
                "batch-record",
                index + 1,
                len(work),
                f"{prefix}已处理 {index + 1}/{len(work)} 段。",
            )

        recordings.sort(key=_recording_order)
        for view, filename in views:
            check_cancelled()
            inputs = [Path(row["output"]) for row in recordings if row["perspective"] == view]
            if not inputs:
                failures.append(
                    _failure(
                        RecordError("COMPILE_FAILED", "没有可拼接的单段成品。"),
                        perspective=view,
                        compilation=filename,
                    )
                )
                continue
            output = directory / filename
            notify("batch-compose", len(compilations), len(views), f"正在拼接 {filename}。")
            try:
                probe = compile_videos(
                    tools.ffmpeg, tools.ffprobe, inputs, output, work_dir=work_dir
                )
                compilations[view] = {"output": str(output), "probe": asdict(probe)}
            except RecordError as error:
                failures.append(_failure(error, perspective=view, compilation=filename))
                warning(f"{filename} 拼接失败。{error}")
                if error.code == "OUTPUT_WRITE_FAILED":
                    raise
        check_cancelled()
        results = report()
        _save_summary(reserved, directory / BATCH_SUMMARY, results)
    except (KeyboardInterrupt, RecordError, OSError) as error:
        if isinstance(error, RecordError) and error.code != "OUTPUT_WRITE_FAILED":
            raise
        saved_paths = {row["output"] for row in recordings}
        recordings.extend(
            _recorded_row(work[index][0], output, bulk=True)
            for index, output in bulk.items()
            if not work[index][0].segment.parts and str(output.output) not in saved_paths
        )
        summary = report()
        summary["cancelled"] = isinstance(error, KeyboardInterrupt)
        if not summary["cancelled"]:
            summary["error"] = _failure(
                error
                if isinstance(error, RecordError)
                else RecordError(
                    "OUTPUT_WRITE_FAILED", "批量录制文件写入失败，已停止处理后续片段。"
                )
            )
        _complete_interruption(directory, clips, summary)
        target = _save_interruption(reserved, directory, work_dir, summary, warning)
        if summary["cancelled"]:
            if on_cancel is not None:
                on_cancel({**summary, "summary": str(target) if target is not None else None})
            raise
        results = {**summary, "summary": str(target) if target is not None else None}
    finally:
        if takes_workspace is not None:
            try:
                takes_workspace.cleanup()
            except OSError:
                warning("无法清理多杀小段临时目录。")
        try:
            reserved.unlink(missing_ok=True)
        except OSError:
            warning("无法清理成品目录里的批次汇总预留文件。")
    return results
