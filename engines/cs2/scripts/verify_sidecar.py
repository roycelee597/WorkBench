"""用合成输入验证打包后的 CS2 宿主协议。"""

import json
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

ENGINE = Path(__file__).resolve().parents[1] / "dist/cs2-engine.exe"


def request(directory: Path, operation: dict, paths: list[str]) -> tuple[int, dict]:
    process = subprocess.run(
        [ENGINE],
        cwd=directory,
        input=json.dumps({"input": operation, "paths": paths, "execPaths": []}).encode() + b"\n",
        capture_output=True,
        check=False,
        timeout=90,
    )
    try:
        (line,) = process.stdout.splitlines()
        result = json.loads(line)
    except ValueError as error:
        raise SystemExit("打包引擎未返回一行有效的 JSON") from error
    return process.returncode, result


def main() -> None:
    with TemporaryDirectory(prefix="workbench-cs2-fixture-") as temporary:
        directory = Path(temporary)
        # 合成占位文件只用于格式和路径检查，没有执行。
        ffmpeg = directory / "ffmpeg.exe"
        ffmpeg.touch()
        ffmpeg.with_name("ffprobe.exe").touch()
        status, success = request(
            directory, {"operation": "validate_tool", "tool": "ffmpeg"}, [str(ffmpeg)]
        )
        if status != 0 or success != {"type": "result", "tool": {"kind": "ffmpeg", "valid": True}}:
            raise SystemExit("打包引擎未通过路径检查")
        status, failure = request(directory, {"operation": "unknown"}, [])
        if status == 0 or failure.get("type") != "error" or failure.get("code") != "INVALID_TASK":
            raise SystemExit("打包引擎未按 JSON 协议返回错误")
    sys.stdout.reconfigure(encoding="utf-8")
    print("CS2 打包引擎宿主协议检查通过")


if __name__ == "__main__":
    main()
