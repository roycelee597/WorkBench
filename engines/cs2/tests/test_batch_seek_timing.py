import json
import shutil
import subprocess

import pytest

from cs2_engine.batch_capture import _BATCH_SCRIPT
from cs2_engine.recording_commands import _POV_SCRIPT

_NODE = shutil.which("node")
_STARTS = (320, 392, 3000, 3072, 5680, 5752)

# 运行实际录制和镜头脚本。游戏时钟、跳转请求和成品编码均由合成事件驱动。
_HLAE = r"""
let tick = 0;
let now = 0;
let paused = false;
let running = true;
let pendingSeek;
let pendingTargetRestore;
let locked = false;
let previousTakeRecorded = false;
let observerTarget = 107;
let frame;
let view;
const starts = [];
const unlocks = [];
const seeks = [];
const restores = [];
const nonNativeViews = [];
const saved = new Map();
Date.now = () => now;

const controller = {
    isPlayerController: () => true,
    getSteamId: () => 0n,
    getPlayerPawnHandle: () => 107,
};
const local = { getPlayerPawnHandle: () => 101 };
const spectator = {
    isPlayerPawn: () => true,
    getObserverMode: () => 2,
    getObserverTargetHandle: () => scenario.noObserver ||
        (scenario.loseView && starts.length && tick >= starts[0] + 8) ? 0 : observerTarget,
};
const pawn = {
    isPlayerPawn: () => true,
    getHealth: () => 100,
    getRenderEyeAngles: () => [0, tick % 360, 0],
};
const entities = { 7: controller, 101: spectator, 107: pawn };
const mirv = {
    events: {
        clientFrameStageNotify: { on: (_id, fn) => frame = fn },
        cViewRenderSetupView: { on: (_id, fn) => view = fn },
    },
    getDemoTick: () => tick,
    isPlayingDemo: () => true,
    isDemoPaused: () => paused,
    getEntityFromIndex: index => entities[index],
    getEntityFromSplitScreenPlayer: () => local,
    isHandleValid: handle => handle > 0,
    getHandleEntryIndex: handle => handle,
    exec(command) {
        for (const part of command.split("; ")) {
            if (part === "demo_pause") paused = true;
            if (part === "demo_resume") paused = false;
            if (part === "quit") running = false;
            if (part.startsWith("mirv_script_spec_lock ")) {
                const nextLock = Number(part.split(" ").at(-1)) !== 0;
                if (nextLock) observerTarget = 107;
                if (locked && !nextLock) unlocks.push(tick);
                locked = nextLock;
            }
            if (part === "mirv_streams record start") {
                starts.push(tick);
                previousTakeRecorded = true;
            }
            if (part.startsWith("demo_gototick ")) {
                const destination = Number(part.split(" ").at(-1));
                const backward = destination < tick;
                seeks.push({ at: now, from: tick, destination, backward });
                if (scenario.badLanding) pendingSeek = options.clips[0].start + 1;
                else if (!backward || !scenario.ignoreBackward) pendingSeek = destination;
                if (pendingSeek !== undefined) {
                    if (scenario.restoreTargetAfterRecorded && previousTakeRecorded) {
                        pendingTargetRestore = pendingSeek + 16;
                    } else {
                        pendingTargetRestore = undefined;
                    }
                }
                previousTakeRecorded = false;
            }
        }
    },
};
class AdvancedfxCampath {
    save(path) { saved.set(path, now); return true; }
}
class AdvancedfxPath {
    constructor(path) { this.path = path; }
    isFile() {
        const prefix = this.path.replace(/continue$/, "");
        return [...saved.entries()].some(([path, at]) => path.startsWith(prefix) &&
            /\.(ready|skip)-/.test(path) && now >= at + 100);
    }
}
function applyCrosshair() {
    const doneAt = scenario.crosshairAfterStart === undefined
        ? tick + 2 : clip.start + scenario.crosshairAfterStart;
    return { source: "default", get done() {
        return !scenario.pendingCrosshair && tick >= doneAt;
    } };
}
"""

_LOOP = """
for (let step = 0; running && step < 10000; step++) {
    now += 16;
    if (pendingSeek !== undefined) {
        tick = pendingSeek;
        pendingSeek = undefined;
        observerTarget = 107;
    } else if (!paused) {
        tick++;
    }
    if (pendingTargetRestore !== undefined && tick >= pendingTargetRestore) {
        if (!locked) observerTarget = 0;
        restores.push({ tick, locked });
        pendingTargetRestore = undefined;
    }
    frame({ isBefore: false, curStage: 12 });
    if (view({ gameView: { rX: 0, rY: tick % 360, rZ: 0 } }) !== undefined) {
        nonNativeViews.push(tick);
    }
}
const markers = [...saved.entries()].map(([path, at]) => ({
    name: path.split("/").at(-1), at,
}));
console.log(JSON.stringify({ running, starts, unlocks, seeks, markers, restores, nonNativeViews }));
"""


def _run(starts, *, round_ends=(), **scenario):
    options = {
        "markers": "synthetic/markers",
        "markerWriteFailure": "synthetic/marker-write-failure",
        "roundEndTicks": round_ends,
        "hud": "hud",
        "clips": [
            {
                "start": start,
                "end": start + 64,
                "death": None,
                "target": "bot:7",
                "xray": "spec_show_xray 0",
                "nameCommand": "capture path",
            }
            for start in starts
        ],
    }
    config = f"const options = {json.dumps(options)};\nconst scenario = {json.dumps(scenario)};\n"
    result = subprocess.run(
        [_NODE, "-"],
        input=config + _HLAE + _POV_SCRIPT + _BATCH_SCRIPT + _LOOP,
        encoding="utf-8",
        capture_output=True,
        check=True,
        timeout=10,
    )
    return json.loads(result.stdout)


@pytest.mark.skipif(_NODE is None, reason="此环境没有 Node.js")
@pytest.mark.parametrize("ignore_backward", [False, True], ids=["lands", "ignored-backward"])
def test_dense_batch_seek_timing(ignore_backward):
    # 每组隔 8 tick，每组的回合结束均在首段之后，因此回跳不会跨过已播放的回合结束。
    data = _run(_STARTS, round_ends=[386, 3066, 5746], ignoreBackward=ignore_backward)
    assert not data["running"]
    diagnostics = data["markers"]
    assert [seek["backward"] for seek in data["seeks"]] == [False, True] * 3

    # 同回合内跳转未落地时仍需超时报错，不能把错误 tick 当作有效落点。
    expected = _STARTS[::2] if ignore_backward else _STARTS
    assert data["starts"] == list(expected)
    assert len(diagnostics) == len(_STARTS)
    for index, mark in enumerate(diagnostics):
        take, reason, observed, issued, armed = mark["name"].split(".")
        seek = data["seeks"][index]
        assert int(take) == index
        assert int(issued) == seek["from"]
        if ignore_backward and seek["backward"]:
            assert reason == "skip-seek_timeout"
            assert int(armed) == -1
            assert int(observed) > _STARTS[index]
            assert 26000 <= mark["at"] - seek["at"] < 26032
        else:
            assert reason == "ready-default"
            assert int(armed) == seek["destination"]
            assert int(observed) == _STARTS[index] + 64


@pytest.mark.skipif(_NODE is None, reason="此环境没有 Node.js")
def test_dense_batch_holds_the_observer_through_delayed_seek_restoration():
    # 跳转后游戏较晚才恢复观战目标，HLAE 的锁在预滚阶段应继续生效。
    data = _run(_STARTS, restoreTargetAfterRecorded=True)
    assert not data["running"]
    assert data["starts"] == list(_STARTS)
    assert data["unlocks"] == data["starts"]
    assert data["restores"] == [{"tick": start - 128 + 16, "locked": True} for start in _STARTS[1:]]
    assert [mark["name"].split(".")[1] for mark in data["markers"]] == ["ready-default"] * len(
        _STARTS
    )
    assert data["nonNativeViews"] == []


@pytest.mark.skipif(_NODE is None, reason="此环境没有 Node.js")
def test_batch_releases_the_observer_only_when_crosshair_is_ready():
    data = _run([320], crosshairAfterStart=1)
    assert data["unlocks"] == data["starts"] == [321]


@pytest.mark.skipif(_NODE is None, reason="此环境没有 Node.js")
@pytest.mark.parametrize(
    ("second_start", "expected", "diagnostic"),
    [(392, [320, 392], "ready-default"), (380, [320], "skip-rewind_round_end")],
    ids=["can-play-forward", "start-already-passed"],
)
def test_batch_avoids_rewinding_across_a_played_round_end(second_start, expected, diagnostic):
    data = _run([320, second_start], round_ends=[380])
    assert not data["running"]
    assert data["starts"] == expected
    assert [seek["destination"] for seek in data["seeks"]] == [192]
    assert [mark["name"].split(".")[1] for mark in data["markers"]] == [
        "ready-default",
        "rewind-avoided",
        diagnostic,
    ]


@pytest.mark.skipif(_NODE is None, reason="此环境没有 Node.js")
@pytest.mark.parametrize(
    ("scenario", "diagnostic", "recorded"),
    [
        ({"badLanding": True}, "0.skip-seek_past_start.321.96.-1", False),
        ({"noObserver": True}, "0.skip-armed_observer.323.96.192", False),
        ({"pendingCrosshair": True}, "0.skip-armed_crosshair.323.96.192", False),
        (
            {"noObserver": True, "pendingCrosshair": True},
            "0.skip-armed_observer_and_crosshair.323.96.192",
            False,
        ),
        ({"loseView": True}, "0.skip-view_lost.329.96.192", True),
    ],
    ids=["past-start", "observer", "crosshair", "observer-and-crosshair", "view-lost"],
)
def test_batch_reports_distinct_take_outcomes(scenario, diagnostic, recorded):
    data = _run([_STARTS[0]], **scenario)
    assert not data["running"]
    assert data["starts"] == ([_STARTS[0]] if recorded else [])
    assert [marker["name"] for marker in data["markers"]] == [diagnostic]
