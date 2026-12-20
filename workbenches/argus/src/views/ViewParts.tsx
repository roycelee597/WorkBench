import { BatteryMedium, Cpu, Gpu, HardDrive, MemoryStick, Network, Search } from "lucide-react";
import type { ReactNode } from "react";
import type { Parameter } from "./readings";

export const deviceIcons = {
  cpu: Cpu,
  memory: MemoryStick,
  disk: HardDrive,
  network: Network,
  gpu: Gpu,
  battery: BatteryMedium,
} as const;

export function EmptyView({ children }: { children: ReactNode }) {
  return <p className="monitor-empty">{children}</p>;
}

export function Parameters({ items }: { items: Parameter[] }) {
  return (
    <dl className="monitor-parameters">
      {items.map(([label, value]) =>
        value === undefined ? null : (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ),
      )}
    </dl>
  );
}

export function SearchBox({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <label className="monitor-search">
      <Search size={14} aria-hidden />
      <input
        type="search"
        aria-label={label}
        placeholder={label}
        value={value}
        onChange={(event) => onChange(event.currentTarget.value)}
        maxLength={120}
      />
    </label>
  );
}
