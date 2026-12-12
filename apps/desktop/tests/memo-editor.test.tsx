// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { MemoEditor } from "../../../workbenches/general/src/components/MemoEditor";
import type { Memo } from "../../../workbenches/general/src/api";

it("备忘录的文本格式控件位于具名的工具栏", async () => {
  const memo: Memo = {
    id: "toolbar-test",
    created_at: 1,
    updated_at: 1,
    deleted_at: null,
    device_id: "test-device",
    deletion_group_id: null,
    purged_at: null,
    title: "测试备忘录",
    content: "测试正文",
    pinned: false,
    tags: [],
  };
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<MemoEditor memo={memo} />));

    const toolbar = container.querySelector('[role="toolbar"]');
    expect(toolbar?.getAttribute("aria-label")).toBe("文本格式");
    expect(toolbar?.querySelector('select[aria-label="标题级别"]')).not.toBeNull();
    expect(toolbar?.querySelector('button[aria-label="粗体"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
