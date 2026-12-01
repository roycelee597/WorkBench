import shutil
from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from pathlib import Path

_cancel_file: ContextVar[Path | None] = ContextVar("cancel_file", default=None)


@contextmanager
def module_cancellation(path: Path | None) -> Iterator[None]:
    token = _cancel_file.set(path)
    try:
        yield
    finally:
        _cancel_file.reset(token)


def check_cancelled() -> None:
    """在任务检查点复用 Ctrl+C 的进程清理和汇总路径。"""
    path = _cancel_file.get()
    if path is not None and path.is_file():
        raise KeyboardInterrupt


def native_host_task() -> bool:
    return _cancel_file.get() is not None


def copy_file(source: Path, target: Path) -> None:
    if _cancel_file.get() is None:
        shutil.copyfile(source, target)
        return
    with source.open("rb") as source_file, target.open("wb") as target_file:
        while data := source_file.read(4 * 1024**2):
            check_cancelled()
            target_file.write(data)
    check_cancelled()
