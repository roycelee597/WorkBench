// @vitest-environment jsdom
import { act, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  Badge,
  Button,
  Card,
  Dialog,
  IconButton,
  Input,
  PageHeader,
  Section,
  Select,
  Skeleton,
  Spinner,
  Switch,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Textarea,
  Tooltip,
  cn,
} from "../src";

let root: Root;
let container: HTMLDivElement;
const originalScrollIntoView = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // jsdom 不实现布局滚动，保留 Radix 的真实焦点与按键逻辑。
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    configurable: true,
    value: vi.fn(),
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  if (originalScrollIntoView) {
    Object.defineProperty(Element.prototype, "scrollIntoView", originalScrollIntoView);
  } else {
    Reflect.deleteProperty(Element.prototype, "scrollIntoView");
  }
  vi.unstubAllGlobals();
});

async function render(node: ReactNode) {
  await act(async () => root.render(node));
}

function find<T extends HTMLElement>(selector: string) {
  const element = document.querySelector<T>(selector);
  if (!element) throw new Error(`没有找到测试元素 ${selector}`);
  return element;
}

async function press(target: Document | HTMLElement, key: string) {
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
}

it("按钮忙碌时显示装饰转圈并阻止点击，恢复后可执行", async () => {
  const activate = vi.fn();
  await render(
    <Button onClick={activate} loading>
      保存
    </Button>,
  );
  const button = find<HTMLButtonElement>('[data-slot="button"]');
  expect(button.disabled).toBe(true);
  expect(button.getAttribute("aria-busy")).toBe("true");
  expect(button.querySelector('[data-slot="spinner"]')?.getAttribute("aria-hidden")).toBe("true");
  button.click();
  expect(activate).not.toHaveBeenCalled();

  await render(<Button onClick={activate}>保存</Button>);
  expect(button.disabled).toBe(false);
  button.click();
  expect(activate).toHaveBeenCalledOnce();
});

it("作为链接渲染时也会阻止忙碌状态下的激活", async () => {
  const activate = vi.fn();
  await render(
    <Button asChild loading>
      <a href="#example" onClick={activate}>
        查看
      </a>
    </Button>,
  );
  const link = find<HTMLAnchorElement>("a");
  expect(link.getAttribute("aria-disabled")).toBe("true");
  expect(link.tabIndex).toBe(-1);
  expect(link.querySelector('[data-slot="spinner"]')).not.toBeNull();
  link.click();
  expect(activate).not.toHaveBeenCalled();
});

it("表单控件保留原生标签、无效状态和禁用状态", async () => {
  await render(
    <>
      <label htmlFor="shortcut">快捷键</label>
      <Input id="shortcut" defaultValue="Ctrl+Alt+N" aria-invalid="true" />
      <label htmlFor="memo">备注</label>
      <Textarea id="memo" defaultValue="示例" disabled />
    </>,
  );
  const input = find<HTMLInputElement>("#shortcut");
  const textarea = find<HTMLTextAreaElement>("#memo");
  expect(input.labels?.[0]?.textContent).toBe("快捷键");
  expect(input.value).toBe("Ctrl+Alt+N");
  expect(input.getAttribute("aria-invalid")).toBe("true");
  expect(textarea.labels?.[0]?.textContent).toBe("备注");
  expect(textarea.disabled).toBe(true);
  input.focus();
  expect(document.activeElement).toBe(input);
});

it("开关提供可读的选中状态并遵守禁用属性", async () => {
  const changes = vi.fn();
  await render(<Switch aria-label="开机自启" onCheckedChange={changes} />);
  const control = find<HTMLButtonElement>('[role="switch"]');
  expect(control.getAttribute("aria-label")).toBe("开机自启");
  expect(control.getAttribute("aria-checked")).toBe("false");
  await act(async () => control.click());
  expect(control.getAttribute("aria-checked")).toBe("true");
  expect(changes).toHaveBeenCalledExactlyOnceWith(true);

  await render(<Switch aria-label="开机自启" disabled onCheckedChange={changes} />);
  control.click();
  expect(control.disabled).toBe(true);
  expect(changes).toHaveBeenCalledTimes(1);
});

it("选择框可由键盘选项或通过 Esc 关闭", async () => {
  const handle = vi.fn();
  const options = [
    { value: "none", label: "不提醒" },
    { value: "15", label: "提前 15 分钟" },
    { value: "30", label: "提前 30 分钟", disabled: true },
  ];
  await render(
    <>
      <label htmlFor="lead">日程默认提前提醒</label>
      <Select id="lead" defaultValue="none" options={options} onValueChange={handle} />
    </>,
  );
  const trigger = find<HTMLButtonElement>('[role="combobox"]');
  expect(trigger.labels?.[0]?.textContent).toBe("日程默认提前提醒");
  expect(trigger.textContent).toContain("不提醒");
  expect(trigger.getAttribute("aria-expanded")).toBe("false");

  await press(trigger, "ArrowDown");
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  const listbox = find('[role="listbox"]');
  const choices = [...listbox.querySelectorAll<HTMLElement>('[role="option"]')];
  expect(choices).toHaveLength(3);
  expect(choices[2]?.getAttribute("aria-disabled")).toBe("true");

  await press(choices[0]!, "ArrowDown");
  expect(document.activeElement).toBe(choices[1]);
  await press(choices[1]!, "Enter");
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(trigger.textContent).toContain("提前 15 分钟");
  expect(handle).toHaveBeenCalledExactlyOnceWith("15");

  await press(trigger, "ArrowDown");
  await press(document, "Escape");
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(handle).toHaveBeenCalledTimes(1);
});

it("页签方向键跳过禁用项，选中项与对应面板正确关联", async () => {
  await render(
    <Tabs defaultValue="first">
      <TabsList aria-label="示例分组">
        <TabsTrigger value="first">第一项</TabsTrigger>
        <TabsTrigger value="second" disabled>
          禁用项
        </TabsTrigger>
        <TabsTrigger value="third">末项</TabsTrigger>
      </TabsList>
      <TabsContent value="first">第一项内容</TabsContent>
      <TabsContent value="third">末项内容</TabsContent>
    </Tabs>,
  );
  const tabs = [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
  expect(tabs[0]?.getAttribute("aria-selected")).toBe("true");
  await act(async () => tabs[0]!.focus());
  await press(tabs[0]!, "ArrowRight");
  expect(document.activeElement).toBe(tabs[2]);
  expect(tabs[2]?.getAttribute("aria-selected")).toBe("true");
  const panel = document.getElementById(tabs[2]!.getAttribute("aria-controls")!);
  expect(panel?.hidden).toBe(false);
  expect(panel?.textContent).toBe("末项内容");
});

it("图标按钮有独立名称，键盘聚焦能显示 Tooltip", async () => {
  await render(
    <Tooltip content="收起侧栏">
      <IconButton label="收起侧栏">
        <svg aria-hidden="true" />
      </IconButton>
    </Tooltip>,
  );
  const trigger = find<HTMLButtonElement>('[aria-label="收起侧栏"]');
  await act(async () => trigger.focus());
  const tooltip = find('[role="tooltip"]');
  expect(tooltip.textContent).toBe("收起侧栏");
  expect(trigger.getAttribute("aria-describedby")).toBe(tooltip.id);
  await press(document, "Escape");
  expect(document.querySelector('[role="tooltip"]')).toBeNull();
});

it("对话框提供有名称的关闭按钮、独立滚动区及键盘关闭", async () => {
  function Example() {
    const [open, setOpen] = useState(false);
    return (
      <>
        <Button onClick={() => setOpen(true)}>打开</Button>
        <Dialog
          open={open}
          onOpenChange={setOpen}
          title="确认操作"
          description="对话框说明"
          size="lg"
        >
          <p>长内容</p>
        </Dialog>
      </>
    );
  }
  await render(<Example />);
  const opener = find<HTMLButtonElement>("button");
  await act(async () => {
    opener.focus();
    opener.click();
  });
  const dialog = find('[role="dialog"]');
  const heading = dialog.getAttribute("aria-labelledby");
  expect(document.getElementById(heading!)?.textContent).toBe("确认操作");
  expect(dialog.querySelector('[data-slot="dialog-body"]')?.textContent).toContain("长内容");
  const closer = find<HTMLButtonElement>('[aria-label="关闭对话框"]');
  await act(async () => closer.click());
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  // Radix 在卸载后异步归还焦点，等上一次关闭完成再重新打开。
  await vi.waitFor(() => expect(document.activeElement).toBe(opener), { timeout: 3000 });

  await act(async () => opener.click());
  await press(document, "Escape");
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  await vi.waitFor(() => expect(document.activeElement).toBe(opener), { timeout: 3000 });
});

it("标题、区域与加载状态提供正确的语义", async () => {
  await render(
    <>
      <PageHeader
        title="设置"
        breadcrumb="工作空间"
        subtitle="调整偏好"
        actions={<Button>保存</Button>}
      />
      <Section id="appearance" title="外观" description="主题设置">
        <Card>
          <Badge variant="success">已启用</Badge>
        </Card>
        <Spinner label="正在加载" />
        <Skeleton />
      </Section>
    </>,
  );
  expect(find("header h1").textContent).toBe("设置");
  expect(find("#appearance").getAttribute("aria-labelledby")).toBe("appearance-heading");
  expect(find("#appearance-heading").textContent).toBe("外观");
  expect(find('[data-slot="badge"]').textContent).toBe("已启用");
  expect(find('[role="status"]').getAttribute("aria-label")).toBe("正在加载");
  expect(find('[data-slot="skeleton"]').getAttribute("aria-hidden")).toBe("true");
});

it("紧凑字号与文字色分别合并", () => {
  expect(cn("text-sm", "text-compact", "text-muted-foreground")).toBe(
    "text-compact text-muted-foreground",
  );
});
