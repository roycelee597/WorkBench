from __future__ import annotations

import json
import os
from dataclasses import dataclass, field
from itertools import pairwise
from pathlib import Path
from typing import Literal

from .crosshair import normalize_crosshair_code

type CaptureMethod = Literal["auto", "hlae", "startmovie"]
type CaptureAspect = Literal["16:9", "4:3-stretched"]

OUTPUT_SIZE = (1920, 1080)
WORK_SUBDIR = ".cs2-work"
CAPTURE_SIZES: dict[CaptureAspect, tuple[int, int]] = {
    "16:9": OUTPUT_SIZE,
    "4:3-stretched": (1440, 1080),
}


class RecordError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


@dataclass(frozen=True, slots=True)
class Segment:
    index: int
    start_tick: int
    end_tick: int
    duration_s: float
    parts: tuple[Segment, ...] = ()

    @property
    def takes(self) -> tuple[Segment, ...]:
        return self.parts or (self,)


@dataclass(frozen=True, slots=True)
class RecordTask:
    demo_path: Path
    work_dir: Path
    output_dir: Path
    cs2_path: Path
    hlae_path: Path
    ffmpeg_path: Path
    player_id: str
    segment: Segment
    method: CaptureMethod
    aspect: CaptureAspect = "16:9"
    death_tick: int | None = None
    xray: bool = False
    keep_raw: bool = False
    my_crosshair_code: str | None = field(default=None, repr=False)
    hide_all_ui: bool = False

    @property
    def capture_size(self) -> tuple[int, int]:
        return CAPTURE_SIZES[self.aspect]


def validate_record_path(path: Path) -> Path:
    resolved = path.resolve()
    local_app_data = os.environ.get("LOCALAPPDATA")
    if local_app_data:
        production_dir = (Path(local_app_data) / "com.royce.workbench").resolve()
        if resolved.is_relative_to(production_dir):
            raise RecordError("PERMISSION_DENIED", "录制任务不能使用正式版 WorkBench 数据目录。")
    return resolved


def _task_path(task: dict, key: str, base: Path) -> Path:
    value = task.get(key)
    if not isinstance(value, str) or not value.strip() or "\0" in value:
        raise RecordError("INVALID_TASK", f"{key} 必须是有效的文件或目录路径。")
    return validate_record_path(base / value)


def segment_from_preview(index: int, preview: dict, rate: float) -> Segment:
    error = RecordError("INVALID_TASK", "所选片段的起止 tick 或时长无效。")

    def bounds(value: object) -> tuple[int, int]:
        if not isinstance(value, dict):
            raise error
        start, end = value.get("start_tick"), value.get("end_tick")
        if type(start) is not int or type(end) is not int or not 0 <= start < end <= 2**31 - 1:
            raise error
        return start, end

    start, end = bounds(preview)
    parts = ()
    if "parts" in preview:
        entries = preview["parts"]
        if not isinstance(entries, list) or len(entries) < 2:
            raise error
        windows = [bounds(entry) for entry in entries]
        if (
            windows[0][0] != start
            or windows[-1][1] != end
            or any(previous[1] >= following[0] for previous, following in pairwise(windows))
        ):
            raise error
        parts = tuple(Segment(index, lo, hi, (hi - lo) / rate) for lo, hi in windows)
    ticks = sum(part.end_tick - part.start_tick for part in parts) if parts else end - start
    duration = preview.get("duration_s")
    if type(duration) not in (int, float) or duration != ticks / rate:
        raise error
    return Segment(index, start, end, float(duration), parts)


def _segment(path: Path, index: object, player_id: str) -> Segment:
    if type(index) is not int or index < 1:
        raise RecordError("INVALID_TASK", "segment_index 必须是从 1 开始的片段序号。")
    try:
        preview = json.loads(path.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError):
        raise RecordError("INVALID_TASK", "无法读取 P1 输出的 highlights.json。") from None
    if not isinstance(preview, dict) or not isinstance(preview.get("highlights"), list):
        raise RecordError("INVALID_TASK", "highlights.json 缺少 P1 片段列表。")
    clips = preview["highlights"]
    if index > len(clips) or not isinstance(clips[index - 1], dict):
        raise RecordError("INVALID_TASK", "highlights.json 里没有所选片段。")
    players = preview.get("players")
    if not isinstance(players, list) or not any(
        isinstance(player, dict) and player.get("steamid64") == player_id for player in players
    ):
        raise RecordError("PLAYER_NOT_FOUND", "P1 预览里没有所选玩家。")
    return segment_from_preview(index, clips[index - 1], 64)


def read_record_task(task: dict, base: Path) -> RecordTask:
    player = task.get("player")
    steamid64 = player.get("steamid64") if isinstance(player, dict) else None
    if (
        not isinstance(steamid64, str)
        or len(steamid64) != 17
        or not steamid64.isascii()
        or not steamid64.isdecimal()
    ):
        raise RecordError("INVALID_TASK", "player.steamid64 必须是由 17 位数字组成的字符串。")

    if (
        task.get("resolution", "1080p") != "1080p"
        or task.get("fps", 60) != 60
        or task.get("victim_pov", False) is not False
        or task.get("resume", False) is not False
    ):
        raise RecordError("INVALID_TASK", "P2 支持单段 1080p、60 fps 的目标玩家视角。")
    aspect = task.get("aspect", "16:9")
    if aspect not in ("16:9", "4:3-stretched"):
        raise RecordError("INVALID_TASK", "aspect 必须是 16:9 或 4:3-stretched。")
    xray = task.get("xray", False)
    if type(xray) is not bool:
        raise RecordError("INVALID_TASK", "xray 必须是布尔值。")
    hide_all_ui = task.get("hide_all_ui", False)
    if type(hide_all_ui) is not bool:
        raise RecordError("INVALID_TASK", "hide_all_ui 必须是布尔值。")
    keep_raw = task.get("keep_raw", False)
    if type(keep_raw) is not bool:
        raise RecordError("INVALID_TASK", "keep_raw 必须是布尔值。")
    method = task.get("recording_method", "auto")
    if method not in ("auto", "hlae", "startmovie"):
        raise RecordError("INVALID_TASK", "recording_method 必须是 auto、hlae 或 startmovie。")
    my_crosshair_code = read_optional_crosshair_code(task.get("my_crosshair_code"))

    demo = _task_path(task, "demo_path", base)
    if demo.suffix.lower() != ".dem":
        raise RecordError("INVALID_TASK", "demo_path 必须指向解压后的 .dem 文件。")
    output = _task_path(task, "output_dir", base)
    return RecordTask(
        demo_path=demo,
        work_dir=_task_path(task, "work_dir", base)
        if "work_dir" in task
        else validate_record_path(output / WORK_SUBDIR),
        output_dir=output,
        cs2_path=_task_path(task, "cs2_path", base),
        hlae_path=_task_path(task, "hlae_path", base),
        ffmpeg_path=_task_path(task, "ffmpeg_path", base),
        player_id=steamid64,
        segment=_segment(
            _task_path(task, "highlights_path", base), task.get("segment_index"), steamid64
        ),
        method=method,
        aspect=aspect,
        xray=xray,
        keep_raw=keep_raw,
        my_crosshair_code=my_crosshair_code,
        hide_all_ui=hide_all_ui,
    )


def read_optional_crosshair_code(value: object) -> str | None:
    if value is None:
        return None
    code = normalize_crosshair_code(value)
    if code is None:
        raise RecordError("INVALID_TASK", "我的准星分享码格式无效，请重新从 CS2 复制。")
    return code
