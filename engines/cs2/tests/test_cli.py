import json
import subprocess
import sys
from pathlib import Path

import pytest

from cs2_engine import __main__ as cli
from cs2_engine import batch
from cs2_engine.models import AliveState, Demo, Kill, Player, Round
from cs2_engine.parser import DemoParseError

PLAYER_ID = "00000000000000001"
OPPONENT_ID = "00000000000000002"


def make_task(directory: Path, **fields: object) -> Path:
    task_file = directory / "task.json"
    task_file.write_text(
        json.dumps(
            {
                "schema_version": 1,
                "mode": "inspect",
                "demo_path": "回放.dem",
                "work_dir": "预览",
                **fields,
            }
        ),
        encoding="utf-8-sig",
    )
    return task_file


def messages(capsys: pytest.CaptureFixture[str]) -> list[dict]:
    output = capsys.readouterr()
    assert not output.err
    return [json.loads(line) for line in output.out.splitlines()]


@pytest.fixture
def synthetic_demo(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Demo:
    demo = Demo(
        64,
        (Player(PLAYER_ID, "目标玩家"), Player(OPPONENT_ID, "对手")),
        (
            Round(
                1,
                100,
                500,
                2,
                (Kill(250, PLAYER_ID, OPPONENT_ID, 2, 3, "knife"),),
                alive_states=(
                    AliveState(100, {2: frozenset({PLAYER_ID}), 3: frozenset({OPPONENT_ID})}),
                ),
            ),
        ),
    )

    def parse(path: Path) -> Demo:
        assert path == tmp_path / "回放.dem"
        return demo

    monkeypatch.setattr(cli, "parse_demo", parse)
    return demo


def test_list_players_without_selecting_player(tmp_path, capsys, synthetic_demo):
    task = make_task(tmp_path)

    assert cli.main(["run", "--task", str(task)]) == 0

    parse_start, parse_complete, result = messages(capsys)
    assert parse_start["stage"] == parse_complete["stage"] == "parse"
    assert result == {
        "type": "result",
        "inspect": {
            "players": [
                {"steamid64": PLAYER_ID, "name": "目标玩家"},
                {"steamid64": OPPONENT_ID, "name": "对手"},
            ],
            "highlights": [],
        },
    }
    parsed = json.loads((tmp_path / "预览" / "parsed.json").read_text(encoding="utf-8"))
    assert parsed["rounds"][0]["alive_states"][0]["players_by_team"]["2"] == [PLAYER_ID]


def test_selected_player_and_overrides_write_preview(tmp_path, capsys, synthetic_demo):
    task = make_task(
        tmp_path,
        player={"steamid64": PLAYER_ID},
        highlights=["knife"],
        rules={"pre_s": 1, "post_s": 0.5},
        victim_pov=True,
    )

    assert cli.main(["run", "--task", str(task)]) == 0

    *progress, result = messages(capsys)
    assert [item["stage"] for item in progress] == ["parse", "parse", "score", "score"]
    preview = result["inspect"]["highlights"][0]
    assert (preview["round"], preview["start_tick"], preview["end_tick"]) == (1, 186, 282)
    assert preview["victim_povs"][0]["steamid64"] == OPPONENT_ID
    assert (
        json.loads((tmp_path / "预览" / "highlights.json").read_text(encoding="utf-8"))
        == result["inspect"]
    )


def _cli_args(directory: Path, command: str, *content_flags: str) -> list[str]:
    args = [command, "--demo", str(directory / "回放.dem"), "--player", "目标玩家", *content_flags]
    if command == "record-batch":
        for flag, filename in (
            ("--output-dir", "output"),
            ("--cs2-path", "cs2.exe"),
            ("--hlae-path", "hlae.exe"),
            ("--ffmpeg-path", "ffmpeg.exe"),
        ):
            args.extend((flag, str(directory / filename)))
    return args


@pytest.mark.parametrize("batch_selection", [("--all",), ("--select", "1")])
def test_inspect_list_and_record_agree_on_content_selection(
    monkeypatch, tmp_path, capsys, synthetic_demo, batch_selection
):
    flags = ("--no-highlights", "--all-snipers", "--all-kills")
    assert cli.main(_cli_args(tmp_path, "inspect", *flags)) == 0
    (clip,) = messages(capsys)[-1]["inspect"]["highlights"]
    assert (clip["id"], clip["types"]) == (1, ["kill"])
    assert cli.main(_cli_args(tmp_path, "list-highlights", *flags)) == 0
    assert "1\t1\tkill" in capsys.readouterr().out

    def record(_task, clips, *_args, **_options):
        player, victim = clips
        assert (player.segment.index, player.kind, player.filename) == (
            1,
            "kill",
            "001-r01-击杀.mp4",
        )
        assert victim.segment.index == 1 and victim.perspective == "victim"
        return {"output_dir": str(tmp_path / "output"), "compilations": {"player": {}}}

    monkeypatch.setattr(batch, "record_batch", record)
    assert cli.main([*_cli_args(tmp_path, "record-batch", *flags), *batch_selection]) == 0
    assert messages(capsys)[-1]["type"] == "done"


@pytest.mark.parametrize("command", ["inspect", "list-highlights", "record-batch"])
def test_cli_rejects_no_recording_content_before_parsing(tmp_path, capsys, command):
    args = _cli_args(tmp_path, command, "--no-highlights")
    if command == "record-batch":
        args.append("--all")
    assert cli.main(args) == 1
    (failure,) = messages(capsys)
    assert failure["code"] == "INVALID_TASK"
    assert "请至少选择一种录制内容" in failure["message"]


@pytest.mark.parametrize(
    "fields",
    [
        {"schema_version": True},
        {"mode": "record"},
        {"demo_path": "回放.zip"},
        {"player": {"steamid64": 1}},
        {"highlights": [[]]},
        {"victim_pov": "false"},
        {"rules": {"pre_s": -1}},
        {"recording_content": {"highlights": False}},
        {"recording_content": {"kills": 1}},
    ],
)
def test_rejects_invalid_tasks_without_creating_preview(tmp_path, capsys, fields):
    task = make_task(tmp_path, **fields)

    assert cli.main(["run", "--task", str(task)]) == 1

    (error,) = messages(capsys)
    assert error["type"] == "error"
    assert error["code"] == "INVALID_TASK"
    assert str(tmp_path) not in error["message"]
    assert not (tmp_path / "预览").exists()


def test_missing_player_preserves_existing_preview(tmp_path, capsys, synthetic_demo):
    task = make_task(tmp_path, player={"steamid64": "00000000000000003"})
    work_dir = tmp_path / "预览"
    work_dir.mkdir()
    for filename in ("parsed.json", "highlights.json"):
        (work_dir / filename).write_text("{}", encoding="utf-8")

    assert cli.main(["run", "--task", str(task)]) == 1

    assert messages(capsys)[-1]["code"] == "PLAYER_NOT_FOUND"
    for filename in ("parsed.json", "highlights.json"):
        assert (work_dir / filename).read_text(encoding="utf-8") == "{}"


def test_output_write_failure_gets_structured_error(tmp_path, capsys, synthetic_demo):
    task = make_task(tmp_path)
    (tmp_path / "预览").write_text("文件占用了工作目录路径", encoding="utf-8")

    assert cli.main(["run", "--task", str(task)]) == 1

    assert messages(capsys)[-1]["code"] == "OUTPUT_WRITE_FAILED"


def test_subprocess_keeps_parse_failures_on_json_protocol(tmp_path):
    task = make_task(tmp_path)
    (tmp_path / "回放.dem").write_bytes(b"invalid source 2 demo")

    completed = subprocess.run(
        [sys.executable, "-m", "cs2_engine", "run", "--task", str(task)],
        capture_output=True,
        text=True,
        check=False,
    )

    assert completed.returncode == 1
    assert not completed.stderr
    error = json.loads(completed.stdout.splitlines()[-1])
    assert error["type"] == "error"
    assert error["code"] == "DEMO_PARSE_FAILED"
    assert str(tmp_path) not in error["message"]


def test_demo_parse_error_is_reported(monkeypatch, tmp_path, capsys):
    def fail(_path):
        raise DemoParseError("无法解析 demo。")

    monkeypatch.setattr(cli, "parse_demo", fail)

    assert cli.main(["run", "--task", str(make_task(tmp_path))]) == 1
    assert messages(capsys)[-1]["code"] == "DEMO_PARSE_FAILED"


def test_unexpected_scoring_error_preserves_json_protocol(
    monkeypatch, tmp_path, capsys, synthetic_demo
):
    def fail(*_args, **_kwargs):
        raise RuntimeError("合成评分异常")

    monkeypatch.setattr(cli, "score_demo", fail)
    task = make_task(tmp_path, player={"steamid64": PLAYER_ID})

    assert cli.main(["run", "--task", str(task)]) != 0

    output = capsys.readouterr()
    emitted = [json.loads(line) for line in output.out.splitlines()]
    assert emitted[-1] == {
        "type": "error",
        "code": "INTERNAL_ERROR",
        "message": "引擎内部错误，请查看日志",
    }
    assert "Traceback (most recent call last):" in output.err
    assert "RuntimeError: 合成评分异常" in output.err
