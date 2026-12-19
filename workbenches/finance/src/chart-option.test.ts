import { expect, it } from "vitest";
import { init, use } from "echarts/core";
import { LineChart } from "echarts/charts";
import {
  DataZoomComponent,
  GridComponent,
  LegendComponent,
  MarkAreaComponent,
  MarkLineComponent,
  TooltipComponent,
} from "echarts/components";
import { SVGRenderer } from "echarts/renderers";
import { buildChartOption as makeChartOption, readFinanceChartColors } from "./chart-option";
import { monthlyAverage } from "./monthly";
import { dayTime, rangeStart } from "./series-view";

use([
  LineChart,
  GridComponent,
  DataZoomComponent,
  LegendComponent,
  MarkAreaComponent,
  MarkLineComponent,
  TooltipComponent,
  SVGRenderer,
]);

const palettes: Record<"light" | "dark", Record<string, string>> = {
  light: {
    "--foreground": "#161d2b",
    "--border": "#dfe4eb",
    "--primary": "#186843",
    "--subtle-foreground": "#5b687a",
    "--destructive": "#ad2436",
    "--destructive-subtle": "#fdecef",
    "--warning": "#854900",
    "--card": "#ffffff",
    "--primary-subtle": "#e2f5ea",
  },
  dark: {
    "--foreground": "#ececec",
    "--border": "#2a2a2a",
    "--primary": "#90dfa9",
    "--subtle-foreground": "#929292",
    "--destructive": "#ffacb6",
    "--destructive-subtle": "#452532",
    "--warning": "#ffd085",
    "--card": "#212121",
    "--primary-subtle": "#1c392d",
  },
};

function buildChartOption(
  ...[series, overlay, thresholds, view]: Parameters<typeof makeChartOption>
) {
  const palette = palettes[view.dark ? "dark" : "light"];
  return makeChartOption(
    series,
    overlay,
    thresholds,
    view,
    readFinanceChartColors({ getPropertyValue: (name) => ` ${palette[name] ?? ""} ` }),
  );
}

const points = [
  { trade_date: 20261104, value: 40 },
  { trade_date: 20261105, value: null },
  { trade_date: 20261106, value: 44.2 },
].map((point) => ({ ...point, extra_json: null }));

it("保留缺值，叠加副轴并显示默认阈值与三年缩放范围", () => {
  const option = buildChartOption(
    [{ trade_date: 20150105, value: 40, extra_json: null }, ...points],
    [{ trade_date: 20261106, value: 4500, extra_json: null }],
    [{ level: 45, label: "交易拥挤", direction: "above" }],
    {
      name: "前 5% 个股成交额占比",
      percent: true,
      decimals: 1,
      dark: false,
      range: "3y",
      last: 20261106,
    },
  );
  expect(option.series).toMatchObject([
    {
      connectNulls: false,
      data: [
        [dayTime(20150105), 40],
        [dayTime(20261104), 40],
        [dayTime(20261105), null],
        [dayTime(20261106), 44.2],
      ],
      markLine: { data: [{ yAxis: 45 }], label: { position: "end" } },
      markArea: { data: [] },
    },
    { yAxisIndex: 1 },
  ]);
  expect(option.dataZoom).toMatchObject([{ startValue: dayTime(20231106) }, { type: "slider" }]);
  expect(option.yAxis).toMatchObject([{ scale: true, dataMin: 45, dataMax: 45 }, {}]);
  expect(option.yAxis).not.toMatchObject([{ min: 0, max: 100 }, {}]);
  expect(option).toMatchSnapshot();
});

it.each([
  { name: "空备注", label: "", expected: "> 80.0%" },
  { name: "纯空白备注", label: " \t ", expected: "> 80.0%" },
  { name: "有备注", label: "偏贵", expected: "偏贵 > 80.0%" },
])("阈值线标签格式（$name）", ({ label, expected }) => {
  const option = buildChartOption(points, [], [{ level: 80, label, direction: "above" }], {
    name: "估值分位",
    percent: true,
    percentile: true,
    decimals: 1,
    dark: false,
    range: "all",
    last: 20261106,
  });

  expect(option.series).toMatchObject([{ markLine: { data: [{ yAxis: 80, name: expected }] } }]);
});

it.each([false, true])("只给实际越线的区间着色，遇缺值断开（dark=%s）", (dark) => {
  const theme = palettes[dark ? "dark" : "light"];
  const days = [20261104, 20261105, 20261106, 20261109, 20261110, 20261111, 20261112];
  const values = [70, 90, 90, null, 10, 10, 30];
  const halfDay = 12 * 60 * 60 * 1_000;
  const option = buildChartOption(
    days.map((trade_date, index) => ({
      trade_date,
      value: values[index] ?? null,
      extra_json: null,
    })),
    [],
    [
      { level: 80, label: "偏贵", direction: "above" },
      { level: 20, label: "便宜", direction: "below" },
    ],
    {
      name: "估值",
      percent: true,
      percentile: true,
      decimals: 1,
      dark,
      range: "all",
      last: 20261112,
    },
  );
  expect(option.tooltip).toMatchObject({
    backgroundColor: theme["--card"],
    textStyle: { color: theme["--foreground"] },
  });
  expect(option.series).toMatchObject([
    {
      lineStyle: { color: theme["--primary"] },
      markLine: { lineStyle: { color: theme["--destructive"] } },
      markArea: {
        itemStyle: { color: theme["--destructive-subtle"], opacity: dark ? 0.34 : 0.55 },
        data: [
          [{ xAxis: dayTime(20261104) + halfDay, yAxis: 80 }, { xAxis: dayTime(20261106) }],
          [{ xAxis: dayTime(20261110) }, { xAxis: dayTime(20261111) + halfDay, yAxis: 20 }],
        ],
      },
    },
  ]);
  const chart = init(null, undefined, { renderer: "svg", ssr: true, width: 500, height: 350 });
  try {
    chart.setOption(option);
    expect(chart.renderToSVGString()).toContain(`fill="${theme["--destructive-subtle"]}"`);
  } finally {
    chart.dispose();
  }
});

it("占比纵轴随缩放范围收紧，仍包含高于当前数据的阈值", () => {
  const chart = init(null, undefined, { renderer: "svg", ssr: true, width: 500, height: 350 });
  try {
    chart.setOption(
      buildChartOption(
        [{ trade_date: 20150105, value: 90, extra_json: null }, ...points],
        [],
        [{ level: 50, label: "测试阈值", direction: "above" }],
        {
          name: "测试占比",
          percent: true,
          decimals: 1,
          dark: false,
          range: "3y",
          last: 20261106,
        },
      ),
    );
    const inView = (value: number) =>
      chart.containPixel({ gridIndex: 0 }, [
        250,
        Number(chart.convertToPixel({ yAxisIndex: 0 }, value)),
      ]);
    expect(inView(40)).toBe(true);
    expect(inView(50)).toBe(true);
    expect(inView(90)).toBe(false);
  } finally {
    chart.dispose();
  }
});

it.each(["日线", "月均"])("%s模式下叠加线按日期定位并在缺口断开", (mode) => {
  const overlay = [
    { trade_date: 20261029, value: 4400 },
    { trade_date: 20261030, value: 4420 },
    { trade_date: 20261102, value: null },
    { trade_date: 20261103, value: 4470 },
    { trade_date: 20261104, value: 4500 },
  ].map((point) => ({ ...point, extra_json: null }));
  const daily = [{ trade_date: 20261030, value: 41, extra_json: null }, ...points];
  const series = mode === "月均" ? monthlyAverage(daily, 20261201) : daily;
  const chart = init(null, undefined, { renderer: "svg", ssr: true, width: 500, height: 350 });
  try {
    const option = buildChartOption(series, overlay, [], {
      name: mode,
      percent: true,
      decimals: 1,
      dark: false,
      range: "all",
      last: 20261106,
    });
    expect(option.series).toMatchObject([
      {},
      {
        yAxisIndex: 1,
        connectNulls: false,
        data: overlay.map(({ trade_date, value }) => [dayTime(trade_date), value]),
      },
    ]);
    chart.setOption(option);
    const svg = chart.renderToSVGString();
    const overlayPath = svg.match(/<path d="([^"]+)"[^>]*stroke="#5b687a"[^>]*>/g);
    expect(overlayPath?.some((path) => (path.match(/M-?\d/g) ?? []).length === 2)).toBe(true);
  } finally {
    chart.dispose();
  }
});

it("估值分位纵轴保持 0 到 100", () => {
  const option = buildChartOption(points, [], [], {
    name: "沪深300 PE-TTM 分位",
    percent: true,
    percentile: true,
    decimals: 1,
    dark: false,
    range: "all",
    last: 20261106,
  });
  expect(option.yAxis).toMatchObject([{ min: 0, max: 100, scale: false }]);
});

it("估值全部区间以该序列的首个有效点为横轴起点", () => {
  const option = buildChartOption(
    [
      { trade_date: 20200723, value: null, extra_json: null },
      { trade_date: 20230724, value: 13.59, extra_json: null },
    ],
    [],
    [],
    {
      name: "科创50 PE-TTM 原始值",
      percent: false,
      decimals: 2,
      dark: true,
      range: "all",
      last: 20261106,
    },
  );
  expect(option.xAxis).toMatchObject({ min: dayTime(20230724) });
  expect(option.dataZoom).toMatchObject([{ startValue: dayTime(20230724) }, { type: "slider" }]);
  expect(option.yAxis).toEqual([expect.not.objectContaining({ max: 100 })]);
  expect(option).toMatchSnapshot();
  expect(rangeStart("1y", 20050101, 20240229)).toBe(dayTime(20230228));
});

it("估值叠加当前指数的收盘，全部范围保留早期收盘点位和晚于估值的数据", () => {
  const closes = [
    { trade_date: 20131218, value: null, extra_json: null },
    { trade_date: 20131219, value: 1200, extra_json: null },
    { trade_date: 20131220, value: 1210, extra_json: null },
    { trade_date: 20261109, value: 6700, extra_json: null },
    { trade_date: 20261110, value: null, extra_json: null },
  ];
  const option = buildChartOption(points, closes, [], {
    name: "红利低波 · PE-TTM · 10年分位",
    valuationIndexName: "红利低波",
    percent: true,
    percentile: true,
    decimals: 1,
    dark: false,
    range: "all",
    last: 20261106,
  });
  expect(option.legend).toMatchObject({ data: ["红利低波 · PE-TTM · 10年分位", "红利低波 收盘"] });
  expect(option.xAxis).toMatchObject({ min: dayTime(20131219), max: dayTime(20261109) });
  expect(option.dataZoom).toMatchObject([
    { startValue: dayTime(20131219), endValue: dayTime(20261109) },
    { startValue: dayTime(20131219), endValue: dayTime(20261109) },
  ]);
  const lines = option.series as {
    name: string;
    data: unknown[];
    tooltip: { valueFormatter: (value: unknown, index: number) => string };
  }[];
  expect(lines[1]?.name).toBe("红利低波 收盘");
  expect(lines[1]?.data[1]).toEqual([dayTime(20131219), 1200]);
  expect(lines[1]?.tooltip.valueFormatter(1200, 1)).toBe("1200.00 点");
});

it.each([false, true])("备用点的日线／月均和叠加线保留来源标注（月均=%s）", (monthly) => {
  const daily = [
    { trade_date: 20261112, value: 44, extra_json: null },
    { trade_date: 20261113, value: 46, extra_json: '{"source":"akshare"}' },
  ];
  const overlay = [{ trade_date: 20261113, value: 4520, extra_json: '{"source":"akshare"}' }];
  const option = buildChartOption(monthly ? monthlyAverage(daily, 20261113) : daily, overlay, [], {
    name: "前 5%",
    percent: true,
    decimals: 1,
    dark: true,
    range: "all",
    last: 20261113,
  });
  const lines = option.series as {
    data: unknown[];
    tooltip: { valueFormatter: (value: unknown, index: number) => string };
  }[];
  const index = monthly ? 0 : 1;
  expect(lines[0]!.data[index]).toMatchObject({
    symbol: "diamond",
    name: monthly ? "月均含 AKShare 备用源" : "AKShare 备用源",
  });
  expect(lines[0]!.tooltip.valueFormatter(46, index)).toContain("AKShare 备用源");
  expect(lines[1]!.data[0]).toMatchObject({ symbol: "diamond", name: "AKShare 备用源" });
  expect(lines[1]!.tooltip.valueFormatter(4520, 0)).toContain("4520.00 点（AKShare 备用源）");
  const chart = init(null, undefined, { renderer: "svg", ssr: true, width: 500, height: 350 });
  try {
    chart.setOption(option);
    expect(chart.renderToSVGString().match(/fill="#ffd085"/g)?.length).toBeGreaterThanOrEqual(2);
  } finally {
    chart.dispose();
  }
});
