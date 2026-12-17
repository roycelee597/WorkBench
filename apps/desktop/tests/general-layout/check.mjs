/* global CSSTransition, Image, KeyboardEvent, document, getComputedStyle, innerHeight, window */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";

const preview = "http://127.0.0.1:14874";
const output = resolve(
  process.env.WORKBENCH_LAYOUT_OUTPUT ?? "dist/general-header-sidebar/browser",
);
const sizes = ["1280x800", "900x600"].filter(
  (size) => !process.argv[2] || process.argv[2] === size,
);
const themes = ["light", "dark"].filter((theme) => !process.argv[3] || process.argv[3] === theme);
const pages = [
  { id: "today", name: "今天", actions: [], ready: ".general-page-summary" },
  { id: "memos", name: "备忘录", actions: ["新建备忘录"], ready: ".memo-search" },
  { id: "calendar", name: "日程", actions: ["新建日程"], ready: ".fc-view-harness" },
  { id: "reminders", name: "提醒事项", actions: ["新建提醒"], ready: ".reminders-page" },
];

assert(sizes.length && themes.length, "指定 1280x800 或 900x600，以及 light 或 dark");
await mkdir(output, { recursive: true });
const profile = await mkdtemp(join(output, "chrome-"));
const env = { ...process.env };
delete env.TUSHARE_TOKEN;
const browser = spawn(
  env.WORKBENCH_CHROME ??
    join(env.ProgramFiles ?? "C:/Program Files", "Google/Chrome/Application/chrome.exe"),
  [
    `--user-data-dir=${profile}`,
    "--headless",
    "--remote-debugging-port=0",
    "--no-first-run",
    "--no-proxy-server",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-sync",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
    "about:blank",
  ],
  { env, windowsHide: true, stdio: "ignore" },
);

let browserError;
browser.on("error", (error) => (browserError = error));
async function until(description, read) {
  for (let step = 0; step < 120; step++) {
    if (browserError) throw browserError;
    const value = await read();
    if (value) return value;
    await wait(50);
  }
  throw new Error(`等待超时：${description}`);
}

const moduleRequests = { patterns: [{ urlPattern: "http://wbpkg.localhost/*" }] };
const modulePage = Buffer.from(
  `<!doctype html><meta charset="utf-8"><title>模块验收夹具</title>
  <style>html { background: #27344a; color: white; font: 16px system-ui } body { padding: 24px }</style>
  <h1>合成模块内容</h1><script>
    parent.postMessage({ fixtureDocument: crypto.randomUUID() }, '*');
  </script>`,
).toString("base64");

let socket;
try {
  const port = await until(
    "浏览器调试端口",
    async () =>
      (await readFile(join(profile, "DevToolsActivePort"), "utf8").catch(() => "")).split("\n")[0],
  );
  const tabs = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const tab = tabs.find(({ type }) => type === "page");
  assert(tab?.webSocketDebuggerUrl);
  socket = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((accept, reject) => {
    socket.onopen = accept;
    socket.onerror = reject;
  });

  let sequence = 0;
  const pending = new Map();
  function call(method, params = {}, sessionId) {
    return new Promise((accept, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`浏览器命令超时：${method}`));
      }, 12_000);
      pending.set(id, { accept, reject, timer });
      socket.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }
  async function respondToModuleRequests(message) {
    if (message.method === "Target.attachedToTarget") {
      const { sessionId } = message.params;
      await call("Fetch.enable", moduleRequests, sessionId);
      await call("Runtime.runIfWaitingForDebugger", {}, sessionId);
    }
    if (message.method === "Fetch.requestPaused") {
      await call(
        "Fetch.fulfillRequest",
        {
          requestId: message.params.requestId,
          responseCode: 200,
          responseHeaders: [{ name: "Content-Type", value: "text/html; charset=utf-8" }],
          body: modulePage,
        },
        message.sessionId,
      );
    }
  }
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    const task = pending.get(message.id);
    if (!task) {
      void respondToModuleRequests(message).catch((error) => (browserError = error));
      return;
    }
    clearTimeout(task.timer);
    pending.delete(message.id);
    if (message.error) task.reject(new Error(message.error.message));
    else task.accept(message.result);
  };
  async function dom(fn, ...args) {
    const expression = `(${fn})(${args.map((arg) => JSON.stringify(arg)).join(",")})`;
    const response = await call("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (response.exceptionDetails) {
      throw new Error(
        response.exceptionDetails.exception?.description ?? response.exceptionDetails.text,
      );
    }
    return response.result.value;
  }
  async function navigate(theme, reloadKey, reduced = false) {
    await call("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: reduced ? "reduce" : "no-preference" }],
    });
    const result = await call("Page.navigate", {
      url: `${preview}/?theme=${theme}&run=${reloadKey}`,
    });
    assert(!result.errorText, result.errorText);
    await until("合成工作台与主题", () =>
      dom((expectedTheme) => {
        const summary = document.querySelector(".general-page-summary");
        const aside = document.querySelector(".app-sidebar");
        return (
          summary?.textContent.includes("项日程") &&
          aside?.dataset.ready === "true" &&
          document.documentElement.classList.contains("dark") === (expectedTheme === "dark")
        );
      }, theme),
    );
  }
  async function screenshot(name) {
    const { data } = await call("Page.captureScreenshot", {
      format: "jpeg",
      quality: 90,
      fromSurface: true,
    });
    if (name) await writeFile(join(output, `${name}.jpg`), Buffer.from(data, "base64"));
    return data;
  }
  async function assertTitlebarSeam(sidebarWidth) {
    const { data } = await call("Page.captureScreenshot", {
      format: "png",
      clip: { x: 0, y: 38, width: sidebarWidth + 9, height: 4, scale: 1 },
    });
    const { sidebar, main } = await dom(
      async (image, width) => {
        const frame = new Image();
        frame.src = `data:image/png;base64,${image}`;
        await frame.decode();
        const canvas = document.createElement("canvas");
        canvas.width = frame.width;
        canvas.height = frame.height;
        const context = canvas.getContext("2d");
        context.drawImage(frame, 0, 0);
        const palette = getComputedStyle(document.documentElement);
        function matchesSurface(x, token) {
          context.fillStyle = palette.getPropertyValue(token);
          context.fillRect(0, 0, 1, 1);
          const expected = context.getImageData(0, 0, 1, 1).data;
          const pixels = context.getImageData(x, 0, 1, frame.height).data;
          return pixels.every((component, index) => component === expected[index % 4]);
        }
        return {
          sidebar: matchesSurface(52, "--sidebar"),
          main: matchesSurface(width + 8, "--background"),
        };
      },
      data,
      sidebarWidth,
    );
    assert(sidebar, "顶栏左段和侧栏交界处应连续使用侧栏底色");
    assert(main, "顶栏右段和主内容交界处应连续使用页面底色");
  }
  async function selectPage(page) {
    await dom((name) => {
      const tab = [...document.querySelectorAll(".general-page-header [role=tab]")].find(
        (node) => node.textContent.trim() === name,
      );
      if (tab.getAttribute("aria-selected") !== "true") {
        tab.focus();
        tab.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      }
    }, page.name);
    return until(`${page.name}的内容和工具栏`, () =>
      dom(({ name, actions, ready }) => {
        const header = document.querySelector(".general-page-header");
        const tabs = header?.querySelector("[role=tablist]");
        const toolbar = document.querySelector(".general-page-toolbar");
        if (
          tabs?.querySelector('[aria-selected="true"]')?.textContent.trim() !== name ||
          !document.querySelector(ready) ||
          (toolbar !== null) !== Boolean(actions.length) ||
          actions.some((action) => !toolbar.textContent.includes(action))
        )
          return false;
        const { x, y, width, height } = tabs.getBoundingClientRect();
        const headerHeight = header.getBoundingClientRect().height;
        const toolbarHeight = toolbar?.getBoundingClientRect().height ?? null;
        const toolbarControls = [...(toolbar?.firstElementChild?.children ?? [])].map((item) =>
          item.getBoundingClientRect(),
        );
        const bounds = toolbar?.getBoundingClientRect();
        if (
          bounds &&
          toolbarControls.some(
            (rect, index) =>
              rect.x < bounds.x ||
              rect.right > bounds.right ||
              (index && rect.x < toolbarControls[index - 1].right),
          )
        ) {
          throw new Error(`${name}工具栏有越界或重叠的控件`);
        }
        return { tab: { x, y, width, height }, headerHeight, toolbarHeight };
      }, page),
    );
  }
  async function toggle() {
    await dom(() => document.querySelector("[data-sidebar-toggle]").click());
  }
  async function sampleTransition(collapsed, duration = 200, makeMontage = false) {
    await toggle();
    await until("侧栏过渡启动", () =>
      dom(() => {
        const sidebar = document.querySelector(".app-sidebar");
        const animations = sidebar
          .getAnimations({ subtree: true })
          .filter(
            (item) =>
              item instanceof CSSTransition &&
              ["width", "opacity"].includes(item.transitionProperty),
          );
        if (!animations.some((item) => item.transitionProperty === "width")) return false;
        window.layoutReviewAnimations = animations;
        for (const item of animations) item.pause();
        return true;
      }),
    );
    const samples = [];
    const frames = [];
    for (const milliseconds of [0, duration / 2, duration]) {
      samples.push(
        await dom((position) => {
          for (const item of window.layoutReviewAnimations) item.currentTime = position;
          const sidebar = document.querySelector(".app-sidebar");
          const main = document.querySelector(".app-main");
          const mainBounds = main.getBoundingClientRect();
          const titlebar = document.querySelector(".window-title-bar");
          const titlebarBounds = titlebar.getBoundingClientRect();
          const titlebarSidebar = titlebar.querySelector(".window-title-bar-sidebar");
          const sidebarCaption = titlebarSidebar.getBoundingClientRect();
          const mainCaption = titlebar
            .querySelector(".window-title-bar-main")
            .getBoundingClientRect();
          const toggle = titlebar.querySelector("[data-sidebar-toggle]");
          const iframe = main.querySelector("iframe");
          const frameBounds = iframe?.getBoundingClientRect();
          const copy = sidebar.querySelector(".sidebar-link-copy");
          const iconSelectors = ".sidebar-link .app-icon";
          const dragAreas = [...document.querySelectorAll("[data-tauri-drag-region]")];
          return {
            milliseconds: position,
            width: sidebar.getBoundingClientRect().width,
            mainX: mainBounds.x,
            iframeFillsMain:
              !iframe ||
              (getComputedStyle(iframe).visibility === "visible" &&
                frameBounds.left === mainBounds.left &&
                frameBounds.right === mainBounds.right &&
                dragAreas.every((area) => area.getBoundingClientRect().bottom <= frameBounds.top) &&
                document.elementFromPoint(
                  frameBounds.x + frameBounds.width / 2,
                  frameBounds.y + frameBounds.height / 2,
                ) === iframe),
            titlebar: {
              height: titlebarBounds.height,
              sidebarWidth: sidebarCaption.width,
              mainX: mainCaption.x,
              mainY: mainBounds.y,
              toggleX: toggle.getBoundingClientRect().x,
              draggableControl: [...titlebar.querySelectorAll("button")].some((button) =>
                button.closest("[data-tauri-drag-region]"),
              ),
            },
            brandX: sidebar.querySelector(".brand-mark").getBoundingClientRect().x,
            iconX: [...sidebar.querySelectorAll(iconSelectors)].map(
              (icon) => icon.getBoundingClientRect().x,
            ),
            opacity: Number(getComputedStyle(copy).opacity),
            whiteSpace: getComputedStyle(copy).whiteSpace,
          };
        }, milliseconds),
      );
      if (makeMontage) frames.push(await screenshot());
    }
    const widths = samples.map(({ width }) => width);
    assert.equal(widths[0], collapsed ? 224 : 64);
    assert.equal(widths[2], collapsed ? 64 : 224);
    assert(widths[1] > 64 && widths[1] < 224, `中间帧宽度应位于两端之间：${widths}`);
    assert(samples[1].opacity > 0 && samples[1].opacity < 1, "文字应有淡变中间帧");
    for (const frame of samples) {
      assert.deepEqual(frame.iconX, samples[0].iconX, "过渡期间图标 x 坐标应保持一致");
      assert.equal(frame.brandX, samples[0].brandX, "过渡期间品牌图标不得横移");
      assert.equal(frame.mainX, frame.width, "主内容区应贴合侧栏边缘");
      assert.equal(frame.titlebar.height, 40, "顶栏高度应为 40px");
      assert.equal(frame.titlebar.sidebarWidth, frame.width, "顶栏与侧栏宽度应同步变化");
      assert.equal(frame.titlebar.mainX, frame.mainX, "两段顶栏应贴合其下方区域");
      assert.equal(frame.titlebar.mainY, 40, "主内容区应在顶栏下方开始");
      assert.equal(frame.titlebar.toggleX, samples[0].titlebar.toggleX, "收展按钮不得横移");
      assert(
        frame.iconX.every((x) => x === frame.titlebar.toggleX),
        "收展按钮的横坐标应与侧栏导航图标一致",
      );
      assert(!frame.titlebar.draggableControl, "窗口和侧栏按钮不得处于拖动区域");
      assert(frame.iframeFillsMain, "iframe 应填满主内容宽度并接收指针事件");
      assert.equal(frame.whiteSpace, "nowrap");
    }
    await dom(() => {
      for (const item of window.layoutReviewAnimations) item.finish();
      delete window.layoutReviewAnimations;
    });
    return { samples, frames };
  }

  await call("Page.enable");
  await call("Emulation.setTimezoneOverride", { timezoneId: "Asia/Shanghai" });
  await call("Fetch.enable", moduleRequests);
  await call("Target.setAutoAttach", {
    autoAttach: true,
    waitForDebuggerOnStart: true,
    flatten: true,
    filter: [{ type: "iframe" }, { exclude: true }],
  });
  await call("Page.addScriptToEvaluateOnNewDocument", {
    source: `
    if (window === window.top) {
      window.layoutReviewDocuments = [];
      window.addEventListener('message', ({ source, data }) => {
        if (source === document.querySelector('.app-main iframe')?.contentWindow && data?.fixtureDocument)
          window.layoutReviewDocuments.push(data.fixtureDocument);
      });
    }
  `,
  });

  const results = {};
  for (const size of sizes) {
    const [width, height] = size.split("x").map(Number);
    await call("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      mobile: false,
      deviceScaleFactor: 1,
    });
    for (const theme of themes) {
      const prefix = `${size}-${theme}`;
      await navigate(theme, prefix);
      await assertTitlebarSeam(224);
      const positions = {};
      for (const page of pages) {
        positions[page.id] = await selectPage(page);
        assert.deepEqual(
          positions[page.id].tab,
          positions.today.tab,
          `${page.name}的页签应在同一位置`,
        );
        assert.equal(positions[page.id].headerHeight, positions.today.headerHeight);
        if (page.actions.length)
          assert.equal(positions[page.id].toolbarHeight, positions.memos.toolbarHeight);
        await screenshot(`${prefix}-${page.id}`);
      }

      await selectPage(pages[0]);
      assert(
        await dom(() => {
          const header = document.querySelector(".general-page-header");
          const title = header.querySelector("h1");
          const tabs = header.querySelector("[role=tablist]");
          const before = tabs.getBoundingClientRect();
          const longTitle = document.createTextNode("今日日程概览".repeat(40));
          title.append(longTitle);
          const after = tabs.getBoundingClientRect();
          const overflow =
            getComputedStyle(title).textOverflow === "ellipsis" &&
            title.scrollWidth > title.clientWidth;
          longTitle.remove();
          return overflow && before.x === after.x && before.width === after.width;
        }),
        "长标题应截断且不推移页签",
      );
      const montage = size === "900x600";
      const collapse = await sampleTransition(true, 200, montage);
      await assertTitlebarSeam(64);
      if (montage) {
        const image = await dom(async (frames) => {
          const canvas = document.createElement("canvas");
          const panelWidth = 320;
          const labelHeight = 36;
          canvas.width = panelWidth * frames.length;
          canvas.height = innerHeight + labelHeight;
          const context = canvas.getContext("2d");
          const colors = getComputedStyle(document.documentElement);
          for (const [index, data] of frames.entries()) {
            const frame = new Image();
            frame.src = `data:image/jpeg;base64,${data}`;
            await frame.decode();
            const x = index * panelWidth;
            context.fillStyle = colors.getPropertyValue("--card");
            context.fillRect(x, 0, panelWidth, labelHeight);
            context.fillStyle = colors.getPropertyValue("--foreground");
            context.font = "16px system-ui";
            context.fillText(`${index * 100} ms`, x + 12, 24);
            context.drawImage(
              frame,
              0,
              0,
              panelWidth,
              innerHeight,
              x,
              labelHeight,
              panelWidth,
              innerHeight,
            );
          }
          return canvas.toDataURL("image/jpeg", 0.92).split(",")[1];
        }, collapse.frames);
        await writeFile(join(output, `${prefix}-sidebar-motion.jpg`), Buffer.from(image, "base64"));
      }
      await screenshot(`${prefix}-today-collapsed`);
      await selectPage(pages[1]);
      await screenshot(`${prefix}-memos-collapsed`);

      await until("已保存收起状态", () =>
        dom(() => sessionStorage.getItem("core.sidebar.collapsed") === "true"),
      );
      await navigate(theme, `${prefix}-saved`);
      const startup = await dom(() => {
        const sidebar = document.querySelector(".app-sidebar");
        return { width: sidebar.getBoundingClientRect().width, motion: sidebar.dataset.motion };
      });
      assert.deepEqual(startup, { width: 64, motion: "false" });
      const expand = await sampleTransition(false);
      results[prefix] = { positions, collapse: collapse.samples, expand: expand.samples, startup };
    }
  }

  await navigate("light", "reduced-motion", true);
  await toggle();
  await until("减少动画时即时收起", () =>
    dom(() => {
      const aside = document.querySelector(".app-sidebar");
      return (
        aside.getBoundingClientRect().width === 64 &&
        getComputedStyle(aside).transitionDuration === "0s" &&
        getComputedStyle(aside.querySelector(".sidebar-link-copy")).transitionDuration === "0s"
      );
    }),
  );
  await toggle();
  await until("减少动画时即时展开", () =>
    dom(() => document.querySelector(".app-sidebar").getBoundingClientRect().width === 224),
  );
  await navigate("light", "module-frames");
  await dom(() => document.querySelector('.sidebar-link[aria-label="AI 助手"]').click());
  await until("AI 助手及示例草稿", () =>
    dom(() => {
      const example = document.querySelector(".ai-examples button");
      if (!example) return false;
      example.click();
      return true;
    }),
  );
  const aiDraft = await until("AI 草稿显示", () =>
    dom(() => {
      const composer = document.querySelector(".ai-workbench textarea");
      window.layoutReviewComposer = composer;
      return composer?.value;
    }),
  );
  await sampleTransition(true);
  await sampleTransition(false);
  assert(
    await dom((draft) => {
      const composer = document.querySelector(".ai-workbench textarea");
      return composer === window.layoutReviewComposer && composer.value === draft;
    }, aiDraft),
    "侧栏过渡应保留内置 AI 助手及当前草稿",
  );
  for (const name of ["CS2 高光", "金融指标"]) {
    await dom((label) => {
      document.querySelector(`.sidebar-link[aria-label="${label}"]`).click();
    }, name);
    await until(`${name}合成模块载入`, () =>
      dom((label) => {
        const frame = document.querySelector(`iframe[title="${label}"]`);
        const documents = window.layoutReviewDocuments;
        if (!frame || frame.classList.contains("invisible") || !documents.length) return false;
        window.layoutReviewFrame = { frame, src: frame.src, count: documents.length, loads: 0 };
        frame.addEventListener("load", () => ++window.layoutReviewFrame.loads);
        return true;
      }, name),
    );
    await sampleTransition(true);
    await sampleTransition(false);
    assert(
      await dom(() => {
        const before = window.layoutReviewFrame;
        const after = document.querySelector(".app-main iframe");
        return (
          before.frame === after &&
          before.src === after.src &&
          before.loads === 0 &&
          window.layoutReviewDocuments.length === before.count &&
          !after.classList.contains("invisible")
        );
      }),
      `${name}的 iframe 应在两次过渡中保留当前文档`,
    );
  }

  await writeFile(join(output, "measurement.json"), JSON.stringify(results, null, 2) + "\n");
  for (const [key, value] of Object.entries(results)) {
    console.log(`${key} 页签 x/y/w/h`, value.positions.today.tab);
    console.log(
      `${key} 展开/收起按钮及图标 x`,
      [value.collapse[0], value.collapse[2]].map(({ titlebar, iconX }) => [
        titlebar.toggleX,
        ...iconX,
      ]),
    );
  }
  console.log("标题栏背景、侧栏过渡、启动偏好、减少动画、两个模块 iframe 均通过。截图在", output);
} finally {
  socket?.close();
  browser.kill();
}
