import json
import shutil
import subprocess
from pathlib import Path

import pytest

from cs2_engine.batch_capture import _write_batch_config
from cs2_engine.record_task import RecordTask, Segment
from cs2_engine.recording_commands import (
    CAPTURE_READY_MARKER,
    CaptureCrosshairs,
    write_capture_config,
)
from cs2_engine.recording_crosshair import CROSSHAIR_SCRIPT, CROSSHAIR_SETUP

_PLAYER = "00000000000000001"
_VICTIM = "00000000000000002"
_NODE = shutil.which("node")


def _generate(tmp_path, method, *, victim=False):
    profile = tmp_path / "profile"
    demo = Path("synthetic demo.dem")
    capture = tmp_path / "frames"
    player = _VICTIM if victim else _PLAYER
    death = 352 if victim else None
    if method == "batch":
        task = RecordTask(
            demo,
            tmp_path / "work",
            tmp_path / "output",
            Path("cs2.exe"),
            Path("HLAE.exe"),
            Path("ffmpeg.exe"),
            player,
            Segment(1, 320, 384, 1),
            "auto",
            death_tick=death,
        )
        _write_batch_config(profile, demo, [task], [capture], [CaptureCrosshairs()])
        script = profile / "cfg/workbench_p3.js"
    else:
        write_capture_config(
            profile,
            demo,
            capture,
            player,
            320,
            384,
            method=method,
            native_prefix="wbp2_fixture",
            crosshairs=CaptureCrosshairs(),
            death_tick=death,
        )
        script = profile / "cfg/workbench_p2.js"
    return profile / "cfg/workbench_p2.cfg", script


@pytest.mark.parametrize("method", ["hlae", "startmovie", "batch"])
def test_demo_camera_bootstrap_command_snapshot(tmp_path, method):
    config, script = _generate(tmp_path, method)
    assert config.read_text(encoding="ascii").splitlines() == [
        'mirv_script_load "mirv_script_spec_lock.js"',
        f'mirv_script_load "{script.as_posix()}"',
        "demo_ui_mode 0",
        "cl_demo_predict 0",
        "cl_obs_interp_enable 0",
        CROSSHAIR_SETUP.strip(),
        'playdemo "synthetic demo.dem"',
    ]


# 只模拟 HLAE 使用的接口。索引、控制器、Pawn 和眼睛角度均为合成值。
_HLAE_STUB = """
let now = 0;
let demoTick = 0;
let observedHandle = 109;
let selectedHealth = 100;
let invalidAngles = false;
const trace = [];
const markers = [];
Date.now = () => now;

function controller(steamid, handle) {
    return {
        isPlayerController: () => true,
        getSteamId: () => steamid,
        getPlayerPawnHandle: () => handle,
    };
}
function pawn(offset) {
    return {
        isPlayerPawn: () => true,
        getHealth: () => selectedHealth,
        getRenderEyeAngles: () => [4, invalidAngles ? NaN : demoTick % 360 + offset, 6],
    };
}
const entities = new Map([
    [7, controller(1n, 107)],
    [8, controller(2n, 108)],
    [101, {
        isPlayerPawn: () => true,
        getObserverMode: () => 2,
        getObserverTargetHandle: () => observedHandle,
    }],
    [107, pawn(0)],
    [108, pawn(10)],
    [109, pawn(20)],
]);
const callbacks = {};
const mirv = {
    events: {
        clientFrameStageNotify: { on: (_id, callback) => callbacks.frame = callback },
        cViewRenderSetupView: { on: (_id, callback) => callbacks.view = callback },
    },
    getEntityFromIndex: index => entities.get(index),
    getEntityFromSplitScreenPlayer: () => controller(0n, 101),
    isHandleValid: index => index > 0,
    getHandleEntryIndex: index => index,
    getDemoTick: () => demoTick,
    isPlayingDemo: () => true,
    isDemoPaused: () => false,
    exec(command) {
        const match = command.match(/^mirv_script_spec_lock ([0-9]+); spec_mode 1$/);
        if (match && scenario !== "wrong-target") {
            observedHandle = (scenario === "documented-userid" ? 99 : 100) + Number(match[1]);
        }
        trace.push(command);
    },
};
class AdvancedfxCampath {
    save(path) { markers.push(path.replaceAll("\\\\", "/").split("/").at(-1)); return true; }
}
class AdvancedfxPath {
    isFile() { return scenario === "backward-seek"; }
}
function frame(tick) {
    demoTick = tick;
    callbacks.frame({ isBefore: false, curStage: 12 });
    return callbacks.view({
        gameView: { x: 10, y: 20, z: 30, rX: 0, rY: 0, rZ: 0, fov: 90 },
    });
}
"""


def _run_camera_script(script, scenario, sequence):
    # 镜头用例只模拟准星阶段，准星脚本有单独的回调测试。
    script = script.replace(
        CROSSHAIR_SCRIPT,
        "\nlet crosshairApplications = 0;\n"
        "function applyCrosshair() {\n"
        "    crosshairApplications++;\n"
        '    return { source: "default", get done() {\n'
        '        return scenario !== "crosshair-pending" || demoTick > 320;\n'
        "    } };\n"
        "}\n",
        1,
    )
    result = subprocess.run(
        [_NODE, "-"],
        input=f"const scenario = {json.dumps(scenario)};\n" + _HLAE_STUB + script + sequence,
        encoding="utf-8",
        capture_output=True,
        check=True,
        timeout=10,
    )
    return json.loads(result.stdout)


@pytest.mark.skipif(_NODE is None, reason="此环境没有 Node.js")
@pytest.mark.parametrize(
    ("method", "scenario", "victim", "accepted"),
    [
        ("hlae", "ok", False, True),
        ("hlae", "documented-userid", False, True),
        ("startmovie", "ok", False, True),
        ("batch", "victim", True, True),
        ("hlae", "wrong-target", False, False),
        ("startmovie", "invalid-angles", False, False),
        ("batch", "switch-during-recording", False, False),
        ("hlae", "player-died", False, True),
    ],
)
def test_camera_callbacks_keep_native_pov_and_validate_target(
    tmp_path, method, scenario, victim, accepted
):
    _, script = _generate(tmp_path, method, victim=victim)
    data = _run_camera_script(
        script.read_text(encoding="ascii"),
        scenario,
        """
frame(96);
frame(192);
frame(200);
frame(201);
const first = frame(320);
const next = frame(321);
if (scenario === "invalid-angles") invalidAngles = true;
if (scenario === "switch-during-recording" || scenario === "victim" ||
    scenario === "player-died") observedHandle = 109;
if (scenario === "player-died") selectedHealth = 0;
const later = frame(352);
frame(353);
frame(384);
now = 2000;
frame(385);
console.log(JSON.stringify({ trace, markers, first, next, later }));
""",
    )
    sequence = [
        command
        for command in data["trace"]
        if command.startswith(
            ("demo_gototick", "mirv_script_spec_lock", "mirv_streams record start")
        )
        or command == "startmovie wbp2_fixture"
    ]
    entity = 8 if victim else 7
    commands = ["demo_gototick 192", f"mirv_script_spec_lock {entity + 1}; spec_mode 1"]
    if scenario != "documented-userid":
        commands.append(f"mirv_script_spec_lock {entity}; spec_mode 1")
    if method == "batch":
        commands.insert(0, "mirv_script_spec_lock 0; demo_resume")
    assert sequence[: len(commands)] == commands
    if scenario == "wrong-target":
        assert sequence == commands
        assert data["markers"] == []
        assert "first" not in data
        return

    start = "startmovie wbp2_fixture" if method == "startmovie" else "mirv_streams record start"
    assert sequence[len(commands) : len(commands) + 2] == ["mirv_script_spec_lock 0", start]
    # 只替换镜头旋转，位置和视野继续由原生第一人称控制。
    assert data["first"] == {"rX": 4, "rY": 330 if victim else 320, "rZ": 6}
    assert data["next"]["rY"] == (331 if victim else 321)
    if scenario in {"victim", "player-died"}:
        assert data["later"] == {
            "x": 10,
            "y": 20,
            "z": 30,
            "rX": 4,
            "rY": 331 if victim else 321,
            "rZ": 6,
            "fov": 90,
        }
    elif not accepted:
        assert "later" not in data

    marker = (
        ("0.ready-default" if accepted else "0.skip")
        if method == "batch"
        else f"{CAPTURE_READY_MARKER}.default"
    )
    assert data["markers"] == ([marker] if accepted or method == "batch" else [])


@pytest.mark.skipif(_NODE is None, reason="此环境没有 Node.js")
def test_batch_waits_for_backward_seek_before_locking_next_victim(tmp_path):
    _, script = _generate(tmp_path, "batch")
    settings, body = script.read_text(encoding="ascii").split("\n", 1)
    options = json.loads(settings.removeprefix("const options = ").rstrip(";"))
    options["clips"].append(
        {**options["clips"][0], "target": _VICTIM, "start": 420, "end": 484, "death": 452}
    )
    data = _run_camera_script(
        f"const options = {json.dumps(options)};\n{body}",
        "backward-seek",
        """
frame(96);
frame(192);
frame(200);
frame(201);
frame(320);
frame(384);
now = 2000;
frame(385);
frame(385);
frame(386);
const beforeLanding = trace.at(-1);
frame(292);
const onLanding = trace.includes("mirv_script_spec_lock 9; spec_mode 1");
frame(300);
frame(301);
const victim = frame(420);
console.log(JSON.stringify({ beforeLanding, onLanding, victim, crosshairApplications }));
""",
    )
    assert data == {
        "beforeLanding": "demo_gototick 292",
        "onLanding": True,
        "victim": {"rX": 4, "rY": 70, "rZ": 6},
        "crosshairApplications": 2,
    }


@pytest.mark.skipif(_NODE is None, reason="此环境没有 Node.js")
@pytest.mark.parametrize("method", ["hlae", "startmovie", "batch"])
def test_capture_waits_for_crosshair_confirmation(tmp_path, method):
    _, script = _generate(tmp_path, method)
    timing = _run_camera_script(
        script.read_text(encoding="ascii"),
        "crosshair-pending",
        """
const begun = () => trace.includes("mirv_streams record start") ||
    trace.includes("startmovie wbp2_fixture");
frame(96);
frame(192);
frame(200);
frame(201);
frame(320);
const before = begun();
frame(321);
console.log(JSON.stringify({ before, after: begun() }));
""",
    )
    assert timing == {"before": False, "after": True}
