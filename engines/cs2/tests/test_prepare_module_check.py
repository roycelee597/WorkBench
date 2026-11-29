import json
import runpy
from pathlib import Path

import pytest


def test_development_fixture_isolates_application_identity_and_data(tmp_path):
    script = Path(__file__).resolve().parents[1] / "scripts/prepare_module_check.py"
    prepare = runpy.run_path(str(script))["prepare"]
    with pytest.raises(ValueError, match="后缀"):
        prepare(tmp_path, "../escape")

    config = prepare(tmp_path, "test01")
    value = json.loads(config.read_text(encoding="utf-8"))
    assert value["identifier"] == "com.royce.workbench.cs2-check-test01"
    assert Path(value["app"]["appDirectoriesOverride"]) == config.parent / "app"
    assert not list((config.parent / "app").iterdir())
    assert value["app"]["windows"][0]["devtools"] is True
    with pytest.raises(FileExistsError):
        prepare(tmp_path, "test01")
