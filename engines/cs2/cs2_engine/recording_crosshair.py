"""用 HLAE 应用并读回每段录制的准星。"""

CROSSHAIR_SETUP = "mirv_cvar_unhide_all\n"

# 原生命令进入 CS2 队列。把读回命令排在应用命令之后，不能立即读取旧值。
# 独立的请求和步骤编号避免一段跳过后，上一段的确认回调污染下一段。
CROSSHAIR_SCRIPT = """
const crosshairColorNames = ["cl_crosshaircolor_r", "cl_crosshaircolor_g", "cl_crosshaircolor_b"];
const crosshairNames = [
    ...crosshairColorNames,
    "cl_crosshaircolor_a", "cl_crosshairoutline_r", "cl_crosshairoutline_g",
    "cl_crosshairoutline_b", "cl_crosshairoutline_a", "cl_crosshairstyle", "cl_crosshairdot",
    "cl_crosshair_t", "cl_crosshair_recoil", "cl_crosshair_drawoutline", "cl_crosshair_gap",
    "cl_crosshair_length", "cl_crosshair_thickness", "cl_crosshair_dynamic_spread_limit",
    "cl_crosshair_dynamic_splitdist", "cl_crosshair_dynamic_splitalpha_innermod",
    "cl_crosshair_dynamic_splitalpha_outermod", "cl_crosshair_dynamic_maxdist_splitratio",
    "cl_ironsight_dot_scale", "cl_ironsight_usecrosshaircolor", "cl_crosshair_screen_height",
];
const crosshairModeNames = ["crosshair", "cl_show_observer_crosshair", "cl_observed_bot_crosshair"];
let crosshairRequest = 0;
let crosshairPending;
const crosshairReadback = new AdvancedfxConCommand((args) => {
    const pending = crosshairPending;
    if (!pending || args.argC() !== 3 || args.argV(1) !== String(pending.request) ||
        args.argV(2) !== String(pending.step)) return;
    crosshairPending = undefined;
    pending.read();
});
crosshairReadback.register("workbench_crosshair_readback", "");

function crosshairCvar(name) {
    const index = AdvancedfxCVar.getIndexFromName(name);
    return index ? new AdvancedfxCVar(index) : undefined;
}

function applyCrosshair(demo, personal) {
    const result = { done: false, source: null };
    const request = ++crosshairRequest;
    let step = 0;
    const candidates = [["demo", demo], ["personal", personal]];
    let next = 0;
    let settings;
    let colors;
    let modes;

    function finish(source = null) {
        result.source = source;
        result.done = true;
    }

    function queue(command, read) {
        step++;
        crosshairPending = { request, step, read() {
            try { read(); } catch (_error) { finish(); }
        } };
        const ack = "workbench_crosshair_readback " + request + " " + step;
        try {
            mirv.exec(command ? command + "; " + ack : ack);
        } catch (_error) {
            crosshairPending = undefined;
            finish();
        }
    }

    function restore() {
        for (const cvar of settings) {
            if (cvar.value !== cvar.defaultValue) cvar.value = cvar.defaultValue;
        }
        return settings.every((cvar) => cvar.value === cvar.defaultValue);
    }

    function settle(source) {
        const botMode = source === "default" ? 2 : 0;
        const command = "crosshair 1; cl_show_observer_crosshair 0; " +
            "cl_observed_bot_crosshair " + botMode;
        queue(command, () => {
            const expected = [1, 0, botMode];
            finish(modes.every((cvar, i) => Number(cvar.value) === expected[i]) ? source : null);
        });
    }

    function attempt() {
        if (!restore()) { finish(); return; }
        while (next < candidates.length) {
            const [source, candidate] = candidates[next++];
            if (!candidate || typeof candidate.code !== "string" ||
                !/^[A-Za-z0-9-]{1,46}$/.test(candidate.code) ||
                !Array.isArray(candidate.rgb) || candidate.rgb.length !== 3 ||
                !candidate.rgb.every((value) =>
                    Number.isInteger(value) && value >= 0 && value <= 255)) {
                continue;
            }
            const redSentinel = candidate.rgb[0] ^ 255;
            colors[0].value = redSentinel;
            if (Number(colors[0].value) !== redSentinel) { finish(); return; }
            queue('apply_crosshair_code "' + candidate.code + '"', () => {
                const matches = colors.every((cvar, i) => Number(cvar.value) === candidate.rgb[i]);
                if (matches) settle(source);
                else attempt();
            });
            return;
        }
        settle("default");
    }

    queue("", () => {
        settings = crosshairNames.map(crosshairCvar).filter((cvar) => cvar !== undefined);
        colors = crosshairColorNames.map(crosshairCvar);
        modes = crosshairModeNames.map(crosshairCvar);
        if (![...colors, ...modes].every(Boolean)) { finish(); return; }
        attempt();
    });
    return result;
}
"""
