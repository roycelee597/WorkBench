import { useEffect, useRef, useState } from "react";
import { AppIcon, Badge, Button, Dialog, EmptyState, SettingsRow, Spinner } from "@workbench/ui";
import type { SettingsModuleNavigation } from "@workbench/general";
import { CS2_MODULE_ID, type ModuleManifest } from "@workbench/manifest";
import type { ModulePermission } from "./bridge";
import { argusModuleId, moduleApi, type ModuleRecord } from "./module-api";
import { describeModuleError, type useModules } from "./use-modules";
import { FINANCE_WORKBENCH } from "../core/finance/finance-target";
import { MonitorEnhancedData } from "./MonitorEnhancedData";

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

const officialModules: {
  id: string;
  name: string;
  action: string;
  icon?: string;
  accent?: string;
}[] = [
  { id: FINANCE_WORKBENCH, name: "金融指标", action: "安装官方金融模块" },
  { id: CS2_MODULE_ID, name: "CS2 高光录制", action: "安装官方 CS2 模块" },
  {
    id: argusModuleId,
    name: "系统监控",
    action: "安装官方系统监控模块",
    icon: "bar-chart",
    accent: "teal",
  },
];

function permissionName(permission: ModulePermission) {
  return permissionNames[permission] ?? permission;
}

type Approval =
  | { kind: "install"; ticket: string; manifest: ModuleManifest }
  | { kind: "uninstall"; record: ModuleRecord }
  | { kind: "revoke"; record: ModuleRecord; permission: ModulePermission };

function cleanupItems(manifest: ModuleManifest) {
  if (manifest.id === argusModuleId)
    return [
      "系统监控模块文件、本地引擎、缓存和运行日志",
      "系统监控模块保存的设置和本机历史记录",
      "已安装的增强数据服务，Windows 将请求管理员授权",
    ];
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

function InstalledModuleDetail({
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
  const { manifest } = record;
  return (
    <div className="space-y-5">
      <SettingsRow
        leading={<AppIcon icon={manifest.icon} accent={manifest.accent} />}
        title={manifest.id}
        description={`版本 ${manifest.version}`}
        trailing={
          <>
            <Badge variant="success">已安装</Badge>
            {manifest.engine && <Badge variant="warning">完全信任</Badge>}
          </>
        }
        className="bg-card"
      />
      <section aria-labelledby="module-permissions-title">
        <h2 className="settings-group-title" id="module-permissions-title">
          权限
        </h2>
        {manifest.permissions.length ? (
          <ul className="settings-group-rows">
            {manifest.permissions.map((permission) => (
              <li key={permission}>
                <SettingsRow
                  title={permissionName(permission)}
                  trailing={
                    record.grants.includes(permission) ? (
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
                      <span className="text-compact text-muted-foreground">已撤销</span>
                    )
                  }
                />
              </li>
            ))}
          </ul>
        ) : (
          <EmptyState icon={<AppIcon icon="layout-grid" />} message="此模块没有额外权限。" />
        )}
      </section>
      {manifest.id === argusModuleId && <MonitorEnhancedData location="settings" />}
      <section
        className="flex flex-wrap justify-end gap-2 border-t border-divider pt-3"
        aria-label="模块操作"
      >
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
      </section>
    </div>
  );
}

export function ModuleManager({
  catalog,
  generalHidden,
  onGeneralVisibility,
  onFinanceSettings,
  navigation,
}: {
  catalog: ReturnType<typeof useModules>;
  generalHidden: boolean;
  navigation: SettingsModuleNavigation;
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
          navigation.onCloseDetail(requested.record.manifest.id);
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
  const detail = catalog.modules.find(({ manifest }) => manifest.id === navigation.detailId);
  return (
    <>
      {navigation.detailId ? (
        detail ? (
          <InstalledModuleDetail
            record={detail}
            busy={busy}
            onFinanceSettings={onFinanceSettings}
            onUninstall={() => setApproval({ kind: "uninstall", record: detail })}
            onRevoke={(permission) => setApproval({ kind: "revoke", record: detail, permission })}
          />
        ) : (
          <EmptyState icon={<AppIcon icon="layout-grid" />} message="此模块已不在安装列表中。" />
        )
      ) : (
        <div className="space-y-5">
          <div className="flex justify-end">
            <Button size="sm" disabled={busy || catalog.loading} onClick={() => previewInstall()}>
              安装本地 .wbpkg
            </Button>
          </div>
          <section aria-labelledby="installed-modules-title">
            <h2 className="settings-group-title" id="installed-modules-title">
              工作台
            </h2>
            <div className="settings-group-rows">
              <SettingsRow
                leading={<AppIcon icon="layout-dashboard" accent="blue" />}
                title="综合工作台"
                description={`核心功能 · ${generalHidden ? "入口已隐藏" : "入口已显示"}`}
                trailing={
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void run(() => onGeneralVisibility(!generalHidden))}
                  >
                    {generalHidden ? "显示入口" : "隐藏入口"}
                  </Button>
                }
              />
              {catalog.modules.map(({ manifest }) => (
                <SettingsRow
                  key={manifest.id}
                  leading={<AppIcon icon={manifest.icon} accent={manifest.accent} />}
                  title={manifest.name}
                  description={manifest.id}
                  value={manifest.version}
                  trailing={<Badge variant="success">已安装</Badge>}
                  disabled={busy}
                  onClick={() => navigation.onOpenDetail({ id: manifest.id, name: manifest.name })}
                />
              ))}
            </div>
            {catalog.loading && (
              <p role="status" className="flex items-center gap-2 py-3 text-muted-foreground">
                <Spinner />
                正在读取模块…
              </p>
            )}
            {!catalog.loading && !catalog.error && !catalog.modules.length && (
              <EmptyState icon={<AppIcon icon="layout-grid" />} message="还未安装模块。" />
            )}
          </section>
          {!catalog.loading && !catalog.error && (
            <div className="settings-group-rows">
              {officialModules
                .filter(
                  ({ id }) =>
                    !catalog.pending.includes(id) &&
                    !catalog.modules.some(({ manifest }) => manifest.id === id),
                )
                .map(({ id, name, action, icon, accent }) => (
                  <SettingsRow
                    key={id}
                    title={name}
                    description={
                      <>
                        官方模块 · 安装包内置资源
                        {catalog.officialErrors[id] && (
                          <span role="alert" className="block text-destructive">
                            {catalog.officialErrors[id]}
                          </span>
                        )}
                      </>
                    }
                    leading={<AppIcon icon={icon} accent={accent} />}
                    value="未安装"
                    trailing={
                      <Button
                        size="sm"
                        disabled={busy}
                        onClick={() => {
                          if (id !== FINANCE_WORKBENCH) {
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
                    }
                  />
                ))}
            </div>
          )}
          {catalog.pending.length > 0 && (
            <div className="settings-group-rows">
              {catalog.pending.map((id) => (
                <SettingsRow
                  key={id}
                  title={id}
                  leading={<AppIcon />}
                  value={<Badge variant="warning">清理待完成</Badge>}
                  trailing={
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
                  }
                />
              ))}
            </div>
          )}
        </div>
      )}
      {(problem || catalog.error) && (
        <div role="alert" className="mt-3 flex flex-wrap items-center justify-between gap-2">
          <span className="text-sm text-destructive">{problem ?? catalog.error}</span>
          {catalog.error && (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void run(catalog.refresh)}
            >
              刷新列表
            </Button>
          )}
        </div>
      )}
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
            {approval.record.manifest.id === argusModuleId && (
              <p className="mt-2 text-sm">
                如果已开启增强数据，Windows 会请求管理员授权以卸载磁盘采集服务。
              </p>
            )}
          </>
        )}
        {approval?.kind === "revoke" && (
          <div className="mt-4 text-sm">{permissionName(approval.permission)}</div>
        )}
      </Dialog>
    </>
  );
}
