import ctypes
import json
import math
import os
import re
import struct
from collections.abc import Callable
from ctypes import wintypes
from dataclasses import dataclass, field
from pathlib import Path
from stat import FILE_ATTRIBUTE_REPARSE_POINT, S_ISDIR, S_ISREG
from typing import BinaryIO, Literal

from .output_naming import BatchNaming
from .record_task import (
    WORK_SUBDIR,
    CaptureAspect,
    RecordError,
    read_optional_crosshair_code,
    validate_record_path,
)
from .recording import _ffmpeg_location, _game_location, _hlae_location
from .scoring import RecordingContent

DEFAULT_VICTIM_AFTER_S = 1
_MAX_INPUT = 64 * 1024
_TOOLS = ("cs2", "hlae", "ffmpeg")
_RUN_CONTROL_DIR = re.compile(r"[0-9a-f]{32}")


@dataclass(frozen=True, slots=True)
class ModuleInspect:
    demo_path: Path
    player_id: str | None
    include_recording_choices: bool = False


@dataclass(frozen=True, slots=True)
class ModuleMetadata:
    demo_path: Path
    imported: bool = False


@dataclass(frozen=True, slots=True)
class ModuleArchiveList:
    path: Path


@dataclass(frozen=True, slots=True)
class ModuleArchiveExtract:
    path: Path
    entry_id: int
    directory: Path


@dataclass(frozen=True, slots=True)
class ModuleTool:
    tool: str
    path: Path


@dataclass(frozen=True, slots=True)
class ModuleBatch:
    operation: Literal["preflight", "record"]
    demo_path: Path
    output_dir: Path
    work_dir: Path
    cs2_path: Path
    hlae_path: Path
    ffmpeg_path: Path
    player_id: str
    selected_ids: tuple[int, ...]
    aspect: CaptureAspect
    xray: bool
    victim_compilation: bool
    victim_after: float
    keep_raw: bool
    naming: BatchNaming | None
    my_crosshair_code: str | None = field(default=None, repr=False)
    hide_all_ui: bool = False
    xray_by_highlight: dict[int, bool] = field(default_factory=dict)
    content: RecordingContent = field(default_factory=RecordingContent)


type ModuleTask = (
    ModuleInspect
    | ModuleMetadata
    | ModuleArchiveList
    | ModuleArchiveExtract
    | ModuleTool
    | ModuleBatch
)


def _invalid(message: str) -> RecordError:
    return RecordError("INVALID_TASK", message)


def _object(value: object, allowed: set[str]) -> dict:
    if not isinstance(value, dict) or not value.keys() <= allowed:
        raise _invalid("CS2 任务包含无效或未知字段。")
    return value


def _absolute_path(value: object, name: str) -> Path:
    if not isinstance(value, str) or not value.strip() or "\0" in value:
        raise _invalid(f"缺少有效的{name}。")
    path = Path(value)
    if not path.is_absolute():
        raise _invalid(f"{name}必须是已授权的绝对路径。")
    return validate_record_path(path)


def _cancel_marker(value: object) -> Path:
    if not isinstance(value, str) or "\0" in value:
        raise _invalid("缺少有效的取消标记路径。")
    path = Path(value)
    # Rust RunControl 在模块缓存下创建 <32 位十六进制 UUID>/cancel。
    # 此路径仅用于宿主发出的取消信号，可以位于正式版数据目录中。
    if (
        not path.is_absolute()
        or path.name != "cancel"
        or not _RUN_CONTROL_DIR.fullmatch(path.parent.name)
        or ".." in path.parts
    ):
        raise _invalid("取消标记路径格式无效。")
    try:
        parent = path.parent.lstat()
        if not S_ISDIR(parent.st_mode) or (
            getattr(parent, "st_file_attributes", 0) & FILE_ATTRIBUTE_REPARSE_POINT
        ):
            raise _invalid("取消标记的父目录必须是普通目录。")
        try:
            marker = path.lstat()
        except FileNotFoundError:
            return path
    except OSError:
        raise _invalid("无法访问取消标记或其父目录。") from None
    if not S_ISREG(marker.st_mode) or (
        getattr(marker, "st_file_attributes", 0) & FILE_ATTRIBUTE_REPARSE_POINT
    ):
        raise _invalid("取消标记必须是普通文件。")
    return path


def _ordinary(path: Path, kind: Callable[[int], bool]) -> bool:
    state = path.lstat()
    return kind(state.st_mode) and not (
        getattr(state, "st_file_attributes", 0) & FILE_ATTRIBUTE_REPARSE_POINT
    )


def _archive_directory(value: object, cancel_file: Path | None) -> Path:
    if not isinstance(value, str) or "\0" in value or cancel_file is None:
        raise _invalid("缺少宿主授权的解压缓存。")
    directory = Path(value)
    if (
        not directory.is_absolute()
        or ".." in directory.parts
        or not _RUN_CONTROL_DIR.fullmatch(directory.name)
    ):
        raise _invalid("解压缓存路径无效。")
    cache = cancel_file.parent.parent
    try:
        if all(_ordinary(path, S_ISDIR) for path in (cache, directory.parent, directory)):
            # RunControl 可能收到 Windows 短路径，解压目录一定由宿主规范化。
            expected = cache.resolve(strict=True) / "demo-imports" / directory.name
            if directory.resolve(strict=True) == expected:
                return expected
    except OSError:
        pass
    raise _invalid("无法使用模块的解压缓存。")


def _cached_demo(value: object, directory: Path) -> Path:
    expected = directory / "demo.dem"
    if isinstance(value, str) and "\0" not in value and Path(value) == expected:
        try:
            if _ordinary(expected, S_ISREG) and expected.resolve() == expected:
                return expected
        except OSError:
            pass
    raise _invalid("已解压的 Demo 无法读取，请重新拖入。")


def _paths(value: object, size: int, *, archive_directory: Path | None = None) -> tuple[Path, ...]:
    if not isinstance(value, list) or len(value) != size:
        raise _invalid("CS2 任务缺少正确的路径授权。")
    if archive_directory is not None:
        return (
            _cached_demo(value[0], archive_directory),
            *(_absolute_path(path, "授权路径") for path in value[1:]),
        )
    return tuple(_absolute_path(path, "授权路径") for path in value)


def _demo(path: Path) -> Path:
    if path.suffix.lower() != ".dem":
        raise _invalid("请选择解压后的 .dem 录像文件。")
    return path


def _player(value: object) -> str:
    if (
        not isinstance(value, str)
        or len(value) != 17
        or not value.isascii()
        or not value.isdecimal()
    ):
        raise _invalid("请选择录像中的玩家。")
    return value


def _flag(fields: dict, key: str, default: bool = False) -> bool:
    value = fields.get(key, default)
    if not isinstance(value, bool):
        raise _invalid(f"{key} 必须是布尔值。")
    return value


def parse_recording_content(value: object) -> RecordingContent:
    fields = _object(value, {"highlights", "snipers", "kills"})
    try:
        return RecordingContent(
            highlights=_flag(fields, "highlights", True),
            snipers=_flag(fields, "snipers"),
            kills=_flag(fields, "kills"),
        )
    except ValueError as error:
        raise _invalid(str(error)) from None


def _highlight_xray(value: object, ids: list[int]) -> dict[int, bool]:
    selected = {str(id_): id_ for id_ in ids}
    if (
        not isinstance(value, dict)
        or not value.keys() <= selected.keys()
        or any(type(enabled) is not bool for enabled in value.values())
    ):
        raise _invalid("逐段 X 光设置必须对应本次勾选的高光编号，且值必须是布尔值。")
    return {selected[key]: enabled for key, enabled in value.items()}


def _batch(
    operation: Literal["preflight", "record"],
    fields: dict,
    paths: tuple[Path, ...],
    executables: tuple[Path, ...],
    naming: BatchNaming | None,
) -> ModuleBatch:
    demo, output, work = paths
    cs2, hlae, ffmpeg = executables
    player = _player(fields.get("playerId"))
    ids = fields.get("selectedIds")
    if not isinstance(ids, list) or not ids or any(type(id_) is not int or id_ <= 0 for id_ in ids):
        raise _invalid("请至少勾选一个有效的高光编号。")
    aspect = fields.get("aspect", "16:9")
    if aspect not in ("16:9", "4:3-stretched"):
        raise _invalid("画面比例必须是 16:9 或 4:3 拉伸。")
    victim_after = fields.get("victimAfter", DEFAULT_VICTIM_AFTER_S)
    try:
        if type(victim_after) not in (float, int) or not math.isfinite(victim_after):
            raise _invalid("死亡后秒数必须是非负有限数。")
    except OverflowError:
        raise _invalid("死亡后秒数必须是非负有限数。") from None
    if victim_after < 0:
        raise _invalid("死亡后秒数必须是非负有限数。")
    return ModuleBatch(
        operation,
        _demo(demo),
        output,
        work,
        cs2,
        hlae,
        ffmpeg,
        player,
        tuple(ids),
        aspect,
        _flag(fields, "xray"),
        _flag(fields, "victimCompilation"),
        float(victim_after),
        _flag(fields, "keepRaw"),
        naming,
        read_optional_crosshair_code(fields.get("myCrosshairCode"))
        if operation == "record"
        else None,
        hide_all_ui=_flag(fields, "hideAllUi"),
        xray_by_highlight=_highlight_xray(fields.get("xrayByHighlight", {}), ids),
        content=parse_recording_content(fields.get("recordingContent", {})),
    )


def read_module_task(source: BinaryIO) -> tuple[ModuleTask, Path | None]:
    """读取宿主送来的单行请求，仅从宿主解析过的列表取文件路径。"""
    try:
        line = source.readline(_MAX_INPUT + 1)
        if len(line) > _MAX_INPUT:
            raise _invalid("CS2 任务输入超过大小限制。")
        payload = json.loads(line)
    except (OSError, ValueError):
        raise _invalid("无法读取 CS2 任务输入。") from None
    envelope = _object(payload, {"input", "paths", "execPaths", "cancelFile", "archiveDirectory"})
    cancel = envelope.get("cancelFile")
    cancel_file = _cancel_marker(cancel) if cancel is not None else None
    fields = envelope.get("input")
    if not isinstance(fields, dict):
        raise _invalid("缺少 CS2 任务参数。")
    operation = fields.get("operation")
    directory = None
    if "archiveDirectory" in envelope:
        if operation not in ("archive_extract", "inspect", "demo_metadata", "preflight", "record"):
            raise _invalid("该任务不使用解压缓存。")
        directory = _archive_directory(envelope["archiveDirectory"], cancel_file)
    paths, executables = envelope.get("paths", []), envelope.get("execPaths", [])
    if operation == "archive_list":
        _object(fields, {"operation"})
        (archive,) = _paths(paths, 1)
        _paths(executables, 0)
        return ModuleArchiveList(archive), cancel_file
    if operation == "archive_extract":
        _object(fields, {"operation", "entryId"})
        entry = fields.get("entryId")
        if directory is None or type(entry) is not int or entry < 0:
            raise _invalid("缺少有效的压缩包内 Demo 选择。")
        (archive,) = _paths(paths, 1)
        _paths(executables, 0)
        return ModuleArchiveExtract(archive, entry, directory), cancel_file
    if operation == "inspect":
        _object(fields, {"operation", "playerId", "includeRecordingChoices"})
        (demo,) = _paths(paths, 1, archive_directory=directory)
        _paths(executables, 0)
        player = fields.get("playerId")
        return ModuleInspect(
            _demo(demo),
            _player(player) if player is not None else None,
            _flag(fields, "includeRecordingChoices"),
        ), cancel_file
    if operation == "demo_metadata":
        _object(fields, {"operation"})
        (demo,) = _paths(paths, 1, archive_directory=directory)
        _paths(executables, 0)
        return ModuleMetadata(_demo(demo), imported=directory is not None), cancel_file
    if operation == "validate_tool":
        _object(fields, {"operation", "tool"})
        tool = fields.get("tool")
        if tool not in _TOOLS:
            raise _invalid("未知的录制工具。")
        (path,) = _paths(paths, 1)
        _paths(executables, 0)
        return ModuleTool(tool, path), cancel_file
    if operation in ("preflight", "record"):
        _object(
            fields,
            {
                "operation",
                "playerId",
                "selectedIds",
                "aspect",
                "xray",
                "hideAllUi",
                "xrayByHighlight",
                "victimCompilation",
                "victimAfter",
                "keepRaw",
                "platform",
                "matchTime",
                "recordingContent",
            }
            | ({"myCrosshairCode"} if operation == "record" else set()),
        )
        naming = BatchNaming.from_fields(fields.get("platform"), fields.get("matchTime"))
        task = _batch(
            operation,
            fields,
            _paths(paths, 3, archive_directory=directory),
            _paths(executables, 3),
            naming,
        )
        return task, cancel_file
    raise _invalid("未知的 CS2 任务类型。")


def read_batch_file(task: dict, base: Path) -> ModuleBatch:
    """CLI 的任务文件沿用 schema_version 和下划线字段。"""
    _object(
        task,
        {
            "schema_version",
            "mode",
            "demo_path",
            "output_dir",
            "work_dir",
            "cs2_path",
            "hlae_path",
            "ffmpeg_path",
            "player",
            "selected_ids",
            "aspect",
            "xray",
            "hide_all_ui",
            "xray_by_highlight",
            "victim_compilation",
            "victim_after",
            "keep_raw",
            "platform",
            "match_time",
            "my_crosshair_code",
            "recording_content",
        },
    )

    def path(key: str) -> Path:
        value = task.get(key)
        if not isinstance(value, str) or not value.strip() or "\0" in value:
            raise _invalid(f"{key} 必须是有效路径。")
        return validate_record_path(base / value)

    output = path("output_dir")
    work = path("work_dir") if "work_dir" in task else output / WORK_SUBDIR
    player = task.get("player")
    naming = None
    if "platform" in task or "match_time" in task:
        naming = BatchNaming.from_fields(task.get("platform"), task.get("match_time"))
    return _batch(
        "preflight" if task["mode"] == "preflight" else "record",
        {
            "playerId": player.get("steamid64") if isinstance(player, dict) else None,
            "selectedIds": task.get("selected_ids"),
            "aspect": task.get("aspect", "16:9"),
            "xray": task.get("xray", False),
            "hideAllUi": task.get("hide_all_ui", False),
            "xrayByHighlight": task.get("xray_by_highlight", {}),
            "victimCompilation": task.get("victim_compilation", False),
            "victimAfter": task.get("victim_after", DEFAULT_VICTIM_AFTER_S),
            "keepRaw": task.get("keep_raw", False),
            "myCrosshairCode": task.get("my_crosshair_code"),
            "recordingContent": task.get("recording_content", {}),
        },
        (path("demo_path"), output, work),
        (path("cs2_path"), path("hlae_path"), path("ffmpeg_path")),
        naming,
    )


def _file_version(path: Path) -> tuple[int, int, int, int] | None:
    """读取 Windows 可执行文件版本资源，避免为验证版本运行工具。"""
    if os.name != "nt":
        return None
    version = ctypes.WinDLL("version.dll", winmode=0x0800)
    size_of = version.GetFileVersionInfoSizeW
    size_of.argtypes = [wintypes.LPCWSTR, ctypes.POINTER(wintypes.DWORD)]
    size_of.restype = wintypes.DWORD
    read = version.GetFileVersionInfoW
    read.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, wintypes.LPVOID]
    read.restype = wintypes.BOOL
    query = version.VerQueryValueW
    query.argtypes = [
        wintypes.LPCVOID,
        wintypes.LPCWSTR,
        ctypes.POINTER(wintypes.LPVOID),
        ctypes.POINTER(wintypes.UINT),
    ]
    query.restype = wintypes.BOOL
    size = size_of(str(path), None)
    if not 0 < size <= 1024**2:
        return None
    data = ctypes.create_string_buffer(size)
    if not read(str(path), 0, size, data):
        return None
    pointer, length = wintypes.LPVOID(), wintypes.UINT()
    if not query(data, "\\", ctypes.byref(pointer), ctypes.byref(length)) or length.value < 16:
        return None
    signature, _, high, low = struct.unpack("<4I", ctypes.string_at(pointer, 16))
    return (high >> 16, high & 65535, low >> 16, low & 65535) if signature == 0xFEEF04BD else None


def validate_tool(task: ModuleTool) -> dict:
    result = {"kind": task.tool, "valid": True}
    if task.tool == "cs2":
        _, gameinfo = _game_location(task.path)
        if not gameinfo.is_file():
            raise RecordError("CS2_NOT_FOUND", "CS2 安装缺少 gameinfo.gi，请检查游戏文件。")
    elif task.tool == "hlae":
        hlae = _hlae_location(task.path)
        try:
            version = _file_version(hlae)
        except OSError:
            version = None
        if version is None:
            raise RecordError(
                "HLAE_VERSION_UNKNOWN", "无法读取 HLAE 版本。请安装 HLAE 2.193.2 或更新版本。"
            )
        result["version"] = ".".join(map(str, version))
        if version[:3] < (2, 193, 2):
            raise RecordError(
                "HLAE_TOO_OLD",
                f"HLAE {result['version']} 版本过低。请升级至 2.193.2 或更新版本。",
            )
    else:
        _ffmpeg_location(task.path)
    return result
