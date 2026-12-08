import { useState } from "react";
import { Button, Dialog } from "@workbench/ui";
import type { DemoArchiveEntry } from "./api";

function sizeLabel(bytes: number | null) {
  if (bytes === null) return "大小未知";
  if (bytes < 1024) return `${bytes} 字节`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
}

export function DemoArchiveDialog({
  archiveName,
  entries,
  onCancel,
  onConfirm,
}: {
  archiveName: string;
  entries: DemoArchiveEntry[];
  onCancel: () => void;
  onConfirm: (entryId: number) => void;
}) {
  const [selected, setSelected] = useState<number | null>(null);
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onCancel()}
      title="选择要导入的 Demo"
      description={archiveName}
      className="cs2-archive-dialog"
      footer={
        <>
          <Button variant="outline" onClick={onCancel}>
            取消
          </Button>
          <Button
            disabled={selected === null}
            onClick={() => selected !== null && onConfirm(selected)}
          >
            解压所选 Demo
          </Button>
        </>
      }
    >
      <fieldset className="cs2-archive-entries">
        <legend className="sr-only">包内路径和解压后大小</legend>
        {entries.map((entry) => (
          <label key={entry.id} className="cs2-archive-entry">
            <input
              type="radio"
              name="cs2-archive-entry"
              checked={selected === entry.id}
              onChange={() => setSelected(entry.id)}
            />
            <span className="cs2-archive-entry-name">{entry.name}</span>
            <span className="cs2-quiet">{sizeLabel(entry.sizeBytes)}</span>
          </label>
        ))}
      </fieldset>
    </Dialog>
  );
}
