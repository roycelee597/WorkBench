import { Button, IconButton, PageHeader } from "@workbench/ui";
import {
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from "react";
import {
  demoPlatforms,
  normalizeCrosshairCode,
  tools,
  validMatchTime,
  type Candidates,
  type DemoNaming,
  type PathRole,
  type PathSource,
  type SelectedPaths,
  type Settings,
  type Tool,
} from "./api";
import { hideShareCodes } from "./cs2-display";
import "./cs2-settings.css";

export type Cs2ToolCheck = { ok: boolean; label: string };
export type Cs2SettingsGuard = { tryLeave: () => boolean };

interface Cs2SettingsProps {
  ref: Ref<Cs2SettingsGuard>;
  paths: SelectedPaths;
  candidates: Candidates;
  verified: Partial<Record<Tool, Cs2ToolCheck>>;
  available: boolean;
  busy: boolean;
  settings: Settings;
  savedVictimAfter: string;
  naming: DemoNaming | null;
  crosshairSaved: boolean;
  focusEnvironment?: boolean;
  focusOutput?: boolean;
  focusAdvanced?: boolean;
  error?: string | null;
  archiveProgress: ReactNode;
  queuedDemo: boolean;
  onBack: () => void;
  onDetect: () => void;
  onPick: (role: PathRole, source?: PathSource) => void;
  onChange: (value: Partial<Settings>) => void;
  onNamingChange: (value: Partial<DemoNaming>) => void;
  onCrosshairSave: (code: string | null) => Promise<void>;
}

const toolNames = { cs2: "CS2", hlae: "HLAE", ffmpeg: "FFmpeg" };

const timeSourceLabels = {
  match: "比赛时间",
  archive: "压缩包时间",
  file: "文件时间",
};

export function Cs2Settings({
  ref,
  paths,
  candidates,
  verified,
  available,
  busy,
  settings,
  savedVictimAfter,
  naming,
  crosshairSaved,
  focusEnvironment,
  focusOutput,
  focusAdvanced,
  error,
  archiveProgress,
  queuedDemo,
  onBack,
  onDetect,
  onPick,
  onChange,
  onNamingChange,
  onCrosshairSave,
}: Cs2SettingsProps) {
  const back = useRef<HTMLButtonElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const environment = useRef<HTMLHeadingElement>(null);
  const output = useRef<HTMLHeadingElement>(null);
  const advanced = useRef<HTMLHeadingElement>(null);
  const crosshairInput = useRef<HTMLInputElement>(null);
  const crosshairHelp = useId();
  const victimAfterId = useId();
  const victimAfterHelp = useId();
  const [secondsDraft, setSecondsDraft] = useState<string | null>(null);
  const [timeDraft, setTimeDraft] = useState<string | null>(null);
  const [editingCrosshair, setEditingCrosshair] = useState(false);
  const [draft, setDraft] = useState<"empty" | "blank" | "valid" | "invalid">("empty");
  const [savingCrosshair, setSavingCrosshair] = useState(false);
  const [crosshairSaveFailed, setCrosshairSaveFailed] = useState(false);
  const [leaveBlocked, setLeaveBlocked] = useState(false);
  const secondsSaving = Number(settings.victimAfter) !== Number(savedVictimAfter);
  const hasDraft =
    draft !== "empty" ||
    savingCrosshair ||
    secondsDraft !== null ||
    secondsSaving ||
    timeDraft !== null;
  const tryLeave = useCallback(() => {
    if (hasDraft) setLeaveBlocked(true);
    return !hasDraft;
  }, [hasDraft]);

  useImperativeHandle(ref, () => ({ tryLeave }), [tryLeave]);

  const returnFromSettings = useCallback(() => {
    if (tryLeave()) onBack();
  }, [tryLeave, onBack]);

  useEffect(() => {
    if (editingCrosshair) crosshairInput.current?.focus();
  }, [editingCrosshair]);

  useLayoutEffect(() => {
    const target = focusAdvanced
      ? advanced.current
      : focusOutput
        ? output.current
        : focusEnvironment
          ? environment.current
          : null;
    if (target && body.current) {
      const pane = body.current;
      const top = target.getBoundingClientRect().top - pane.getBoundingClientRect().top;
      pane.scrollTop += top - Number.parseFloat(getComputedStyle(pane).paddingTop);
      target.focus({ preventScroll: true });
    } else {
      back.current?.focus({ preventScroll: true });
    }
  }, [focusAdvanced, focusEnvironment, focusOutput]);

  useEffect(() => {
    function returnOnEscape(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      returnFromSettings();
    }
    window.addEventListener("keydown", returnOnEscape);
    return () => window.removeEventListener("keydown", returnOnEscape);
  }, [returnFromSettings]);

  async function saveCrosshair(clear: boolean) {
    const input = crosshairInput.current;
    const code = clear ? null : normalizeCrosshairCode(input?.value);
    if (savingCrosshair || (!clear && !code)) return;
    setSavingCrosshair(true);
    setCrosshairSaveFailed(false);
    try {
      await onCrosshairSave(code);
      if (input) input.value = "";
      setDraft("empty");
      setEditingCrosshair(false);
    } catch {
      setCrosshairSaveFailed(true);
    } finally {
      setSavingCrosshair(false);
    }
  }

  return (
    <main className="cs2-settings">
      <PageHeader
        className="cs2-settings-header"
        title="设置"
        titleIcon={
          <IconButton ref={back} label="返回 CS2 高光" onClick={returnFromSettings}>
            <span className="cs2-back-icon" aria-hidden="true">
              ←
            </span>
          </IconButton>
        }
        breadcrumb={
          <nav className="cs2-settings-breadcrumb" aria-label="当前路径">
            <ol>
              <li>CS2 高光</li>
              <li aria-current="page">设置</li>
            </ol>
          </nav>
        }
      />

      {(archiveProgress || (leaveBlocked && hasDraft) || queuedDemo) && (
        <div className="cs2-settings-archive">
          {archiveProgress}
          {leaveBlocked && hasDraft && (
            <p className="cs2-problem" role="alert">
              请先完成或撤销未保存的修改。
            </p>
          )}
          {queuedDemo && (
            <p className="cs2-quiet" role="status">
              待导入的 Demo 将在返回后打开。
            </p>
          )}
        </div>
      )}
      <div className="cs2-settings-body" ref={body}>
        {error && (
          <div className="cs2-error" role="alert">
            {error}
          </div>
        )}

        <section className="cs2-settings-group" aria-labelledby="cs2-settings-environment">
          <div className="cs2-action-row">
            <h2 id="cs2-settings-environment" ref={environment} tabIndex={-1}>
              录制环境
            </h2>
            <Button size="sm" variant="outline" disabled={busy} onClick={onDetect}>
              重新探测
            </Button>
          </div>
          <p className="cs2-quiet">
            本模块包含完全信任的本地引擎。请先打开并登录 Steam，并退出正在运行的 CS2。录制会以
            <code> -insecure </code>启动 CS2，期间请勿进入启用 VAC 的服务器。
          </p>
          <ul className="cs2-settings-tools">
            {tools.map((tool) => {
              const rawPath = paths[tool]?.path ?? paths[tool]?.name ?? candidates[tool]?.path;
              const path = rawPath ? hideShareCodes(rawPath) : undefined;
              const check = verified[tool];
              return (
                <li key={tool}>
                  <div className="cs2-action-row">
                    <strong>{toolNames[tool]}</strong>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() => onPick(tool)}
                    >
                      浏览 {toolNames[tool]}
                    </Button>
                  </div>
                  <p className="cs2-path" title={path}>
                    {path ?? "未探测到本地安装"}
                  </p>
                  {check ? (
                    <p className={check.ok ? "cs2-quiet" : "cs2-problem"}>
                      {hideShareCodes(check.label)}
                    </p>
                  ) : candidates[tool] ? (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy || !available}
                      onClick={() => onPick(tool, "detected")}
                    >
                      确认探测到的 {toolNames[tool]}
                    </Button>
                  ) : null}
                  {tool === "hlae" && <p className="cs2-quiet">需要 HLAE 2.193.2 或更新版本。</p>}
                </li>
              );
            })}
          </ul>
        </section>

        <section className="cs2-settings-group" aria-labelledby="cs2-settings-output">
          <h2 id="cs2-settings-output" ref={output} tabIndex={-1}>
            输出
          </h2>
          <fieldset disabled={busy} className="cs2-fields cs2-settings-fields">
            <legend className="sr-only">输出选项</legend>
            <div className="cs2-field">
              <div className="cs2-action-row">
                <span>成品目录</span>
                <Button size="sm" variant="outline" onClick={() => onPick("output")}>
                  选择成品目录
                </Button>
              </div>
              <span className="cs2-path">
                {hideShareCodes(paths.output?.path ?? paths.output?.name ?? "请选择视频保存位置")}
              </span>
            </div>
            <div className="cs2-field">
              <div className="cs2-action-row">
                <span>工作目录</span>
                <Button size="sm" variant="outline" onClick={() => onPick("work")}>
                  选择工作目录
                </Button>
              </div>
              <span className="cs2-path">
                {hideShareCodes(
                  paths.work?.path ??
                    paths.work?.name ??
                    (paths.output ? "默认使用成品目录下的 .cs2-work" : "也可选用其他磁盘"),
                )}
              </span>
              {paths.output && (
                <Button
                  size="sm"
                  className="justify-self-start"
                  variant="ghost"
                  onClick={() => onPick("work", "default")}
                >
                  确认默认工作目录
                </Button>
              )}
            </div>
            {naming ? (
              <>
                <p className="cs2-quiet">自动识别，可修改</p>
                <div className="cs2-settings-naming">
                  <label className="cs2-field">
                    <span>平台</span>
                    <select
                      value={naming.platform}
                      onChange={(event) => {
                        const value = event.currentTarget.value;
                        const platform = demoPlatforms.find((option) => option === value);
                        if (platform) onNamingChange({ platform });
                      }}
                    >
                      {demoPlatforms.map((platform) => (
                        <option key={platform}>{platform}</option>
                      ))}
                    </select>
                  </label>
                  <div className="cs2-field">
                    <label className="cs2-field">
                      <span>用于命名的时间</span>
                      <input
                        type="datetime-local"
                        min="0001-01-01T00:00"
                        max="9999-12-31T23:59"
                        value={timeDraft ?? naming.matchTime.replace(/_(\d{2})(\d{2})$/u, "T$1:$2")}
                        aria-invalid={timeDraft !== null || undefined}
                        onChange={(event) => {
                          const { value, validity } = event.currentTarget;
                          const matchTime = value.replace("T", "_").replace(":", "");
                          if (!validity.valid || !validMatchTime(matchTime)) {
                            setTimeDraft(value);
                            return;
                          }
                          setTimeDraft(null);
                          onNamingChange({ matchTime, timeSource: null });
                        }}
                      />
                      <small className="cs2-quiet">
                        {timeDraft !== null
                          ? "请填写有效的比赛时间。"
                          : naming.timeSource
                            ? timeSourceLabels[naming.timeSource]
                            : "手动填写"}
                      </small>
                    </label>
                    {timeDraft !== null && (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="justify-self-start"
                        onClick={() => setTimeDraft(null)}
                      >
                        还原命名时间
                      </Button>
                    )}
                  </div>
                </div>
              </>
            ) : (
              <p className="cs2-quiet">打开 Demo 后可设置平台和用于命名的时间。</p>
            )}
          </fieldset>
        </section>

        <section className="cs2-settings-group" aria-labelledby="cs2-settings-advanced">
          <h2 id="cs2-settings-advanced" ref={advanced} tabIndex={-1}>
            高级
          </h2>
          <fieldset disabled={busy} className="cs2-fields cs2-settings-fields">
            <legend className="sr-only">高级选项</legend>
            <div className="cs2-field">
              {!editingCrosshair && <span>我的准星分享码</span>}
              {editingCrosshair && (
                <>
                  <label className="cs2-field">
                    <span>我的准星分享码</span>
                    <input
                      ref={crosshairInput}
                      type="password"
                      autoComplete="off"
                      autoCapitalize="off"
                      spellCheck={false}
                      maxLength={64}
                      disabled={savingCrosshair}
                      aria-describedby={crosshairHelp}
                      aria-invalid={draft === "invalid" || undefined}
                      onChange={(event) => {
                        const { value } = event.currentTarget;
                        setDraft(
                          value === ""
                            ? "empty"
                            : !value.trim()
                              ? "blank"
                              : normalizeCrosshairCode(value)
                                ? "valid"
                                : "invalid",
                        );
                        setCrosshairSaveFailed(false);
                      }}
                    />
                  </label>
                  <small
                    id={crosshairHelp}
                    className={draft === "invalid" ? "cs2-problem" : "cs2-quiet"}
                  >
                    {draft === "invalid"
                      ? "分享码格式不正确。请检查 CSGO- 开头的旧格式，或 CS 开头的新格式。"
                      : "保存后，仅在录像准星缺失或应用失败时使用。"}
                  </small>
                </>
              )}
              <div className="cs2-settings-crosshair-actions">
                <span className="cs2-quiet" role="status">
                  {crosshairSaved ? "已设置" : "未设置"}
                </span>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={editingCrosshair && (draft !== "valid" || savingCrosshair)}
                  onClick={() => {
                    if (editingCrosshair) void saveCrosshair(false);
                    else setEditingCrosshair(true);
                  }}
                >
                  {editingCrosshair ? "保存分享码" : "设置准星分享码"}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={savingCrosshair || (!crosshairSaved && draft === "empty")}
                  onClick={() => void saveCrosshair(true)}
                >
                  清除分享码
                </Button>
                {editingCrosshair && (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={savingCrosshair}
                    onClick={() => {
                      setDraft("empty");
                      setEditingCrosshair(false);
                      setCrosshairSaveFailed(false);
                    }}
                  >
                    取消编辑
                  </Button>
                )}
              </div>
              {crosshairSaveFailed && (
                <small className="cs2-problem" role="alert">
                  未能保存准星设置，请重试。
                </small>
              )}
            </div>
            <div className="cs2-field">
              <div className="cs2-field">
                <label htmlFor={victimAfterId}>受害者死亡后的秒数</label>
                <input
                  id={victimAfterId}
                  type="number"
                  min={0}
                  step="any"
                  value={secondsDraft ?? settings.victimAfter}
                  disabled={!settings.victimCompilation}
                  aria-describedby={victimAfterHelp}
                  aria-invalid={secondsDraft !== null || undefined}
                  onChange={(event) => {
                    const { value, validity } = event.currentTarget;
                    if (!validity.valid || value === "") {
                      setSecondsDraft(value);
                      return;
                    }
                    setSecondsDraft(null);
                    onChange({ victimAfter: value });
                  }}
                />
                <small id={victimAfterHelp} className="cs2-quiet">
                  {settings.victimCompilation
                    ? secondsDraft !== null
                      ? "请填写非负秒数。"
                      : "死亡前固定为 3 秒。"
                    : "需先在录制步骤开启受害者视角"}
                </small>
              </div>
              {(secondsDraft !== null || secondsSaving) && (
                <Button
                  size="sm"
                  variant="ghost"
                  className="justify-self-start"
                  onClick={() => {
                    setSecondsDraft(null);
                    onChange({ victimAfter: savedVictimAfter });
                  }}
                >
                  还原秒数
                </Button>
              )}
            </div>
            <label className="cs2-check-row">
              <input
                type="checkbox"
                checked={settings.keepRaw}
                onChange={(event) => onChange({ keepRaw: event.currentTarget.checked })}
              />
              <span>保留原始 TGA / WAV</span>
            </label>
          </fieldset>
        </section>
      </div>
    </main>
  );
}
