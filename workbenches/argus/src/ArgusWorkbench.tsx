import { useState } from "react";
import { Activity, Clock, Layers, List, Network, RefreshCw, Server, Zap } from "lucide-react";
import { Button, Tabs, TabsContent, TabsList, TabsTrigger } from "@workbench/ui";
import { argusApi, type ArgusApi } from "./api";
import { ProgramMetadataProvider } from "./program-metadata";
import { useMonitor } from "./use-monitor";
import { useMonitorOptions } from "./use-monitor-options";
import { MonitorView, type MonitorPage } from "./views";
import { ConnectionsView } from "./views/ConnectionsView";
import { LiveChartVisibility } from "./views/live-chart-visibility";
import { useLiveSamples } from "./views/use-live-samples";

const tabs = [
  { page: "processes", label: "进程", icon: List },
  { page: "performance", label: "性能", icon: Activity },
  { page: "history", label: "历史", icon: Clock },
  { page: "connections", label: "连接", icon: Network },
  { page: "services", label: "服务", icon: Server },
  { page: "startup", label: "启动", icon: Zap },
] as const;

export function ArgusWorkbench({ api = argusApi }: { api?: ArgusApi }) {
  const [page, setPage] = useState<MonitorPage>("processes");
  const { options, changeOptions } = useMonitorOptions(api.processPreferences);
  const monitor = useMonitor(api, page, options);
  const { failure, loading, data, refresh } = monitor;
  const samples = useLiveSamples(monitor.liveData, monitor.liveIntervalMs);

  return (
    <LiveChartVisibility.Provider value={monitor.liveVisible}>
      <ProgramMetadataProvider source={monitor.programMetadata} active={monitor.liveVisible}>
        <Tabs
          className="argus-layout"
          value={page}
          onValueChange={(value) => {
            const tab = tabs.find((entry) => entry.page === value);
            if (!tab || tab.page === page) return;
            if (page === "connections") monitor.leaveConnections();
            setPage(tab.page);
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
            {page !== "processes" && page !== "performance" && page !== "connections" && (
              <Button variant="outline" size="sm" onClick={refresh} disabled={loading}>
                <RefreshCw size={14} aria-hidden="true" />
                刷新
              </Button>
            )}
          </div>
          {failure && (
            <div className="argus-notice" role="alert">
              <span>{page === "connections" ? `读取连接与端口失败。${failure}` : failure}</span>
              <Button size="sm" variant="outline" onClick={refresh} disabled={loading}>
                重试
              </Button>
            </div>
          )}
          <TabsContent value={page} className="argus-panel">
            {page === "connections" ? (
              <div className="argus-view">
                <ConnectionsView
                  rows={data?.connections?.rows ?? null}
                  paused={monitor.connectionsPaused}
                  loading={loading}
                  onPauseChange={monitor.changeConnectionsPaused}
                  onRefresh={refresh}
                  onInspect={monitor.inspectConnectionProcess}
                  onCloseDetail={monitor.closeConnectionDetail}
                  detail={monitor.connectionDetail}
                  samples={samples}
                />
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
                  samples={samples}
                  options={options}
                  onOptionsChange={changeOptions}
                />
              </div>
            ) : null}
          </TabsContent>
        </Tabs>
      </ProgramMetadataProvider>
    </LiveChartVisibility.Provider>
  );
}
