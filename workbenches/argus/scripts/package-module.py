"""为 WorkBench 打包独立的系统监控模块。"""

import argparse
import hashlib
import json
import sys
from pathlib import Path
from tempfile import NamedTemporaryFile
from zipfile import ZIP_DEFLATED, ZipFile

MODULE = Path(__file__).resolve().parents[1]
ROOT = MODULE.parents[1]


def package(engine: Path, frontend: Path, output: Path) -> None:
    manifest = json.loads((MODULE / "manifest.json").read_text(encoding="utf-8"))
    if not (frontend / manifest["entry"].removeprefix("ui/")).is_file():
        raise SystemExit("系统监控模块前端尚未构建")
    executable = engine.read_bytes()
    if not executable.startswith(b"MZ"):
        raise SystemExit("系统监控引擎不是 Windows 可执行文件")
    manifest["engine"]["sha256"] = hashlib.sha256(executable).hexdigest()
    output.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile(dir=output.parent, delete=False) as scratch:
        temporary = Path(scratch.name)
    try:
        with ZipFile(temporary, "w", compression=ZIP_DEFLATED) as archive:
            archive.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False))
            archive.writestr(manifest["engine"]["path"], executable)
            for path in sorted(frontend.rglob("*")):
                if path.is_file():
                    archive.write(path, f"ui/{path.relative_to(frontend).as_posix()}")
        temporary.replace(output)
    finally:
        temporary.unlink(missing_ok=True)


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--engine", type=Path, default=ROOT / "engines/argus/target/release/argus-engine.exe"
    )
    parser.add_argument("--frontend", type=Path, default=MODULE / "dist")
    parser.add_argument(
        "--output", type=Path, default=ROOT / "apps/desktop/src-tauri/bundled/argus.wbpkg"
    )
    args = parser.parse_args()
    package(args.engine, args.frontend, args.output)
    print(f"已打包系统监控模块（{args.output.name}，{args.output.stat().st_size} 字节）")
