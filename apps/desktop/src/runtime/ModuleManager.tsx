import { useEffect, useId, useRef, useState } from "react";
import { AppIcon, Badge, Button, Dialog, Section, Spinner } from "@workbench/ui";
import { CS2_MODULE_ID, type ModuleManifest } from "@workbench/manifest";
import type { ModulePermission } from "./bridge";
import { moduleApi, type ModuleRecord } from "./module-api";
import { describeModuleError, type useModules } from "./use-modules";
import { FINANCE_WORKBENCH } from "../core/finance/finance-target";

const permissionNames: Record<string, string> = {
  storage: "读取和写入模块自己的存储",
  notifications: "显示软件内通知",
  "reminders:read": "读取提醒事项",
  "reminders:write": "创建或修改本模块的提醒事项",
  "calendar:read": "读取日程",
  "calendar:write": "创建或修改本模块的日程",
  "memos:read": "读取备忘录",
  "memos:write": "创建或修改本模块的备忘录",
  "dialog.open": "通过文件选择框取得路径授权",
  engine: "启动和管理本地引擎",
  finance: "读取金融指标并管理金融设置、阈值和凭据",
  "engine.exec_paths": "经确认后把已选路径作为可执行路径传给引擎",
};

const officialModules = [
  { id: FINANCE_WORKBENCH, name: "金融指标", action: "安装官方金融模块" },
  { id: CS2_MODULE_ID, name: "CS2 高光录制", action: "安装官方 CS2 模块" },
];

function permissionName(permission: ModulePermission) {
  return permissionNames[permission] ?? permission;
}

type Approval =
  | { kind: "install"; ticket: string; manifest: ModuleManifest }
  | { kind: "uninstall"; record: ModuleRecord }
  | { kind: "revoke"; record: ModuleRecord; permission: ModulePermission };

function cleanupItems(manifest: ModuleManifest) {
  if (manifest.id === CS2_MODULE_ID)
    return ["CS2 模块文件、本地引擎、缓存和运行日志", "CS2 模块保存的路径授权、界面选项和其他设置"];
  if (manifest.id === FINANCE_WORKBENCH)
    return [
      "金融模块文件、本地引擎及运行日志",
      "金融行情缓存和数据库",
      "金融阈值、提醒评估状态与金融提醒内容",
      "金融模块的设置与图表偏好",
      "Windows 凭据管理器中的 Tushare token",
    ];
  const cleanup = manifest.uninstall;
  return [
    "模块文件、本地引擎、缓存和模块 storage",
    "模块私有数据库及本模块写入的共享内容",
    "Windows 凭据管理器中的模块凭据",
    "模块设置、快捷键和 AI 动作注册",
    ...(cleanup?.credentials?.length
      ? [`声明凭据服务：${cleanup.credentials.map(({ service }) => service).join("、")}`]
      : []),
    ...(cleanup?.tables?.length ? [`声明的私有数据表：${cleanup.tables.join("、")}`] : []),
    ...(cleanup?.settingsPrefixes?.length
      ? [`声明的设置项前缀：${cleanup.settingsPrefixes.join("、")}`]
      : []),
  ];
}

function InstalledModule({
  record,
  busy,
  onFinanceSettings,
  onUninstall,
  onRevoke,
}: {
  record: ModuleRecord;
  busy: boolean;
  onFinanceSettings: (() => void) | undefined;
  onUninstall: () => void;
  onRevoke: (permission: ModulePermission) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const permissionsId = useId();
  const { manifest } = record;
  return (
    <article className="border-t border-border py-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="flex min-w-28 flex-1 items-center gap-3">
          <AppIcon icon={manifest.icon} accent={manifest.accent} />
          <div className="min-w-0">
            <h3 className="truncate font-medium" title={manifest.name}>
              {manifest.name}
            </h3>
            <p className="truncate text-xs text-muted-foreground" title={manifest.id}>
              {manifest.id}
            </p>
          </div>
        </div>
        <span className="text-compact tabular-nums text-muted-foreground">{manifest.version}</span>
        <Badge variant="success">已安装</Badge>
        {manifest.engine && <Badge variant="warning">完全信任</Badge>}
        <div className="flex flex-wrap items-center gap-2">
          {manifest.permissions.length > 0 && (
            <Button
              size="sm"
              variant="ghost"
              aria-expanded={expanded}
              aria-controls={permissionsId}
              onClick={() => setExpanded(!expanded)}
            >
              权限（{manifest.permissions.length}）
            </Button>
          )}
          {manifest.id === FINANCE_WORKBENCH && onFinanceSettings && (
            <Button size="sm" variant="outline" disabled={busy} onClick={onFinanceSettings}>
              金融设置
            </Button>
          )}
          <Button
            size="sm"
            variant="outline"
            className="text-destructive"
            disabled={busy}
            onClick={onUninstall}
          >
            卸载
          </Button>
        </div>
      </div>
      {manifest.permissions.length > 0 && (
        <ul
          id={permissionsId}
          hidden={!expanded}
          className="mt-3 space-y-1 rounded-md bg-muted p-2"
        >
          {manifest.permissions.map((permission) => (
            <li
              key={permission}
              className="flex min-h-8 flex-wrap items-center justify-between gap-2 px-2 text-compact"
            >
              <span>{permissionName(permission)}</span>
              {record.grants.includes(permission) ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  aria-label={`撤销：${permissionName(permission)}`}
                  onClick={() => onRevoke(permission)}
                >
                  撤销
                </Button>
              ) : (
                <span className="text-muted-foreground">已撤销</span>
              )}
            </li>
          ))}
        </ul>
      )}
    </article>
  );
}

export function ModuleManager({
  catalog,
  generalHidden,
  onGeneralVisibility,
  onFinanceSettings,
}: {
  catalog: ReturnType<typeof useModules>;
  generalHidden: boolean;
  onGeneralVisibility: (hidden: boolean) => Promise<void>;
  onFinanceSettings?: () => void;
}) {
  const [approval, setApproval] = useState<Approval | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const stagedTicket = useRef<string | null>(null);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      const ticket = stagedTicket.current;
      stagedTicket.current = null;
      if (ticket) void moduleApi.discard(ticket).catch(() => undefined);
    };
  }, []);
  async function run(action: () => Promise<void>) {
    setBusy(true);
    setProblem(null);
    try {
      await action();
    } catch (error) {
      setProblem(describeModuleError(error, "操作失败，请重试"));
    } finally {
      setBusy(false);
    }
  }
  function previewInstall(officialId?: string) {
    void run(async () => {
      const preview = await moduleApi.preview(officialId);
      if (!preview) return;
      if (!mounted.current) {
        await moduleApi.discard(preview.ticket);
        return;
      }
      stagedTicket.current = preview.ticket;
      setApproval({ kind: "install", ...preview });
    });
  }
  function cancelApproval() {
    if (busy || !approval) return;
    const requested = approval;
    setApproval(null);
    if (requested.kind === "install") {
      stagedTicket.current = null;
      void run(() => moduleApi.discard(requested.ticket));
    }
  }
  function submitApproval() {
    if (busy || !approval) return;
    const requested = approval;
    setApproval(null);
    if (requested.kind === "install") stagedTicket.current = null;
    void run(async () => {
      if (requested.kind === "install") {
        try {
          await moduleApi.install(requested.ticket);
        } finally {
          await moduleApi.discard(requested.ticket).catch(() => undefined);
          await catalog.refresh().catch(() => undefined);
        }
      } else if (requested.kind === "uninstall") {
        try {
          await moduleApi.uninstall(requested.record.manifest.id);
        } finally {
          await catalog.refresh().catch(() => undefined);
        }
      } else {
        try {
          await moduleApi.revoke(requested.record.manifest.id, requested.permission);
        } finally {
          await catalog.refresh().catch(() => undefined);
        }
      }
    });
  }
  const manifest = approval?.kind === "install" ? approval.manifest : approval?.record.manifest;
  return (
    <Section
      id="module-management"
      title="模块管理"
      actions={
        <Button size="sm" disabled={busy || catalog.loading} onClick={() => previewInstall()}>
          安装本地 .wbpkg
        </Button>
      }
    >
      <div>
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border py-3">
          <div className="flex min-w-0 items-center gap-3">
            <AppIcon icon="layout-dashboard" accent="blue" />
            <div>
              <h3 className="font-medium">综合工作台</h3>
              <p className="text-compact text-muted-foreground">
                核心功能 · {generalHidden ? "入口已隐藏" : "入口已显示"}
              </p>
            </div>
          </div>
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void run(() => onGeneralVisibility(!generalHidden))}
          >
            {generalHidden ? "显示入口" : "隐藏入口"}
          </Button>
        </div>
        {catalog.loading && (
          <p role="status" className="flex items-center gap-2 py-3 text-muted-foreground">
            <Spinner />
            正在读取模块…
          </p>
        )}
        {!catalog.loading &&
          !catalog.error &&
          officialModules
            .filter(
              ({ id }) =>
                !catalog.pending.includes(id) &&
                !catalog.modules.some(({ manifest }) => manifest.id === id),
            )
            .map(({ id, name, action }) => (
              <div
                key={id}
                className="flex flex-wrap items-center justify-between gap-3 border-t border-border py-3"
              >
                <div className="flex min-w-0 items-center gap-3">
                  <AppIcon />
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="font-medium">{name}</h3>
                      <Badge>未安装</Badge>
                    </div>
                    <p className="text-xs text-muted-foreground">官方模块 · 安装包内置资源</p>
                    {catalog.officialErrors[id] && (
                      <p role="alert" className="text-destructive">
                        {catalog.officialErrors[id]}
                      </p>
                    )}
                  </div>
                </div>
                <Button
                  size="sm"
                  disabled={busy}
                  onClick={() => {
                    if (id === CS2_MODULE_ID) {
                      previewInstall(id);
                      return;
                    }
                    void run(async () => {
                      await moduleApi.reinstallFinance();
                      await catalog.refresh();
                    });
                  }}
                >
                  {action}
                </Button>
              </div>
            ))}
        {!catalog.loading && !catalog.error && !catalog.modules.length && (
          <p className="py-3 text-muted-foreground">还未安装模块。</p>
        )}
        {catalog.modules.map((record) => (
          <InstalledModule
            key={record.manifest.id}
            record={record}
            busy={busy}
            onFinanceSettings={onFinanceSettings}
            onUninstall={() => setApproval({ kind: "uninstall", record })}
            onRevoke={(permission) => setApproval({ kind: "revoke", record, permission })}
          />
        ))}
        {catalog.pending.map((id) => (
          <div
            key={id}
            className="flex flex-wrap items-center justify-between gap-3 border-t border-border py-3"
          >
            <div className="flex min-w-0 items-center gap-2">
              <AppIcon />
              <span className="truncate" title={id}>
                {id}
              </span>
              <Badge variant="warning">清理待完成</Badge>
            </div>
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  try {
                    await moduleApi.uninstall(id);
                  } finally {
                    await catalog.refresh().catch(() => undefined);
                  }
                })
              }
            >
              继续清理
            </Button>
          </div>
        ))}
        {(problem || catalog.error) && (
          <div role="alert" className="mt-3 flex flex-wrap items-center justify-between gap-2">
            <span className="text-sm text-destructive">{problem ?? catalog.error}</span>
            {catalog.error && (
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => void run(catalog.refresh)}
              >
                刷新列表
              </Button>
            )}
          </div>
        )}
      </div>
      <Dialog
        open={approval !== null}
        onOpenChange={(open) => {
          if (!open) cancelApproval();
        }}
        title={
          approval?.kind === "install"
            ? "确认安装模块"
            : approval?.kind === "revoke"
              ? "确认撤销权限"
              : "确认彻底卸载模块"
        }
        description={manifest ? `${manifest.name} · ${manifest.id} · ${manifest.version}` : ""}
        footer={
          <>
            <Button variant="outline" autoFocus disabled={busy} onClick={cancelApproval}>
              取消
            </Button>
            <Button disabled={busy} onClick={submitApproval}>
              {approval?.kind === "install"
                ? "同意并安装"
                : approval?.kind === "revoke"
                  ? "撤销权限"
                  : "彻底卸载"}
            </Button>
          </>
        }
      >
        {approval?.kind === "install" && (
          <>
            {approval.manifest.engine && (
              <div className="mt-4 rounded-lg border border-destructive p-3 text-sm" role="alert">
                <strong className="text-destructive">完全信任：此模块包含本地引擎</strong>
                <div>
                  引擎以当前 Windows 用户身份运行，可以访问本机文件和其他资源。仅安装你信任的模块。
                </div>
                <div className="mt-2 break-all font-mono text-xs">
                  SHA-256 {approval.manifest.engine.sha256}
                </div>
              </div>
            )}
            <ul className="mt-4 list-disc space-y-1 pl-5 text-sm">
              {approval.manifest.permissions.length ? (
                approval.manifest.permissions.map((permission) => (
                  <li key={permission}>{permissionName(permission)}</li>
                ))
              ) : (
                <li>没有额外权限</li>
              )}
            </ul>
          </>
        )}
        {approval?.kind === "uninstall" && (
          <>
            <ul className="mt-4 list-disc space-y-1 pl-5 text-sm">
              {cleanupItems(approval.record.manifest).map((item) => (
                <li key={item} className="break-all">
                  {item}
                </li>
              ))}
            </ul>
            <div className="mt-3 text-sm font-semibold text-destructive">
              删除后无法恢复这些内容。
            </div>
            {approval.record.manifest.id === CS2_MODULE_ID && (
              <p className="mt-2 text-sm">
                保留你选择的 .dem、成品目录、工作目录及其中的视频和其他文件。
              </p>
            )}
          </>
        )}
        {approval?.kind === "revoke" && (
          <div className="mt-4 text-sm">{permissionName(approval.permission)}</div>
        )}
      </Dialog>
    </Section>
  );
}
