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
        getRenderEyeAngles() {
            if (invalidAngles) return [4, NaN, 6];
            if (scenario === "recoil-only") return [4, 5, 6];
            if (scenario === "eye-wrap") return [4, demoTick % 2 ? -179.75 : 179.75, 6];
            if (scenario === "frozen-view" || scenario === "camera-wrap") {
                return [4, Math.max(0, demoTick - 320) * 2, 6];
            }
            return [4, (demoTick + offset) % 360, 6];
        },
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
    isFile() { return ["backward-seek", "multiple-takes"].includes(scenario); }
}
// 复用视图对象，确保冻结帧保存的是当时的镜头数据副本。
const gameView = {};
function frame(tick) {
    demoTick = tick;
    callbacks.frame({ isBefore: false, curStage: 12 });
    const [pitch, yaw, roll] = entities.get(observedHandle).getRenderEyeAngles();
    Object.assign(gameView, {
        x: 10 + tick, y: 20, z: 30, rX: pitch + 0.5, rY: yaw - 0.25, rZ: roll + 0.75, fov: 90,
    });
    if (scenario === "recoil-only") gameView.rX = pitch + (tick % 2 ? 2 : -2);
    if (scenario === "frozen-view" || scenario === "eye-wrap") gameView.rY = 5;
    if (scenario === "camera-wrap") gameView.rY = tick % 2 ? -179.75 : 179.75;
    return callbacks.view({ gameView });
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
const first = frame(320) === undefined;
const next = frame(321) === undefined;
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
        or command in {"startmovie wbp2_fixture", "stopsound"}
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
        assert data["first"] and data["next"]
        return

    start = "startmovie wbp2_fixture" if method == "startmovie" else "mirv_streams record start"
    assert sequence[len(commands) : len(commands) + 3] == [
        "mirv_script_spec_lock 0",
        "stopsound",
        start,
    ]
    assert sequence.count("stopsound") == 1
    assert data["first"] and data["next"]
    if scenario in {"victim", "player-died"}:
        assert data["later"] == {
            "x": 331,
            "y": 20,
            "z": 30,
            "rX": 4.5,
            "rY": 330.75 if victim else 320.75,
            "rZ": 6.75,
            "fov": 90,
        }
    else:
        assert "later" not in data

    marker = (
        ("0.ready-default" if accepted else "0.skip-view_lost")
        if method == "batch"
        else f"{CAPTURE_READY_MARKER}.default"
    )
    markers = data["markers"]
    if method == "batch":
        markers = [item.rsplit(".", 3)[0] for item in markers]
    assert markers == ([marker] if accepted or method == "batch" else [])


@pytest.mark.skipif(_NODE is None, reason="此环境没有 Node.js")
@pytest.mark.parametrize(
    ("method", "scenario", "frozen"),
    [
        ("hlae", "frozen-view", True),
        ("startmovie", "frozen-view", True),
        ("batch", "frozen-view", True),
        ("hlae", "camera-wrap", True),
        ("hlae", "eye-wrap", False),
        ("batch", "recoil-only", False),
    ],
)
def test_capture_rejects_a_frozen_camera_only_after_eight_views(tmp_path, method, scenario, frozen):
    _, script = _generate(tmp_path, method)
    data = _run_camera_script(
        script.read_text(encoding="ascii"),
        scenario,
        """
const stopped = () => trace.includes("mirv_streams record end") ||
    trace.includes("endmovie; host_framerate 0");
frame(96);
frame(192);
frame(200);
frame(201);
const views = [];
for (let tick = 320; tick < 327; tick++) views.push(frame(tick));
const stoppedWithSevenViews = stopped();
views.push(frame(327), frame(328));
const stoppedAfterEightViews = stopped();
views.push(frame(384));
now = 2000;
views.push(frame(385));
console.log(JSON.stringify({
    stoppedWithSevenViews, stoppedAfterEightViews, markers,
    keptNativeView: views.every(view => view === undefined),
}));
""",
    )
    if method == "batch":
        markers = ["0.skip-view_lost.328.96.192" if frozen else "0.ready-default.384.96.192"]
    else:
        markers = [] if frozen else [f"{CAPTURE_READY_MARKER}.default"]
    assert data == {
        "stoppedWithSevenViews": False,
        "stoppedAfterEightViews": frozen,
        "markers": markers,
        "keptNativeView": True,
    }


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
const victim = frame(420) === undefined;
console.log(JSON.stringify({ beforeLanding, onLanding, victim, crosshairApplications }));
""",
    )
    assert data == {
        "beforeLanding": "demo_gototick 292",
        "onLanding": True,
        "victim": True,
        "crosshairApplications": 2,
    }


@pytest.mark.skipif(_NODE is None, reason="此环境没有 Node.js")
@pytest.mark.parametrize(
    ("round_ends", "next_start", "avoid_rewind"),
    [
        ([352, 384], 360, True),
        ([180], 300, False),
        ([232], 360, False),
        ([384], 900, False),
    ],
)
def test_batch_never_rewinds_across_a_played_round_end(
    tmp_path, round_ends, next_start, avoid_rewind
):
    _, script = _generate(tmp_path, "batch")
    settings, body = script.read_text(encoding="ascii").split("\n", 1)
    options = json.loads(settings.removeprefix("const options = ").rstrip(";"))
    options["roundEndTicks"] = round_ends
    options["clips"].append({**options["clips"][0], "start": next_start, "end": next_start + 64})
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
now = 4000;
frame(385);
console.log(JSON.stringify({ commands: trace.filter(cmd => cmd.startsWith("demo_gototick ")),
    markers }));
""",
    )
    if avoid_rewind:
        assert data["commands"] == ["demo_gototick 192"]
        assert data["markers"] == [
            "0.ready-default.384.96.192",
            "1.rewind-avoided.385.232.384",
            "1.skip-rewind_round_end.385.385.-1",
        ]
    else:
        assert data["commands"] == ["demo_gototick 192", f"demo_gototick {next_start - 128}"]
        assert data["markers"] == ["0.ready-default.384.96.192"]


@pytest.mark.skipif(_NODE is None, reason="此环境没有 Node.js")
def test_fresh_player_and_victim_sessions_do_not_rewind_across_the_player_round_end(tmp_path):
    _, script = _generate(tmp_path, "batch")
    settings, body = script.read_text(encoding="ascii").split("\n", 1)
    options = json.loads(settings.removeprefix("const options = ").rstrip(";"))
    options["roundEndTicks"] = [384]
    player = options["clips"][0]
    victim = {**player, "target": _VICTIM, "start": 360, "end": 424, "death": 400}

    for clip, seek in ((player, 192), (victim, 232)):
        options["clips"] = [clip]
        data = _run_camera_script(
            f"const options = {json.dumps(options)};\n{body}",
            "backward-seek",
            """
const clipStart = options.clips[0].start;
const landing = clipStart - 128;
frame(96);
frame(landing);
frame(landing + 8);
frame(landing + 9);
frame(clipStart);
frame(options.clips[0].end);
now = 2000;
frame(options.clips[0].end + 1);
frame(options.clips[0].end + 1);
console.log(JSON.stringify({ trace, markers, crosshairApplications }));
""",
        )
        assert [command for command in data["trace"] if command.startswith("demo_gototick ")] == [
            f"demo_gototick {seek}"
        ]
        start = data["trace"].index("mirv_streams record start")
        assert data["trace"][start - 3 : start] == [options["hud"], clip["xray"], "stopsound"]
        assert data["trace"].index("mirv_script_spec_lock 0") < start
        assert data["trace"][-1] == "quit"
        assert data["crosshairApplications"] == 1
        assert data["markers"] == [f"0.ready-default.{clip['end']}.96.{seek}"]


@pytest.mark.skipif(_NODE is None, reason="此环境没有 Node.js")
@pytest.mark.parametrize("method", ["hlae", "startmovie", "batch"])
def test_capture_waits_for_crosshair_confirmation(tmp_path, method):
    _, script = _generate(tmp_path, method)
    timing = _run_camera_script(
        script.read_text(encoding="ascii"),
        "crosshair-pending",
        """
const beginCommands = () => trace.filter(command => [
    "stopsound", "mirv_streams record start", "startmovie wbp2_fixture",
].includes(command));
frame(96);
frame(192);
frame(200);
frame(201);
frame(320);
const before = beginCommands();
frame(321);
console.log(JSON.stringify({ before, after: beginCommands() }));
""",
    )
    start = "startmovie wbp2_fixture" if method == "startmovie" else "mirv_streams record start"
    assert timing == {"before": [], "after": ["stopsound", start]}


@pytest.mark.skipif(_NODE is None, reason="此环境没有 Node.js")
def test_batch_stops_sound_before_each_take_after_seeking(tmp_path):
    _, script = _generate(tmp_path, "batch")
    settings, body = script.read_text(encoding="ascii").split("\n", 1)
    options = json.loads(settings.removeprefix("const options = ").rstrip(";"))
    options["clips"].append(
        {
            **options["clips"][0],
            "start": 900,
            "end": 964,
            "nameCommand": 'mirv_streams record name "second-take"',
        }
    )
    data = _run_camera_script(
        f"const options = {json.dumps(options)};\n{body}",
        "multiple-takes",
        """
const recordingCommands = () => trace.filter(command => command.startsWith("demo_gototick ") ||
    ["stopsound", "mirv_streams record start", "mirv_streams record end"].includes(command));
frame(96);
frame(191);
const beforeFirstLanding = recordingCommands();
frame(192);
frame(200);
frame(201);
frame(320);
frame(384);
now = 2000;
frame(385);
frame(385);
frame(386);
const beforeSecondLanding = recordingCommands();
frame(772);
frame(780);
frame(781);
frame(900);
frame(964);
console.log(JSON.stringify({ beforeFirstLanding, beforeSecondLanding,
    commands: recordingCommands(), crosshairApplications }));
""",
    )
    take = ["stopsound", "mirv_streams record start", "mirv_streams record end"]
    assert data == {
        "beforeFirstLanding": ["demo_gototick 192"],
        "beforeSecondLanding": ["demo_gototick 192", *take, "demo_gototick 772"],
        "commands": ["demo_gototick 192", *take, "demo_gototick 772", *take],
        "crosshairApplications": 2,
    }
