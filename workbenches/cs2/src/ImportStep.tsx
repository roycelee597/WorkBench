import { Button, Spinner } from "@workbench/ui";
import { fileSize, hideShareCodes } from "./cs2-display";
import { WizardIcon } from "./WizardIcon";
import type { ReactNode } from "react";

export function ArchiveExtractionProgress({
  percent,
  cancellable,
  cancelling,
  onCancel,
}: {
  percent: number;
  cancellable: boolean;
  cancelling: boolean;
  onCancel: () => void;
}) {
  return (
    <div className="cs2-import-progress">
      <progress max={100} value={percent} aria-label="解压进度" />
      <span>{percent}%</span>
      <Button size="sm" variant="outline" disabled={cancelling || !cancellable} onClick={onCancel}>
        {cancelling ? "正在取消…" : "取消解压"}
      </Button>
    </div>
  );
}

export function ImportStep({
  name,
  sizeBytes,
  pending,
  imported,
  busy,
  status,
  extraction,
  onPick,
  onClose,
}: {
  name: string | undefined;
  sizeBytes: number | null;
  pending: boolean;
  imported: boolean;
  busy: boolean;
  status: string | undefined;
  extraction: ReactNode;
  onPick: () => void;
  onClose: () => void;
}) {
  return (
    <section className="cs2-import-step" aria-label="Demo 文件">
      {!imported && !name ? (
        <div className="cs2-dropzone">
          <span className="cs2-dropzone-icon">
            <WizardIcon name="archive" size={24} />
          </span>
          <h2>拖入 Demo 或压缩包</h2>
          <p>支持 .dem、.zip、.dem.gz 和 .dem.bz2</p>
          <Button variant="outline" disabled={busy} onClick={onPick}>
            选择文件
          </Button>
        </div>
      ) : (
        <div className="cs2-demo-file" aria-live="polite">
          <span className="cs2-dropzone-icon">
            <WizardIcon name="archive" size={24} />
          </span>
          <div className="cs2-demo-selection">
            <h2 className="cs2-path" title={name}>
              {name}
            </h2>
            <p className="cs2-quiet">{pending ? "等待当前步骤完成后读取" : fileSize(sizeBytes)}</p>
          </div>
          {imported && !pending && (
            <div className="cs2-button-group">
              <Button size="sm" variant="outline" disabled={busy} onClick={onPick}>
                更换
              </Button>
              <Button size="sm" variant="ghost" disabled={busy} onClick={onClose}>
                关闭 Demo
              </Button>
            </div>
          )}
        </div>
      )}
      {status && (
        <div className="cs2-import-status" role="status">
          <Spinner aria-hidden="true" />
          <span>{hideShareCodes(status)}</span>
        </div>
      )}
      {extraction}
    </section>
  );
}
