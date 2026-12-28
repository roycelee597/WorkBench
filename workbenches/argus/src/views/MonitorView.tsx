import { HistoryView } from "./HistoryView";
import { ServicesView, StartupView } from "./InventoryView";
import type { MonitorData, MonitorOptions, MonitorPage } from "./monitor-data";
import { PerformanceView } from "./PerformanceView";
import { ProcessesView } from "./ProcessesView";
import type { LiveSample } from "./readings";
import "./views.css";

export interface MonitorViewProps {
  page: Exclude<MonitorPage, "connections">;
  data: MonitorData;
  options: MonitorOptions;
  onOptionsChange: (options: Partial<MonitorOptions>) => void;
  samples: readonly LiveSample[];
}

export function MonitorView({ page, data, options, onOptionsChange, samples }: MonitorViewProps) {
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
