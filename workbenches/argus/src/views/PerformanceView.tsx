import { useState } from "react";
import { LiveTrendChart } from "./LiveTrendChart";
import type { MonitorData } from "./monitor-data";
import { benchmarkTone, devices, logicalProcessorKey, percent } from "./readings";
import type { LiveSample } from "./readings";
import { deviceIcons, EmptyView, Parameters } from "./ViewParts";

export function PerformanceView({
  data,
  samples,
}: {
  data: MonitorData;
  samples: readonly LiveSample[];
}) {
  const [selected, setSelected] = useState("cpu");
  const available = devices(data.overview);
  const device = available.find((item) => item.id === selected) ?? available[0];
  const logicalProcessors =
    device?.kind === "cpu" ? data.overview?.cpu?.logicalProcessorPercents : undefined;
  return (
    <section className="monitor-view monitor-performance">
      <aside className="monitor-panel monitor-device-list" aria-label="性能设备">
        <header className="monitor-panel__header">
          <h2>设备</h2>
        </header>
        {available.length ? (
          <ul>
            {available.map((item) => {
              const Icon = deviceIcons[item.kind];
              return (
                <li key={item.id}>
                  <button
                    type="button"
                    aria-pressed={item.id === device?.id}
                    data-tone={item.tone}
                    onClick={() => setSelected(item.id)}
                  >
                    <Icon className="monitor-device-icon" size={17} aria-hidden />
                    <span className="monitor-device-title">
                      <strong>{item.heading}</strong>
                      {item.name && <span title={item.name}>{item.name}</span>}
                    </span>
                    <span className="monitor-device-reading">{item.format(item.value)}</span>
                    <LiveTrendChart
                      label={`${item.heading}迷你曲线`}
                      samples={samples}
                      reading={item.id}
                      maximum={item.maximum}
                      tone={item.tone}
                      mini
                    />
                  </button>
                </li>
              );
            })}
          </ul>
        ) : (
          <EmptyView>暂无设备数据。</EmptyView>
        )}
      </aside>
      {device && (
        <section
          className="monitor-panel monitor-device-detail"
          data-tone={device.tone}
          aria-label={`${device.heading}性能详情`}
        >
          <header>
            <div>
              <h2>{device.heading}</h2>
              {device.name && <p>{device.name}</p>}
            </div>
            <strong>{device.format(device.value)}</strong>
          </header>
          <div className="monitor-device-detail__content">
            <h3>最近采样</h3>
            <LiveTrendChart
              label={`${device.heading}性能曲线`}
              samples={samples}
              reading={device.id}
              maximum={device.maximum}
              tone={device.tone}
              format={device.format}
            />
            {logicalProcessors?.length ? (
              <>
                <h3>逻辑处理器</h3>
                <dl className="monitor-core-grid">
                  {logicalProcessors.map((usage, index) => (
                    <div key={index}>
                      <dt>CPU {index}</dt>
                      <dd>
                        <strong>{percent(usage)}</strong>
                        <LiveTrendChart
                          label={`CPU ${index} 最近曲线`}
                          samples={samples}
                          reading={logicalProcessorKey(index)}
                          tone={benchmarkTone.cpu}
                          maximum={100}
                          mini
                        />
                      </dd>
                    </div>
                  ))}
                </dl>
              </>
            ) : null}
            <h3>详细参数</h3>
            <Parameters items={device.parameters} />
          </div>
        </section>
      )}
    </section>
  );
}
