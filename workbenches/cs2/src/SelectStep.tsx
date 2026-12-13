import { Button, EmptyState, IconButton, Tooltip } from "@workbench/ui";
import type { Highlight, Player, RecordingContent } from "./api";
import { hideShareCodes } from "./cs2-display";
import { WizardIcon } from "./WizardIcon";

const contentChoices = [
  { key: "highlights", label: "录制高光" },
  { key: "snipers", label: "全部狙杀" },
  { key: "kills", label: "全部击杀" },
] as const;
const xrayOverrideDescription = "已单独设置，与全局 X 光不同";

function rowTitle(row: Highlight) {
  const kind = row.types.includes("sniper") ? "狙杀" : row.types.includes("kill") ? "击杀" : "高光";
  return kind + " " + row.id;
}

export function SelectStep({
  players,
  playerId,
  content,
  busy,
  inspecting,
  rows,
  filter,
  types,
  typeName,
  selected,
  xray,
  xrayOverrides,
  empty,
  onPlayer,
  onContent,
  onFilter,
  onToggle,
  onXray,
  onSelectAll,
  onClear,
}: {
  players: Player[];
  playerId: string;
  content: RecordingContent;
  busy: boolean;
  inspecting: boolean;
  rows: Highlight[];
  filter: string;
  types: string[];
  typeName: (type: string) => string;
  selected: ReadonlySet<number>;
  xray: boolean;
  xrayOverrides: ReadonlyMap<number, boolean>;
  empty: string;
  onPlayer: (id: string) => void;
  onContent: (value: RecordingContent) => void;
  onFilter: (type: string) => void;
  onToggle: (id: number, value: boolean) => void;
  onXray: (id: number, value: boolean) => void;
  onSelectAll: () => void;
  onClear: () => void;
}) {
  const counts = new Map<string, number>();
  for (const player of players) counts.set(player.name, (counts.get(player.name) ?? 0) + 1);
  return (
    <section className="cs2-select-step" aria-label="选择片段">
      <div className="cs2-select-controls">
        <label className="cs2-field">
          <span>玩家</span>
          <select
            value={playerId}
            disabled={busy || !players.length}
            onChange={(event) => onPlayer(event.currentTarget.value)}
          >
            <option value="" disabled>
              {players.length ? "请选择玩家" : "未找到可选玩家"}
            </option>
            {players.map((player) => (
              <option key={player.steamid64} value={player.steamid64}>
                {hideShareCodes(player.name)}
                {(counts.get(player.name) ?? 0) > 1 ? " · " + player.steamid64 : ""}
              </option>
            ))}
          </select>
        </label>
        <fieldset className="cs2-content-choices" disabled={busy}>
          <legend>录什么</legend>
          {contentChoices.map(({ key, label }) => (
            <label className="cs2-content-choice" key={key} data-checked={content[key]}>
              <input
                type="checkbox"
                checked={content[key]}
                onChange={(event) => onContent({ ...content, [key]: event.currentTarget.checked })}
              />
              <span>{label}</span>
            </label>
          ))}
        </fieldset>
        <div className="cs2-clip-tools">
          <label className="cs2-field">
            <span>筛选类型</span>
            <select
              value={filter}
              disabled={busy || !types.length}
              onChange={(event) => onFilter(event.currentTarget.value)}
            >
              <option value="">全部类型</option>
              {types.map((type) => (
                <option key={type} value={type}>
                  {typeName(type)}
                </option>
              ))}
            </select>
          </label>
          <div className="cs2-button-group">
            <Button
              size="sm"
              variant="outline"
              disabled={busy || !rows.length}
              onClick={onSelectAll}
            >
              {filter ? "全选当前列表" : "全选"}
            </Button>
            <Button size="sm" variant="ghost" disabled={busy || !selected.size} onClick={onClear}>
              全不选
            </Button>
          </div>
        </div>
      </div>
      {rows.length ? (
        <ul className="cs2-clip-list" aria-label="片段列表">
          {rows.map((row) => {
            const effectiveXray = xrayOverrides.get(row.id) ?? xray;
            const differsFromGlobalXray = effectiveXray !== xray;
            const label = rowTitle(row);
            return (
              <li className="cs2-clip-row" key={row.id} data-checked={selected.has(row.id)}>
                <label className="cs2-clip-check">
                  <input
                    type="checkbox"
                    aria-label={"选择" + label}
                    checked={selected.has(row.id)}
                    disabled={busy}
                    onChange={(event) => onToggle(row.id, event.currentTarget.checked)}
                  />
                </label>
                <span className="cs2-clip-round">回合 {row.round}</span>
                <div className="cs2-clip-description">
                  <strong>
                    {label} · {row.types.map(typeName).join(" · ")}
                  </strong>
                  {row.tags.length > 0 && (
                    <span className="cs2-tags">{row.tags.map(typeName).join(" · ")}</span>
                  )}
                </div>
                <span className="cs2-clip-duration">{row.duration_s.toFixed(1)} 秒</span>
                <div className="cs2-clip-xray" data-override={differsFromGlobalXray}>
                  {differsFromGlobalXray && (
                    <span className="cs2-xray-override" aria-hidden="true">
                      单独设置
                    </span>
                  )}
                  <Tooltip
                    content={differsFromGlobalXray ? xrayOverrideDescription : "X 光与全局设置相同"}
                    side="left"
                  >
                    <IconButton
                      label={"显示" + label + " 的 X 光轮廓"}
                      variant="outline"
                      role="switch"
                      aria-checked={effectiveXray}
                      aria-description={differsFromGlobalXray ? xrayOverrideDescription : undefined}
                      disabled={busy}
                      onClick={() => onXray(row.id, !effectiveXray)}
                    >
                      <WizardIcon name={effectiveXray ? "eye" : "eye-off"} />
                    </IconButton>
                  </Tooltip>
                </div>
              </li>
            );
          })}
        </ul>
      ) : (
        <EmptyState
          icon={<WizardIcon name="list" />}
          message={inspecting ? "正在筛出玩家片段…" : empty}
        />
      )}
    </section>
  );
}
