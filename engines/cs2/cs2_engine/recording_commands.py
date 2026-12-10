import json
import re
import subprocess
from dataclasses import dataclass, field
from pathlib import Path
from typing import Literal

from .crosshair import CrosshairCandidate
from .record_task import CAPTURE_SIZES, CaptureAspect
from .recording_crosshair import CROSSHAIR_SCRIPT, CROSSHAIR_SETUP

type RecordingMethod = Literal["hlae", "startmovie"]
type CrosshairSource = Literal["demo", "personal", "default"]
CROSSHAIR_SOURCES: tuple[CrosshairSource, ...] = ("demo", "personal", "default")

_DEMO_VIEW_CONFIG = "cl_demo_predict 0\ncl_obs_interp_enable 0\n"
CAPTURE_READY_MARKER = "view-complete.xml"

# 默认只隐藏回放控件和观战资料，保留 HudTopLeft 下的雷达。
_HIDDEN_HUD_PANELS = (
    "HudDemoController",
    "jsHudSpecplayer__Bg",
    "HudSpecplayer__Avatar",
    "JsHudLegendPanel",
    "HudSpectatorVignetting",
    "trueview_row",
    "HudLowerLeft",
    "HudChat",
)
_CLEAN_HUD = "; ".join(
    (
        "cl_drawhud 1",
        "cl_draw_only_deathnotices 0",
        "cl_drawhud_force_radar {radar}",
        "cl_radar_square_when_spectating 0",
        "cl_radar_show_all_players_when_spectating 0",
        "cl_spec_show_bindings 0",
        "cl_trueview_show_status 0",
        "r_show_build_info 0",
        "cl_showpos 0",
        "cl_showfps 0",
        "cl_drawhud_force_teamid_overhead -1",
        *(f"mirv_panorama panelStyle panelId={name} opacity=0" for name in _HIDDEN_HUD_PANELS),
        "mirv_panorama panelStyle panelClassName=HudPerfStatsBasics opacity=0",
    )
)
_EXTRA_HIDDEN_HUD_PANELS = (
    "HudTeamCounter",
    "HudWeaponSelection",
    "HudTopLeft",
    "HudRadar",
    "jsHudHealthArmorAmmoMore",
    "HudDeathNotice",
    "Scoreboard",
    "EndOfMatch",
)


def _hud_commands(hide_all_ui: bool) -> str:
    # 让游戏继续绘制准星，分别隐藏其余 HUD 面板。
    common = _CLEAN_HUD.format(radar=-1 if hide_all_ui else 1)
    if not hide_all_ui:
        return common
    return "; ".join(
        (
            common,
            *(
                f"mirv_panorama panelStyle panelId={name} opacity=0"
                for name in _EXTRA_HIDDEN_HUD_PANELS
            ),
            "mirv_panorama panelStyle panelClassName=CSGOHudHintText opacity=0",
        )
    )


@dataclass(frozen=True, slots=True)
class CaptureCrosshairs:
    demo: CrosshairCandidate | None = field(default=None, repr=False)
    personal: CrosshairCandidate | None = field(default=None, repr=False)


def _console_path(path: Path) -> str:
    value = path.as_posix()
    if not value.isascii() or any(ord(char) < 32 or char in '";' for char in value):
        raise ValueError("CS2 录制临时目录需要使用不含引号和分号的 ASCII 路径。")
    return f'"{value}"'


def _validated_target(player_id: str) -> str:
    if re.fullmatch(r"(?:[0-9]{17}|bot:[1-9][0-9]?)", player_id) is None:
        raise ValueError("回放目标无效。")
    return player_id


def hlae_argv(hlae: Path, cs2: Path, profile: Path, *, aspect: CaptureAspect = "16:9") -> list[str]:
    width, height = CAPTURE_SIZES[aspect]
    game_arguments = subprocess.list2cmdline(
        [
            "-steam",
            "-insecure",
            "+sv_lan",
            "1",
            "-afxDisableSteamStorage",
            "-console",
            "-sw",
            "-w",
            str(width),
            "-h",
            str(height),
            "+exec",
            "workbench_p2",
        ]
    )
    return [
        str(hlae),
        "-noConfig",
        "-customLoader",
        "-autoStart",
        "-noGui",
        "-hookDllPath",
        str(hlae.parent / "x64" / "AfxHookSource2.dll"),
        "-programPath",
        str(cs2),
        "-cmdLine",
        game_arguments,
        "-addEnv",
        f"USRLOCALCSGO={profile}",
    ]


def write_capture_config(
    profile: Path,
    demo: Path,
    capture: Path,
    player_id: str,
    start_tick: int,
    end_tick: int,
    *,
    method: RecordingMethod,
    native_prefix: str,
    crosshairs: CaptureCrosshairs,
    death_tick: int | None = None,
    xray: bool = False,
    hide_all_ui: bool = False,
) -> None:
    target = _validated_target(player_id)
    if re.fullmatch(r"[a-z0-9_]+", native_prefix) is None:
        raise ValueError("原生录制临时名称无效。")
    if method == "hlae":
        setup = (
            "mirv_streams record screen enabled 1; mirv_streams record screen settings afxClassic; "
            "mirv_streams record fps 60; mirv_streams record startMovieWav 1; "
            f"mirv_streams record name {_console_path(capture)}"
        )
        begin, end = "mirv_streams record start", "mirv_streams record end"
    else:
        setup = "host_framerate 60"
        begin, end = f"startmovie {native_prefix}", "endmovie; host_framerate 0"

    values = {
        "steamid": target,
        "start": start_tick,
        "end": end_tick,
        "death": death_tick,
        "seek": max(0, start_tick - 128),
        "hud": _hud_commands(hide_all_ui),
        "demoCrosshair": crosshairs.demo,
        "personalCrosshair": crosshairs.personal,
        "xray": f"spec_show_xray {int(xray)}",
        "setup": setup,
        "begin": begin,
        "stop": end,
        "captureReady": (capture.parent / CAPTURE_READY_MARKER).as_posix(),
    }
    cfg = profile / "cfg"
    cfg.mkdir(parents=True, exist_ok=True)
    script = cfg / "workbench_p2.js"
    script_options = f"const options = {json.dumps(values)};\n"
    script.write_text(
        script_options + CROSSHAIR_SCRIPT + _POV_SCRIPT + _CAPTURE_SCRIPT,
        encoding="ascii",
    )
    (cfg / "workbench_p2.cfg").write_text(
        'mirv_script_load "mirv_script_spec_lock.js"\n'
        f"mirv_script_load {_console_path(script)}\n"
        "demo_ui_mode 0\n"
        f"{_DEMO_VIEW_CONFIG}"
        f"{CROSSHAIR_SETUP}"
        f"playdemo {_console_path(demo)}\n",
        encoding="ascii",
    )


# 两种录制方式共用镜头逻辑。优先使用 HLAE 文档的用户编号，必要时尝试实体索引。
# 官方锁定脚本会持续发送 spec_player，确认镜头后即停用，避免反复重设角度。
# 存活时沿用游戏镜头，眼睛角度只用于检测镜头卡住。死亡后保留最后一帧游戏镜头。
_POV_SCRIPT = """
function targetIndex(target) {
    if (target.startsWith("bot:")) {
        const index = Number(target.slice(4));
        const entity = mirv.getEntityFromIndex(index);
        return entity && entity.isPlayerController() && entity.getSteamId() === 0n ? index : 0;
    }
    const wanted = BigInt(target);
    for (let index = 1; index <= 64; ++index) {
        const entity = mirv.getEntityFromIndex(index);
        if (entity && entity.isPlayerController() && entity.getSteamId() === wanted) return index;
    }
    return 0;
}

function matchingController(target, index) {
    const controller = mirv.getEntityFromIndex(index);
    const steamid = target.startsWith("bot:") ? 0n : BigInt(target);
    if (controller && controller.isPlayerController() &&
        controller.getSteamId() === steamid) return controller;
}

function playerPawn(handle) {
    if (!mirv.isHandleValid(handle)) return;
    const pawn = mirv.getEntityFromIndex(mirv.getHandleEntryIndex(handle));
    if (pawn && pawn.isPlayerPawn()) return pawn;
}

function observedPawn(target, index) {
    const controller = matchingController(target, index);
    if (!controller) return;
    const local = mirv.getEntityFromSplitScreenPlayer(0);
    if (!local) return;
    const pawn = playerPawn(local.getPlayerPawnHandle());
    if (!pawn || pawn.getObserverMode() !== 2) return;
    const targetHandle = pawn.getObserverTargetHandle();
    if (targetHandle === controller.getPlayerPawnHandle()) return playerPawn(targetHandle);
}

function angleDistance(first, second) {
    const difference = Math.abs(first - second) % 360;
    return Math.min(difference, 360 - difference);
}

function movedAtLeast(samples, source, degrees) {
    for (let next = 1; next < samples.length; next++) {
        const [pitch, yaw] = samples[next][source];
        for (let previous = 0; previous < next; previous++) {
            const [oldPitch, oldYaw] = samples[previous][source];
            if (angleDistance(pitch, oldPitch) >= degrees ||
                angleDistance(yaw, oldYaw) >= degrees) return true;
        }
    }
    return false;
}

function firstPerson(target, index, selectedAt) {
    let lockUserId = index + 1;
    let lastView;
    let lostView = false;
    let confirmedDeath = false;
    const viewWindow = [];

    function lock(userId) {
        mirv.exec(`mirv_script_spec_lock ${userId}; spec_mode 1`);
    }

    function sampleAngles() {
        const pawn = observedPawn(target, index);
        if (!pawn || pawn.getHealth() <= 0) return;
        const angles = pawn.getRenderEyeAngles();
        if (!angles || angles.length !== 3 ||
            !angles.every((angle) => Number.isFinite(angle) && Math.abs(angle) <= 360)) return;
        return angles;
    }

    mirv.exec("sv_cheats 1; hideconsole; volume 1; cl_demo_freecam 0; " +
        "cl_demo_predict 0; cl_obs_interp_enable 0; spec_autodirector 0; spec_replay_autostart 0");
    lock(lockUserId);

    return {
        ready(tick, release = true) {
            if (lostView) return false;
            if (lastView && sampleAngles()) {
                if (release && lockUserId) {
                    mirv.exec("mirv_script_spec_lock 0");
                    lockUserId = 0;
                }
                return true;
            }
            if (lockUserId === index + 1 && tick >= selectedAt + 8) {
                lockUserId = index;
                lock(lockUserId);
            }
            return false;
        },
        view(death, recording, event) {
            if (lostView) return;
            if (confirmedDeath || (death !== null && mirv.getDemoTick() >= death)) return lastView;
            const angles = sampleAngles();
            if (!angles) {
                viewWindow.length = 0;
                if (recording) {
                    const controller = matchingController(target, index);
                    const pawn = controller && playerPawn(controller.getPlayerPawnHandle());
                    if (death === null && pawn && pawn.getHealth() === 0) {
                        confirmedDeath = true;
                        return lastView;
                    }
                    lostView = true;
                }
                return;
            }
            lastView = { ...event.gameView };
            if (lockUserId) return;
            const { rX, rY } = event.gameView;
            if (!Number.isFinite(rX) || !Number.isFinite(rY)) {
                viewWindow.length = 0;
                return;
            }
            viewWindow.push({ eye: [angles[0], angles[1]], camera: [rX, rY] });
            if (viewWindow.length > 8) viewWindow.shift();
            if (viewWindow.length === 8 && movedAtLeast(viewWindow, "eye", 8) &&
                !movedAtLeast(viewWindow, "camera", 1.5)) lostView = true;
        },
        lostView() {
            return lostView;
        },
    };
}
"""


# HLAE 每帧的 demo tick 驱动 seek、选手锁定和录制，避免用墙钟时间猜测回放位置。
_CAPTURE_SCRIPT = """
let phase = "load";
let selectedAt = -1;
let quitAfter = 0;
let observer;
let validClip = false;
let crosshair;

mirv.events.cViewRenderSetupView.on("workbench-p2", (event) => {
    if (phase !== "armed" && phase !== "record") return;
    return observer.view(options.death, phase === "record", event);
});

function finishCapture() {
    validClip = !observer.lostView();
    phase = "flush";
    quitAfter = Date.now() + 1000;
    mirv.exec(options.stop);
}

function leave() {
    phase = "done";
    if (validClip) new AdvancedfxCampath().save(`${options.captureReady}.${crosshair.source}`);
    mirv.exec("quit");
}

mirv.events.clientFrameStageNotify.on("workbench-p2", (event) => {
    if (event.isBefore || phase === "done") return;
    if (phase === "flush") {
        if (Date.now() >= quitAfter) leave();
        return;
    }
    if (!mirv.isPlayingDemo()) {
        if (phase === "record") finishCapture();
        return;
    }
    const tick = mirv.getDemoTick();
    if (typeof tick !== "number" || tick < 0) return;
    if (phase === "load") {
        if (tick < Math.min(96, Math.max(0, options.start - 2))) return;
        phase = "seek";
        if (tick + 1 < options.seek) {
            mirv.exec(`demo_gototick ${options.seek}`);
            return;
        }
    }
    if (phase === "seek") {
        if (tick < options.seek) return;
        const index = targetIndex(options.steamid);
        if (!index || tick >= options.start) {
            if (tick >= options.start) leave();
            return;
        }
        observer = firstPerson(options.steamid, index, tick);
        crosshair = applyCrosshair(options.demoCrosshair, options.personalCrosshair);
        mirv.exec(options.xray);
        mirv.exec(options.hud);
        mirv.exec(options.setup);
        if (mirv.isDemoPaused()) mirv.exec("demo_resume");
        selectedAt = tick;
        phase = "armed";
        return;
    }
    if (phase === "armed" && tick > selectedAt) {
        const ready = observer.ready(tick);
        if (tick < options.start) return;
        if (tick > options.start + 2 || tick >= options.end) { leave(); return; }
        if (!ready || !crosshair.done || !crosshair.source) return;
        phase = "record";
        mirv.exec(options.hud);
        mirv.exec(options.xray);
        mirv.exec("stopsound");
        mirv.exec(options.begin);
    }
    if (phase === "record" && (tick >= options.end || observer.lostView())) finishCapture();
});
"""
