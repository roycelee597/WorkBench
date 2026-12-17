import { FinanceInfoPopover } from "./FinanceInfoPopover";

export function IndicatorInfo({ text }: { text: string }) {
  return (
    <FinanceInfoPopover
      label="指标说明"
      panelLabel="指标说明全文"
      triggerClassName="finance-indicator-info-trigger"
      triggerContent={<span aria-hidden="true">ⓘ</span>}
    >
      {text
        .split("\n")
        .filter((line) => line.trim())
        .map((line, index) => (
          <span key={index} className="finance-indicator-info-line">
            {line
              .split(/(\*\*[^*]+\*\*)/)
              .map((part, offset) =>
                part.startsWith("**") && part.endsWith("**") ? (
                  <strong key={offset}>{part.slice(2, -2)}</strong>
                ) : (
                  part
                ),
              )}
          </span>
        ))}
    </FinanceInfoPopover>
  );
}
