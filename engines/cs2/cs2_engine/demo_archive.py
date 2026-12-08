"""从已授权的压缩包提取一份 Demo，不使用归档里的路径写文件。"""

import bz2
import errno
import gzip
import os
import zipfile
from collections.abc import Callable, Iterator
from contextlib import contextmanager, suppress
from copy import copy
from datetime import datetime
from pathlib import Path
from shutil import disk_usage
from stat import S_IFMT, S_IFREG
from typing import BinaryIO, Literal, TypedDict
from unicodedata import category
from warnings import catch_warnings, filterwarnings

from .module_control import check_cancelled
from .parser import has_cs2_demo_header
from .record_task import RecordError

_DEMO_LIMIT = 4 * 1024**3
_INFO_LIMIT = 1024**2
_FREE_MARGIN = 256 * 1024**2
_CHUNK_SIZE = 64 * 1024
_SPACE_INTERVAL = 8 * 1024**2
_NESTED_SUFFIXES = {
    ".zip",
    ".rar",
    ".7z",
    ".gz",
    ".bz2",
    ".xz",
    ".zst",
    ".tar",
    ".tgz",
    ".tbz2",
    ".bzip2",
    ".zstd",
    ".zipx",
    ".cab",
}


class ArchiveEntry(TypedDict):
    id: int
    name: str
    sizeBytes: int | None


def _format(path: Path) -> Literal["zip", "gz", "bz2"]:
    name = path.name.lower()
    if name.endswith(".zip"):
        return "zip"
    if name.endswith(".dem.gz"):
        return "gz"
    if name.endswith(".dem.bz2"):
        return "bz2"
    raise RecordError("DEMO_ARCHIVE_UNSUPPORTED", "暂不支持这种压缩格式，请先解压后再拖入 .dem")


def _bad_archive() -> RecordError:
    return RecordError("DEMO_ARCHIVE_INVALID", "压缩包已损坏，无法解压")


def _entry_parts(entry: zipfile.ZipInfo) -> tuple[str, ...]:
    # 归档中的符号链接和目录一律不当作文件。名称只用于展示与匹配 .info。
    mode = S_IFMT(entry.external_attr >> 16) if entry.create_system == 3 else 0
    name = entry.orig_filename
    if entry.is_dir() or "\0" in name or mode not in (0, S_IFREG):
        return ()
    if not entry.flag_bits & 0x800:
        with suppress(UnicodeError):
            name = name.encode("cp437").decode("gbk")
    parts = tuple(name.replace("\\", "/").split("/"))
    if len(parts[0]) >= 2 and parts[0][1] == ":":
        return ()
    if any(not part or part.startswith(".") or part.casefold() == "__macosx" for part in parts):
        return ()
    return parts


def _display_name(name: str) -> str:
    return "".join("�" if category(char) in {"Cc", "Cf"} else char for char in name)


@contextmanager
def _zip(path: Path) -> Iterator[zipfile.ZipFile]:
    # zipfile 只读取中央目录。这里单独转换读取目录时的诊断，避免暴露本机路径。
    try:
        archive = zipfile.ZipFile(path)
    except NotImplementedError:
        raise _unsupported_compression() from None
    except (OSError, ValueError, EOFError, zipfile.BadZipFile, zipfile.LargeZipFile):
        raise _bad_archive() from None
    with archive:
        yield archive


def _zip_files(archive: zipfile.ZipFile) -> Iterator[tuple[int, zipfile.ZipInfo, tuple[str, ...]]]:
    for entry_id, entry in enumerate(archive.infolist()):
        check_cancelled()
        if parts := _entry_parts(entry):
            yield entry_id, entry, parts


def list_archive(path: Path) -> list[ArchiveEntry]:
    """只读取 ZIP 目录或返回单文件压缩包的候选项。"""
    check_cancelled()
    if _format(path) != "zip":
        return [{"id": 0, "name": _display_name(path.stem), "sizeBytes": None}]

    results: list[ArchiveEntry] = []
    nested = False
    with _zip(path) as archive:
        for entry_id, entry, parts in _zip_files(archive):
            suffix = Path(parts[-1]).suffix.lower()
            if suffix == ".dem":
                results.append(
                    {
                        "id": entry_id,
                        "name": _display_name("/".join(parts)),
                        "sizeBytes": entry.file_size,
                    }
                )
            elif suffix in _NESTED_SUFFIXES:
                nested = True
    if not results:
        message = "不支持压缩包里套压缩包，请先解开外层" if nested else "压缩包里没有 .dem 文件"
        raise RecordError("DEMO_ARCHIVE_EMPTY", message)
    return results


def _unsupported_compression() -> RecordError:
    return RecordError(
        "DEMO_ARCHIVE_UNSUPPORTED",
        "这个压缩包的压缩方式暂不支持，请先解压后再拖入 .dem",
    )


def _open_entry(archive: zipfile.ZipFile, entry: zipfile.ZipInfo) -> BinaryIO:
    if entry.flag_bits & 0x41:
        raise RecordError("DEMO_ARCHIVE_PASSWORD", "压缩包有密码，暂不支持")
    # ZipExtFile 默认按声明大小截断。多读一字节才能发现声明比实际小的条目。
    bounded_entry = copy(entry)
    bounded_entry.file_size += 1
    try:
        with catch_warnings():
            filterwarnings("error", message="Overlapped entries:.*")
            return archive.open(bounded_entry)
    except NotImplementedError:
        raise _unsupported_compression() from None
    except (RuntimeError, OSError, ValueError, EOFError, zipfile.BadZipFile, UserWarning):
        raise _bad_archive() from None


def _no_space(needed: int) -> RecordError:
    return RecordError(
        "OUTPUT_WRITE_FAILED", f"磁盘空间不足，解压需要约 {needed / 1_000_000_000:.2f} GB"
    )


def _check_space(directory: Path, size: int) -> None:
    needed = size + _FREE_MARGIN
    try:
        free = disk_usage(directory).free
    except OSError:
        raise RecordError("OUTPUT_WRITE_FAILED", "无法查询解压缓存的磁盘空间") from None
    if free < needed:
        raise _no_space(needed)


def _too_large() -> RecordError:
    return RecordError("DEMO_ARCHIVE_TOO_LARGE", "解压后的单个 .dem 超过 4 GB")


def _stream_to_cache(
    source: BinaryIO,
    output: Path,
    created: list[Path],
    *,
    declared: int | None,
    update: Callable[[int], None],
) -> None:
    total = 0
    next_space_check = 0
    with output.open("xb") as target:
        created.append(output)
        while True:
            check_cancelled()
            # 归档读取的异常可以来自不同的 zipfile 支持的解码器。
            try:
                chunk = source.read(_CHUNK_SIZE)
            except Exception:
                raise _bad_archive() from None
            if not chunk:
                break
            total += len(chunk)
            if declared is not None and total > declared:
                raise _bad_archive()
            if total > _DEMO_LIMIT:
                raise _too_large()
            if declared is None and total >= next_space_check:
                _check_space(output.parent, _SPACE_INTERVAL)
                next_space_check = total + _SPACE_INTERVAL
            target.write(chunk)
            update(total)
    check_cancelled()
    if declared is not None and total != declared:
        raise _bad_archive()


def _extract_zip(
    path: Path,
    entry_id: int,
    demo: Path,
    created: list[Path],
    progress: Callable[[int], None],
) -> tuple[str, float | None]:
    with _zip(path) as archive:
        entries = archive.infolist()
        if entry_id >= len(entries):
            raise RecordError("DEMO_ARCHIVE_SELECTION", "压缩包内容已改变，请重新选择 Demo")
        entry = entries[entry_id]
        parts = _entry_parts(entry)
        if not parts or not parts[-1].lower().endswith(".dem"):
            raise RecordError("DEMO_ARCHIVE_SELECTION", "压缩包内容已改变，请重新选择 Demo")
        if entry.file_size > _DEMO_LIMIT:
            raise _too_large()
        info = next(
            (
                candidate
                for _, candidate, name in _zip_files(archive)
                if name[:-1] == parts[:-1]
                and name[-1].casefold() == f"{parts[-1]}.info".casefold()
                and candidate.file_size <= _INFO_LIMIT
            ),
            None,
        )
        with _open_entry(archive, entry) as source:
            _check_space(demo.parent, entry.file_size + (info.file_size if info else 0))
            _stream_to_cache(
                source,
                demo,
                created,
                declared=entry.file_size,
                update=lambda total: progress(min(99, 100 * total // max(1, entry.file_size))),
            )
        if info is not None:
            with _open_entry(archive, info) as source:
                _stream_to_cache(
                    source,
                    demo.with_suffix(".dem.info"),
                    created,
                    declared=info.file_size,
                    update=lambda _: None,
                )
        try:
            timestamp = datetime(*entry.date_time).timestamp()
        except (OSError, OverflowError, ValueError):
            timestamp = None
        return _display_name(parts[-1]), timestamp


def _extract_single(
    path: Path,
    kind: Literal["gz", "bz2"],
    demo: Path,
    created: list[Path],
    progress: Callable[[int], None],
) -> int | None:
    _check_space(demo.parent, 0)
    size = max(1, path.stat().st_size)
    with path.open("rb") as compressed:
        timestamp = None
        if kind == "gz":
            # gzip 的 mtime 是头部第 4 至 7 字节；多成员时采用第一个头部。
            header = compressed.read(10)
            if header.startswith(b"\x1f\x8b") and len(header) == 10:
                timestamp = int.from_bytes(header[4:8], "little") or None
            compressed.seek(0)
        stream = gzip.GzipFile(fileobj=compressed) if kind == "gz" else bz2.BZ2File(compressed)
        with stream:
            _stream_to_cache(
                stream,
                demo,
                created,
                declared=None,
                update=lambda _: progress(min(99, 100 * compressed.tell() // size)),
            )
    return timestamp


def extract_archive(
    path: Path, entry_id: int, directory: Path, progress: Callable[[int], None]
) -> str:
    """将选定的 Demo 写入宿主专为本次导入创建的空目录。"""
    kind = _format(path)
    check_cancelled()
    if type(entry_id) is not int or entry_id < 0 or (kind != "zip" and entry_id != 0):
        raise RecordError("DEMO_ARCHIVE_SELECTION", "请选择压缩包里的一个 Demo")
    demo = directory / "demo.dem"
    created: list[Path] = []
    complete = False
    previous = -1

    def notify(percent: int) -> None:
        nonlocal previous
        if percent > previous:
            progress(percent)
            previous = percent

    notify(0)
    try:
        if kind == "zip":
            name, timestamp = _extract_zip(path, entry_id, demo, created, notify)
        else:
            timestamp = _extract_single(path, kind, demo, created, notify)
            name = _display_name(path.stem)
        with demo.open("rb") as extracted:
            if not has_cs2_demo_header(extracted):
                raise RecordError("DEMO_ARCHIVE_INVALID_DEMO", "压缩包里的文件不是 CS2 demo")
        if timestamp is None:
            timestamp = path.stat().st_mtime
        os.utime(demo, (timestamp, timestamp))
        check_cancelled()
        notify(100)
        complete = True
        return name
    except OSError as error:
        if error.errno == errno.ENOSPC or getattr(error, "winerror", None) == 112:
            raise _no_space(_FREE_MARGIN + _CHUNK_SIZE) from None
        raise RecordError("OUTPUT_WRITE_FAILED", "无法读取压缩包或写入解压缓存") from None
    finally:
        if not complete:
            for file in created:
                with suppress(OSError):
                    file.unlink(missing_ok=True)
