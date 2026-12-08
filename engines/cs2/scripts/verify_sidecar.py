"""用合成输入验证打包后的 CS2 宿主协议。"""

import json
import os
import re
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import uuid4
from zipfile import ZIP_DEFLATED, ZipFile

ENGINE = Path(__file__).resolve().parents[1] / "dist/cs2-engine.exe"


def request(
    directory: Path,
    env: dict[str, str],
    cancel_file: Path,
    operation: dict,
    paths: list[Path],
    *,
    archive_directory: Path | None = None,
) -> tuple[int, list[dict]]:
    payload = {
        "input": operation,
        "paths": [str(path) for path in paths],
        "execPaths": [],
        "cancelFile": str(cancel_file),
    }
    if archive_directory is not None:
        payload["archiveDirectory"] = str(archive_directory)
    process = subprocess.run(
        [ENGINE],
        cwd=directory,
        env=env,
        input=json.dumps(payload).encode() + b"\n",
        capture_output=True,
        check=False,
        timeout=90,
    )
    try:
        events = [json.loads(line) for line in process.stdout.splitlines()]
        if not events or any(not isinstance(event, dict) for event in events):
            raise ValueError
    except ValueError as error:
        raise SystemExit("打包引擎未返回有效的 JSON 行") from error
    return process.returncode, events


def main() -> None:
    # PyInstaller 会在宿主的临时目录下再展开多层依赖，缩短合成路径以免超出 Windows 路径限制。
    with TemporaryDirectory(prefix="cs2-") as temporary:
        directory = Path(temporary).resolve(strict=True)
        # 复刻正式版宿主的工作目录和临时目录，所有文件都留在合成目录中。
        module = directory / "com.royce.workbench" / "modules" / "com.royce.workbench.cs2"
        data = module / "data"
        data.mkdir(parents=True)
        scratch = module / "cache" / uuid4().hex
        scratch.mkdir(parents=True)
        env = {
            "SystemRoot": os.environ["SystemRoot"],
            "LOCALAPPDATA": str(directory),
            "TEMP": str(scratch),
            "TMP": str(scratch),
        }
        cancel_file = scratch / "cancel"

        # 合成占位文件只用于格式和路径检查，没有执行。
        ffmpeg = directory / "ffmpeg.exe"
        ffmpeg.touch()
        ffmpeg.with_name("ffprobe.exe").touch()
        demo = directory / "g123-fixture.dem"
        demo.write_bytes(b"synthetic")
        status, events = request(
            data, env, cancel_file, {"operation": "validate_tool", "tool": "ffmpeg"}, [ffmpeg]
        )
        if status != 0 or events != [{"type": "result", "tool": {"kind": "ffmpeg", "valid": True}}]:
            raise SystemExit("打包引擎未通过路径检查")
        status, events = request(data, env, cancel_file, {"operation": "demo_metadata"}, [demo])
        metadata = events[-1].get("metadata", {})
        if status != 0 or metadata.get("platform") != "5E" or metadata.get("timeSource") != "file":
            raise SystemExit("打包引擎未通过 Demo 信息检查")
        status, events = request(data, env, cancel_file, {"operation": "inspect"}, [demo])
        # 占位文件没有真实对局，预期接受请求并进入解析后返回格式错误。
        if (
            status == 0
            or events[0].get("stage") != "parse"
            or events[-1].get("type") != "error"
            or events[-1].get("code") != "DEMO_PARSE_FAILED"
        ):
            raise SystemExit("打包引擎未按预期读取解析请求")

        status, events = request(data, env, cancel_file, {"operation": "unknown"}, [])
        error = events[-1]
        if status == 0 or error.get("type") != "error" or error.get("code") != "INVALID_TASK":
            raise SystemExit("打包引擎未按 JSON 协议返回错误")

        archive = directory / "g123-fixture.zip"
        imported = module / "cache" / "demo-imports" / uuid4().hex
        imported.mkdir(parents=True)
        # 打包检查只用传输头，避免把随机字节当作原生解析器的消息长度。
        contents = b"PBDEMS2\0" + bytes(8)
        with ZipFile(archive, "w", ZIP_DEFLATED) as fixture:
            fixture.writestr("nested/fixture.dem", contents)
        status, events = request(data, env, cancel_file, {"operation": "archive_list"}, [archive])
        if status != 0 or events[-1].get("archiveEntries") != [
            {"id": 0, "name": "nested/fixture.dem", "sizeBytes": len(contents)}
        ]:
            raise SystemExit("打包引擎未返回合成压缩包的目录")
        status, events = request(
            data,
            env,
            cancel_file,
            {"operation": "archive_extract", "entryId": 0},
            [archive],
            archive_directory=imported,
        )
        metadata = events[-1].get("archiveExtract", {}).get("metadata", {})
        if (
            status != 0
            or metadata.get("platform") != "5E"
            or metadata.get("timeSource") != "archive"
        ):
            last = events[-1]
            code = last.get("code")
            reason = (
                code
                if isinstance(code, str) and re.fullmatch(r"[A-Z_0-9]+", code)
                else ("METADATA_MISMATCH" if status == 0 else "ENGINE_EXITED")
            )
            raise SystemExit(
                f"打包引擎未在正式安装布局的合成缓存中解压 Demo（{reason}，退出码 {status}）"
            )
        extracted = imported / "demo.dem"
        status, events = request(
            data,
            env,
            cancel_file,
            {"operation": "demo_metadata"},
            [extracted],
            archive_directory=imported,
        )
        if (
            status != 0
            or events[-1].get("metadata") != metadata
            or extracted.read_bytes() != contents
        ):
            raise SystemExit("打包引擎未复用已导入的 Demo 元数据")
    sys.stdout.reconfigure(encoding="utf-8")
    print("CS2 打包引擎宿主协议检查通过")


if __name__ == "__main__":
    main()
