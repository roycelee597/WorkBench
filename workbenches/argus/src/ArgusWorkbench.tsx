import { useState } from "react";
import { Activity, Clock, Layers, List, RefreshCw, Server, Zap } from "lucide-react";
import { Button, Tabs, TabsContent, TabsList, TabsTrigger } from "@workbench/ui";
import { argusApi, type ArgusApi } from "./api";
import { useMonitor } from "./use-monitor";
import { initialMonitorOptions, MonitorView, type MonitorPage } from "./views";

const tabs = [
  { page: "processes", label: "进程", icon: List },
  { page: "performance", label: "性能", icon: Activity },
  { page: "history", label: "历史", icon: Clock },
  { page: "services", label: "服务", icon: Server },
  { page: "startup", label: "启动", icon: Zap },
] as const;

export function ArgusWorkbench({ api = argusApi }: { api?: ArgusApi }) {
  const [page, setPage] = useState<MonitorPage>("processes");
  const [options, setOptions] = useState(initialMonitorOptions);
  const { failure, loading, data, refresh } = useMonitor(api, page, options);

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
        {page !== "processes" && page !== "performance" && (
          <Button variant="outline" size="sm" onClick={refresh} disabled={loading}>
            <RefreshCw size={14} aria-hidden="true" />
            刷新
          </Button>
        )}
      </div>
      {failure && (
        <div className="argus-notice" role="alert">
          {failure}
          <Button size="sm" variant="outline" onClick={refresh} disabled={loading}>
            重试
          </Button>
        </div>
      )}
      <TabsContent value={page} className="argus-panel">
        {!data && !failure ? (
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
