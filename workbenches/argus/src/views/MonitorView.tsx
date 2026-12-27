import { useEffect, useState } from "react";
import { HistoryView } from "./HistoryView";
import { ServicesView, StartupView } from "./InventoryView";
import type { MonitorData, MonitorOptions, MonitorPage } from "./monitor-data";
import { PerformanceView } from "./PerformanceView";
import { ProcessesView } from "./ProcessesView";
import { liveSample } from "./readings";
import type { LiveSample } from "./readings";
import "./views.css";

export interface MonitorViewProps {
  page: Exclude<MonitorPage, "connections">;
  data: MonitorData;
  options: MonitorOptions;
  onOptionsChange: (options: Partial<MonitorOptions>) => void;
}

export function MonitorView({ page, data, options, onOptionsChange }: MonitorViewProps) {
  const [samples, setSamples] = useState<LiveSample[]>([]);
  useEffect(() => {
    if (page !== "processes" && page !== "performance") return;
    const sample = liveSample(data, page === "processes");
    if (!sample) return;
    setSamples((previous) => {
      const latest = previous.at(-1);
      if (!latest || sample.timestamp > latest.timestamp) return [...previous.slice(-39), sample];
      if (sample.timestamp < latest.timestamp) return [sample];
      return [
        ...previous.slice(0, -1),
        { ...sample, values: { ...latest.values, ...sample.values } },
      ];
    });
  }, [data, page]);

  switch (page) {
    case "processes":
      return (
        <ProcessesView
          data={data}
          options={options}
          onOptionsChange={onOptionsChange}
          samples={samples}
        />
      );
    case "performance":
      return <PerformanceView data={data} samples={samples} />;
    case "history":
      return <HistoryView data={data} options={options} onOptionsChange={onOptionsChange} />;
    case "services":
      return <ServicesView data={data} options={options} onOptionsChange={onOptionsChange} />;
    case "startup":
      return <StartupView data={data} />;
  }
}
