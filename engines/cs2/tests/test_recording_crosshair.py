import json
import shutil
import subprocess

import pytest

from cs2_engine.recording_crosshair import CROSSHAIR_SCRIPT

_NODE = shutil.which("node")

# 只模拟命令队列和变量接口。用占位标签区分候选，快照不记录输入内容。
_HLAE_STUB = """
const pendingCommands = [];
const registeredCommands = new Map();
const cvars = new Map();
const trace = [];
let rejectModeChange = false;
class AdvancedfxCVar {
    static getIndexFromName(name) { return name; }
    constructor(name) {
        if (!cvars.has(name)) {
            const defaultValue = name === "cl_crosshair_length" ? 4 : 0;
            cvars.set(name, { value: defaultValue, defaultValue });
        }
        return cvars.get(name);
    }
}
class AdvancedfxConCommand {
    constructor(callback) { this.callback = callback; }
    register(name) { registeredCommands.set(name, this.callback); }
}
const mirv = { exec(command) { pendingCommands.push(...command.split("; ")); } };
const demo = { code: "fixture-recorded", rgb: [11, 22, 33] };
const personal = { code: "fixture-personal", rgb: [44, 55, 66] };
const rejected = { code: "fixture-invalid", rgb: [0, 0, 0] };
function drain() {
    for (let line; (line = pendingCommands.shift()) !== undefined;) {
        const [name, ...args] = line.split(" ");
        const callback = registeredCommands.get(name);
        if (callback) {
            callback({ argC: () => args.length + 1, argV: index => args[index - 1] });
        } else if (name === "apply_crosshair_code") {
            const label = args[0].slice(1, -1);
            if (label === demo.code || label === personal.code) {
                const isDemo = label === demo.code;
                const expected = isDemo ? demo : personal;
                trace.push(isDemo ? "import:demo" : "import:personal");
                crosshairColorNames.forEach((name, index) => {
                    cvars.get(name).value = expected.rgb[index];
                });
                cvars.get("cl_crosshair_length").value = isDemo ? 9 : 7;
            } else {
                trace.push("import:rejected");
                cvars.get("cl_crosshair_length").value = 30;
            }
        } else {
            trace.push(line);
            if (name !== "cl_show_observer_crosshair" || !rejectModeChange) {
                cvars.get(name).value = Number(args[0]);
            }
        }
    }
}
function runClip(demo, personal) {
    const result = applyCrosshair(demo, personal);
    const immediate = result.done;
    drain();
    return { immediate, result, length: cvars.get("cl_crosshair_length").value,
        commands: trace.splice(0) };
}
"""


def _run(scenario):
    process = subprocess.run(
        [_NODE, "-"],
        input=_HLAE_STUB + CROSSHAIR_SCRIPT + scenario,
        capture_output=True,
        encoding="utf-8",
        check=True,
        timeout=10,
    )
    return json.loads(process.stdout)


@pytest.mark.skipif(_NODE is None, reason="此环境没有 Node.js")
def test_crosshair_command_sequence_reapplies_and_falls_back_each_clip():
    clips = _run("""
console.log(JSON.stringify([
    runClip(demo, personal),
    runClip(demo, personal),
    runClip(rejected, personal),
    runClip(null, personal),
    runClip(rejected, rejected),
    runClip(null, null),
]));
""")
    mode = ["crosshair 1", "cl_show_observer_crosshair 0"]
    for clip, (source, length, imports) in zip(
        clips,
        [
            ("demo", 9, ["import:demo"]),
            ("demo", 9, ["import:demo"]),
            ("personal", 7, ["import:rejected", "import:personal"]),
            ("personal", 7, ["import:personal"]),
            ("default", 4, ["import:rejected", "import:rejected"]),
            ("default", 4, []),
        ],
        strict=True,
    ):
        bot = 2 if source == "default" else 0
        assert clip == {
            "immediate": False,
            "result": {"done": True, "source": source},
            "length": length,
            "commands": [*imports, *mode, f"cl_observed_bot_crosshair {bot}"],
        }


@pytest.mark.skipif(_NODE is None, reason="此环境没有 Node.js")
def test_crosshair_ignores_stale_callback_and_requires_native_mode_confirmation():
    states = _run("""
const discarded = applyCrosshair(demo, null);
const newest = runClip(null, personal);
rejectModeChange = true;
cvars.get("cl_show_observer_crosshair").value = 2;
console.log(JSON.stringify({discarded, newest, unconfirmed: runClip(demo, null).result}));
""")
    assert states["discarded"] == {"done": False, "source": None}
    assert states["newest"]["result"] == {"done": True, "source": "personal"}
    assert states["newest"]["commands"][0] == "import:personal"
    assert states["unconfirmed"] == {"done": True, "source": None}
