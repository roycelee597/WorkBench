"""为 CS2 模块开发验收创建单独的 Tauri 标识和数据目录。"""

import argparse
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]


def prepare(base: Path, suffix: str) -> Path:
    if not re.fullmatch(r"[a-z0-9]{3,16}", suffix):
        raise ValueError("后缀须为 3 至 16 位小写字母或数字")
    root = base.resolve() / f"cs2-module-check-{suffix}"
    data = root / "app"
    root.mkdir(parents=True, exist_ok=False)
    data.mkdir()
    config = {
        "productName": f"WorkBench-CS2-{suffix}",
        "identifier": f"com.royce.workbench.cs2-check-{suffix}",
        "app": {
            "appDirectoriesOverride": str(data),
            "windows": [
                {
                    "label": "main",
                    "title": f"WorkBench CS2 验收（{suffix}）",
                    "width": 1200,
                    "height": 800,
                    "devtools": True,
                },
            ],
        },
    }
    output = root / "tauri.json"
    output.write_text(json.dumps(config, ensure_ascii=False), encoding="utf-8")
    return output


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("suffix", help="隔离实例后缀，只允许小写字母和数字")
    suffix = parser.parse_args().suffix
    try:
        config = prepare(ROOT / "dist", suffix)
    except ValueError as error:
        parser.error(str(error))
    except FileExistsError:
        parser.error("隔离目录已存在，请更换后缀")
    sys.stdout.reconfigure(encoding="utf-8")
    print(f"已准备隔离配置 {config.relative_to(ROOT).as_posix()}")


if __name__ == "__main__":
    main()
