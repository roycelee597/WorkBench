import { useState } from "react";
import {
  Activity,
  ChartNoAxesCombined,
  Clock,
  Layers,
  List,
  RefreshCw,
  Server,
  Zap,
} from "lucide-react";
import { Button, Tabs, TabsContent, TabsList, TabsTrigger } from "@workbench/ui";
import { argusApi, type ArgusApi, type ArgusStatus } from "./api";
import { useMonitor } from "./use-monitor";
import { initialMonitorOptions, MonitorView, type MonitorPage } from "./views";

const tabs = [
  { page: "processes", label: "进程", icon: List },
  { page: "performance", label: "性能", icon: Activity },
  { page: "history", label: "历史", icon: Clock },
  { page: "services", label: "服务", icon: Server },
  { page: "startup", label: "启动", icon: Zap },
] as const;

const guidance: Record<Exclude<ArgusStatus, "ready">, { title: string; description: string }> = {
  not_installed: {
    title: "尚未安装 Argus",
    description: "请从页头的「Argus 官方发布页」获取 Windows 安装版，安装后重新检测。",
  },
  not_running: {
    title: "Argus 未运行",
    description: "请先打开 Argus，再回到这里重新检测。",
  },
  ai_access_off: {
    title: "Argus 的 AI 访问未开启",
    description: "请在 Argus 的「设置 → AI 访问」中打开「允许 AI 客户端访问」，再重新检测。",
  },
  busy: {
    title: "Argus 正忙",
    description: "系统监控将在几秒后自动重新检测。",
  },
  version_mismatch: {
    title: "Argus 版本不一致",
    description: "请退出并重新启动 Argus，再回到这里重新检测。",
  },
};

export function ArgusWorkbench({ api = argusApi }: { api?: ArgusApi }) {
  const [page, setPage] = useState<MonitorPage>("processes");
  const [options, setOptions] = useState(initialMonitorOptions);
  const { status, failure, loading, data, refresh, detect } = useMonitor(api, page, options);

  const explanation =
    page === "history" && status !== "ready"
      ? failure
        ? { title: "系统监控暂时不可用", description: failure }
        : status
          ? guidance[status]
          : { title: "正在检测 Argus", description: "正在检查本机 Argus 的连接状态。" }
      : null;

  return (
    <Tabs
      className="argus-layout"
      value={page}
      onValueChange={(value) => {
        const tab = tabs.find((entry) => entry.page === value);
        if (tab) setPage(tab.page);
      }}
    >
      <div className="argus-navigation">
        <TabsList aria-label="系统监控页面" className="argus-tabs">
          {tabs.map(({ page: id, label, icon: Icon }) => (
            <TabsTrigger key={id} value={id}>
              <Icon size={15} aria-hidden="true" />
              {label}
            </TabsTrigger>
          ))}
        </TabsList>
        {page !== "processes" && page !== "performance" && !explanation && (
          <Button variant="outline" size="sm" onClick={refresh} disabled={loading}>
            <RefreshCw size={14} aria-hidden="true" />
            刷新
          </Button>
        )}
      </div>
      {failure && !explanation && (
        <div className="argus-notice" role="alert">
          {failure}
          <Button size="sm" variant="outline" onClick={page === "history" ? detect : refresh}>
            {page === "history" ? "重新检测" : "重试"}
          </Button>
        </div>
      )}
      <TabsContent value={page} className="argus-panel">
        {explanation ? (
          <div className="argus-guide">
            <section className="argus-guide-card" aria-labelledby="argus-guide-heading">
              <span className="argus-guide-icon" aria-hidden="true">
                <ChartNoAxesCombined size={26} />
              </span>
              <h1 id="argus-guide-heading">{explanation.title}</h1>
              <p>{explanation.description}</p>
              {(status || failure) && (
                <Button onClick={detect} disabled={loading}>
                  <RefreshCw aria-hidden="true" size={15} />
                  重新检测
                </Button>
              )}
            </section>
          </div>
        ) : !data && !failure ? (
          <div className="argus-loading" role="status">
            <Layers size={18} aria-hidden="true" />
            正在读取系统数据…
          </div>
        ) : data ? (
          <div className="argus-view">
            <MonitorView
              page={page}
              data={data}
              options={options}
              onOptionsChange={(next) => setOptions((previous) => ({ ...previous, ...next }))}
            />
          </div>
        ) : null}
      </TabsContent>
    </Tabs>
  );
}
