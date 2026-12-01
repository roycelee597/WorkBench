import re
from dataclasses import dataclass
from datetime import datetime
from itertools import count
from pathlib import Path, PureWindowsPath
from secrets import token_urlsafe
from typing import Self

from .module_control import check_cancelled
from .record_task import RecordError, validate_record_path

PLATFORMS = ("官匹", "完美", "5E", "FACEIT", "其他")
COMPILATION_NAMES = {"player": "高光合集.mp4", "victim": "受害者合集.mp4"}
BATCH_SUMMARY = "batch-results.json"
_MATCH_TIME = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}_[0-9]{4}")


def windows_component(value: str) -> str:
    cleaned = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", value).rstrip(" .") or "_"
    return f"_{cleaned}" if PureWindowsPath(cleaned).is_reserved() else cleaned


@dataclass(frozen=True, slots=True)
class BatchNaming:
    platform: str
    match_time: str

    @property
    def folder(self) -> str:
        return windows_component(f"{self.platform}_{self.match_time}")

    @classmethod
    def from_fields(cls, platform: object, match_time: object) -> Self:
        if not isinstance(platform, str) or platform not in PLATFORMS:
            raise RecordError("INVALID_TASK", "请选择官匹、完美、5E、FACEIT 或其他平台。")
        if isinstance(match_time, str) and _MATCH_TIME.fullmatch(match_time):
            try:
                datetime.strptime(match_time, "%Y-%m-%d_%H%M")
                return cls(platform, match_time)
            except ValueError:
                pass
        raise RecordError("INVALID_TASK", "比赛时间必须是有效日期和时间，格式为 YYYY-MM-DD_HHMM。")


def create_batch_directory(output_root: Path, naming: BatchNaming) -> Path:
    """原子占用一个新目录，已有同名文件、目录和链接均不复用。"""
    root = validate_record_path(output_root)
    root.mkdir(parents=True, exist_ok=True)
    folder = naming.folder
    for index in count(1):
        check_cancelled()
        destination = root / (folder if index == 1 else f"{folder}_{index}")
        try:
            destination.mkdir()
        except FileExistsError:
            continue
        if validate_record_path(destination) != destination:
            raise RecordError("PERMISSION_DENIED", "录制成品目录必须位于已授权的输出目录内。")
        return destination


def raw_batch_directory(work_dir: Path) -> Path:
    # 录制工作盘保持 ASCII 路径，与成品目录的显示名称无关。
    return work_dir / f"batch-raw-{token_urlsafe(6)}"
