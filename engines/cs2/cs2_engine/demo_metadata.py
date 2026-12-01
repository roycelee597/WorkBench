import re
from collections.abc import Mapping
from datetime import datetime
from pathlib import Path
from stat import FILE_ATTRIBUTE_REPARSE_POINT, S_ISREG

from .module_control import check_cancelled
from .record_task import RecordError, validate_record_path

_CS2_STAMP = b"PBDEMS2\0"
_GAME_RULES = ("is_valve_dedicated_server", "is_matchmaking")
_FACEIT_SERVER = re.compile(r"(?<![\w.-])(?:www\.)?faceit\.com(?![\w.-])", re.ASCII)
_INFO_LIMIT = 1024**2


def _true_flag(value: object) -> bool:
    if isinstance(value, str):
        return value.strip().casefold() in {"true", "1"}
    return isinstance(value, int | float) and value == 1


def guess_platform(header: Mapping[str, object], filename: str) -> str:
    server_name = header.get("server_name")
    server = server_name.casefold() if isinstance(server_name, str) else ""
    if "valve" in server or any(_true_flag(header.get(flag)) for flag in _GAME_RULES):
        return "官匹"
    if "完美世界" in server:
        return "完美"
    if re.match(r"^g[0-9]+-", filename):
        return "5E"
    if _FACEIT_SERVER.search(server):
        return "FACEIT"
    return "其他"


def _header_and_rules(path: Path) -> dict[str, object]:
    try:
        with path.open("rb") as demo:
            if demo.read(len(_CS2_STAMP)) != _CS2_STAMP:
                return {}
        from demoparser2 import DemoParser

        parser = DemoParser(str(path))
        header: dict[str, object] = dict(parser.parse_header())
    except BaseException as error:
        # PyO3 的解析异常可能继承 BaseException。用户主动中断继续向上传递。
        if isinstance(error, Exception) or type(error).__module__ == "pyo3_runtime":
            return {}
        raise

    check_cancelled()
    # 游戏规则属性位于实体数据中。头部未确认官匹时，仅读取回合起点的两项规则属性。
    if guess_platform(header, "") == "官匹" or all(flag in header for flag in _GAME_RULES):
        return header
    try:
        rows = parser.parse_event("round_start", other=list(_GAME_RULES)).to_dict("records")
        for flag in _GAME_RULES:
            if flag not in header:
                header[flag] = any(_true_flag(row.get(flag)) for row in rows)
    except BaseException as error:
        if not isinstance(error, Exception) and type(error).__module__ != "pyo3_runtime":
            raise
    return header


def _read_varint(data: bytes, offset: int) -> tuple[int, int]:
    value = 0
    for shift in range(0, 70, 7):
        if offset >= len(data):
            break
        byte = data[offset]
        offset += 1
        if shift == 63 and byte > 1:
            break
        value |= (byte & 0x7F) << shift
        if byte < 0x80:
            return value, offset
    raise ValueError("无效的 Protobuf varint")


def _match_timestamp(data: bytes) -> int | None:
    # .dem.info 使用 CDataGCCStrike15_v2_MatchInfo，matchtime 是字段 2（uint32）。
    # https://github.com/SteamTracking/Protobufs/blob/master/csgo/cstrike15_gcmessages.proto
    timestamp = None
    offset = 0
    while offset < len(data):
        key, offset = _read_varint(data, offset)
        field, wire = divmod(key, 8)
        if not 0 < field < 1 << 29:
            raise ValueError("无效的 Protobuf 字段")
        if wire == 0:
            value, offset = _read_varint(data, offset)
            if field == 2:
                if value > 0xFFFFFFFF:
                    raise ValueError("比赛时间超出 uint32 范围")
                timestamp = value or None
        elif wire == 2:
            size, offset = _read_varint(data, offset)
            offset += size
        elif wire in (1, 5):
            offset += 8 if wire == 1 else 4
        else:
            raise ValueError("不支持的 Protobuf 字段类型")
        if offset > len(data):
            raise ValueError("Protobuf 字段被截断")
    return timestamp


def _sidecar_match_time(demo: Path) -> datetime | None:
    sidecar = demo.with_name(f"{demo.name}.info")
    try:
        file = sidecar.lstat()
        if (
            not S_ISREG(file.st_mode)
            or getattr(file, "st_file_attributes", 0) & FILE_ATTRIBUTE_REPARSE_POINT
            or file.st_size > _INFO_LIMIT
            or validate_record_path(sidecar).parent != demo.parent
        ):
            return None
        with sidecar.open("rb") as stream:
            data = stream.read(_INFO_LIMIT + 1)
        if len(data) <= _INFO_LIMIT and (timestamp := _match_timestamp(data)) is not None:
            return datetime.fromtimestamp(timestamp)
    except (OSError, ValueError, OverflowError, RecordError):
        pass
    return None


def read_demo_metadata(path: Path) -> dict[str, str]:
    path = validate_record_path(path)
    platform = guess_platform(_header_and_rules(path), path.name)
    check_cancelled()
    match_time = _sidecar_match_time(path)
    time_source = "match" if match_time is not None else "file"
    if match_time is None:
        try:
            match_time = datetime.fromtimestamp(path.stat().st_mtime)
        except (OSError, ValueError, OverflowError):
            raise RecordError("DEMO_PARSE_FAILED", "无法读取录像文件的修改时间。") from None
    return {
        "platform": platform,
        "matchTime": f"{match_time.date().isoformat()}_{match_time:%H%M}",
        "timeSource": time_source,
    }
