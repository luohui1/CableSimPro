import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const frontend = fileURLToPath(new URL("../", import.meta.url));
const server = await createServer({
  configFile: false,
  root: frontend,
  server: { middlewareMode: true },
  optimizeDeps: { noDiscovery: true, include: [] },
  resolve: { alias: { "@": path.join(frontend, "src") } },
});
after(() => server.close());

const { PageHeader, KpiStrip, visibleKpiItems } = await server.ssrLoadModule("/src/components/page-layout.tsx");
const { UnitField } = await server.ssrLoadModule("/src/components/unit-field.tsx");
const { TraceDisclosure } = await server.ssrLoadModule("/src/components/trace-disclosure.tsx");
const { IecPipelineCard } = await server.ssrLoadModule("/src/components/iec-pipeline-card.tsx");
const { extractResultBreakdowns, resultBreakdownSourceLabel } = await server.ssrLoadModule("/src/lib/result-breakdowns.ts");
const { iecRunBasis } = await server.ssrLoadModule("/src/lib/iec-run-basis.ts");
const { restoreStudyResultSelection, resolveResultInspectorCollapsed } = await server.ssrLoadModule("/src/lib/study-result-selection.ts");
const { extractStandardMissingField, standardMissingFields, standardCheckAction, standardCheckFieldPath } = await server.ssrLoadModule("/src/features/type/standard-check.tsx");
const { TypeBatchActions, shouldShowTypeBatchBar } = await server.ssrLoadModule("/src/features/type/batch-actions.tsx");
const { TypeNavigationContext } = await server.ssrLoadModule("/src/features/type/navigation.tsx");
const { sweepSummarySourceLabel } = await server.ssrLoadModule("/src/lib/sweep-summary.ts");
const { ResourceSourceReference } = await server.ssrLoadModule("/src/features/resources/source-reference.tsx");
const { focusRequestField } = await server.ssrLoadModule("/src/features/documents/request-fields.ts");

test("PageHeader 单行呈现步骤标签、标题、Tooltip 说明图标、数量 Badge 与下一步出口（不渲染说明段落）", () => {
  const html = renderToStaticMarkup(
    createElement(PageHeader, {
      step: "步骤 3 / 8 · 要求",
      title: "标准核对",
      count: "17 项",
      description: "逐条比对当前设计尺寸、实测与工程输入。",
      nextStep: { label: "下一步：电气参数", onClick: () => {} },
    }),
  );
  assert.match(html, /data-slot="page-header"/);
  assert.doesNotMatch(html, /data-slot="card"/);
  assert.match(html, /步骤 3 \/ 8 · 要求/);
  assert.match(html, /标准核对/);
  assert.match(html, /17 项/);
  assert.match(html, /data-slot="page-header-info"/);
  assert.match(html, /aria-label="说明：逐条比对当前设计尺寸、实测与工程输入。"/);
  assert.doesNotMatch(html, />逐条比对当前设计尺寸、实测与工程输入。</);
  assert.match(html, /下一步：电气参数/);

  const noDescription = renderToStaticMarkup(
    createElement(PageHeader, { title: "交付" }),
  );
  assert.doesNotMatch(noDescription, /data-slot="page-header-info"/);
});

test("PageHeader 标题设置 shrink-0 不被压窄为 0，窄屏允许右侧操作区折行", () => {
  const html = renderToStaticMarkup(
    createElement(PageHeader, {
      step: "步骤 3 / 8 · 要求",
      title: "标准核对",
      actions: createElement("span", null, "补录数据"),
    }),
  );
  assert.match(html, /<h2[^>]*class="[^"]*page-header-title[^"]*shrink-0[^"]*"[^>]*>标准核对<\/h2>/);
  const css = fs.readFileSync(path.join(frontend, "src/components/page-layout.css"), "utf8");
  const headerRule = css.match(/\.page-header\s*\{[^}]*\}/)?.[0] || "";
  const titleRule = css.match(/\.page-header-title\s*\{[^}]*\}/)?.[0] || "";
  assert.match(headerRule, /flex-wrap:\s*wrap/);
  assert.doesNotMatch(headerRule, /max-height:\s*48px/);
  assert.match(titleRule, /flex-shrink:\s*0/);
});

test("TypeBatchActions 在 0 选中且无待核实批次时不渲染批量操作面板，选中 ≥1 项后显示单行操作条", () => {
  assert.equal(shouldShowTypeBatchBar({ selectedCount: 0, unresolved: false }), false);
  assert.equal(shouldShowTypeBatchBar({ selectedCount: 1, unresolved: false }), true);
  assert.equal(shouldShowTypeBatchBar({ selectedCount: 0, unresolved: true }), true);

  const client = new QueryClient();
  const nav = {
    location: { module: "list", tab: "all", theme: "light" },
    navigate: () => {},
    onTheme: () => {},
  };
  const renderBatch = (selected) =>
    renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client },
        createElement(
          TypeNavigationContext.Provider,
          { value: nav },
          createElement(TypeBatchActions, {
            selected,
            hiddenCount: 0,
            onClear: () => {},
          }),
        ),
      ),
    );

  const prevSessionStorage = globalThis.sessionStorage;
  globalThis.sessionStorage = {
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {},
  };
  try {
    const emptyHtml = renderBatch([]);
    assert.equal(emptyHtml, "");
    assert.doesNotMatch(emptyHtml, /type-batch-toolbar/);

    const selectedHtml = renderBatch([
      {
        id: "type-1",
        name: "YJV22 8.7/15kV 3x300",
        version: "1.0.0",
        updated: "2026-12-01T00:00:00Z",
        status: "draft",
        raw: { revision: 1 },
      },
    ]);
    assert.match(selectedHtml, /data-slot="type-batch-toolbar"/);
    assert.match(selectedHtml, /已选 1 项/);
    assert.match(selectedHtml, /预览批量操作/);
    assert.match(selectedHtml, /清除选择/);
  } finally {
    if (prevSessionStorage === undefined) delete globalThis.sessionStorage;
    else globalThis.sessionStorage = prevSessionStorage;
  }
});

test("KpiStrip 仅渲染真实有值卡片（最多 4 张），无值或全空时不渲染且无量纲 1 不显示伪单位", () => {
  const emptyHtml = renderToStaticMarkup(
    createElement(KpiStrip, {
      items: [
        { id: "a", label: "载流量", value: null, unit: "A" },
        { id: "b", label: "温度", value: undefined, unit: "°C" },
        { id: "c", label: "电阻", value: "" },
        { id: "d", label: "占位", value: "—" },
        { id: "e", label: "非法", value: Number.NaN },
      ],
    }),
  );
  assert.equal(emptyHtml, "");

  const items = [
    { id: "i1", label: "允许电流", value: "615.4", unit: "A", source: "保存运行" },
    { id: "i2", label: "待补数据", value: 0, unit: "项", tone: "warning", onClick: () => {}, active: true },
    { id: "i3", label: "损耗因数", value: "0.2070", unit: "1" },
    { id: "i4", label: "空值跳过", value: null, unit: "K" },
    { id: "i5", label: "最热导体", value: "90.0", unit: "°C" },
    { id: "i6", label: "超出上限", value: "999", unit: "W/m" },
  ];
  assert.equal(visibleKpiItems(items).length, 4);

  const html = renderToStaticMarkup(createElement(KpiStrip, { items }));
  assert.match(html, /data-slot="kpi-strip"/);
  assert.match(html, /data-count="4"/);
  assert.match(html, /615\.4/);
  assert.match(html, />A</);
  assert.match(html, />0</);
  assert.match(html, /aria-pressed="true"/);
  assert.match(html, /0\.2070/);
  assert.doesNotMatch(html, /kpi-card-unit">1</);
  assert.doesNotMatch(html, /空值跳过/);
  assert.doesNotMatch(html, /超出上限/);
});

test("UnitField 将物理单位内嵌到 InputGroupAddon，无量纲 1 不显示伪单位尾缀", () => {
  const withUnit = renderToStaticMarkup(
    createElement(UnitField, {
      label: "导体截面",
      ariaLabel: "导体截面",
      unit: "mm²",
      value: "300",
      onChange: () => {},
    }),
  );
  assert.match(withUnit, /data-slot="input-group"/);
  assert.match(withUnit, /aria-label="导体截面"/);
  assert.match(withUnit, /mm²/);

  const dimensionless = renderToStaticMarkup(
    createElement(UnitField, {
      label: "护套损耗因数",
      unit: "1",
      value: "0.2070",
      onChange: () => {},
    }),
  );
  assert.doesNotMatch(dimensionless, /class="[^"]*unit[^"]*">1</);
});

test("TraceDisclosure 基于标准折叠组件渲染并支持复制摘要", () => {
  const trace = renderToStaticMarkup(
    createElement(TraceDisclosure, {
      title: "版本摘要",
      summary: "a1b2c3d4e5f6",
      copyText: "a1b2c3d4e5f6",
      defaultOpen: true,
    }, createElement("code", null, "a1b2c3d4e5f6")),
  );
  assert.match(trace, /data-slot="disclosure"/);
  assert.match(trace, /a1b2c3d4e5f6/);
  assert.match(trace, /复制摘要/);
});

test("resolveResultInspectorCollapsed 在视口 < 1600px 时默认收起检查器并尊重用户手动切换", () => {
  assert.equal(resolveResultInspectorCollapsed(1366, null), true);
  assert.equal(resolveResultInspectorCollapsed(1599, null), true);
  assert.equal(resolveResultInspectorCollapsed(1600, null), false);
  assert.equal(resolveResultInspectorCollapsed(1920, null), false);
  assert.equal(resolveResultInspectorCollapsed(1366, false), false);
  assert.equal(resolveResultInspectorCollapsed(1920, true), true);
  assert.equal(resolveResultInspectorCollapsed(undefined, null), false);
  assert.equal(resolveResultInspectorCollapsed(Number.NaN, null), false);
});

test("IecPipelineCard 严格只展示已保存字段：λ1/λ2 无量纲不拼 ' 1'、缺损耗分量不捏造 Wc=I²R、缺项显示未输出并内嵌 T1–T4 比例条与 KaTeX 代入式", () => {
  const caseRow = {
    case_id: "case-1",
    status: "succeeded",
    results: [
      { key: "thermal_resistance.insulation", entity: "cable/a", case: "rating", status: "available", value: 0.412, unit: "K·m/W" },
      { key: "x-cablesim.iec60287.thermal_resistance.bedding", entity: "cable/a", case: "rating", status: "available", value: 0.055, unit: "K·m/W" },
      { key: "thermal_resistance.oversheath", entity: "cable/a", case: "rating", status: "available", value: 0.089, unit: "K·m/W" },
      { key: "thermal_resistance.external", entity: "cable/a", case: "rating", status: "available", value: 1.24, unit: "K·m/W" },
    ],
    artifacts: {
      "x-cablesim.iec60287-trace": {
        rating_components: {
          ampacity_a: 615.4,
          temperature_c: 90,
          temperature_headroom_k: 70,
          ac_resistance_ohm_m: 0.0000912,
          dielectric_loss_w_m: 0.42,
          lambda1: 0.207,
          lambda2: 0,
          t1_k_m_w: 0.412,
          t2_k_m_w: null,
          t3_k_m_w: 0.089,
          t4_k_m_w: 1.24,
        },
      },
    },
  };
  const snapshot = {
    cases: [
      {
        case_id: "case-1",
        input: {
          sections: [{ medium: { surface_temperature: 293.15 } }],
        },
      },
    ],
  };
  const breakdowns = extractResultBreakdowns(caseRow, "cable/a");
  assert.equal(breakdowns.losses.available, false);
  assert.equal(breakdowns.thermal.available, true);

  const html = renderToStaticMarkup(
    createElement(IecPipelineCard, {
      caseRow,
      snapshot,
      expectedCurrent: 615.4,
      breakdowns,
    }),
  );

  // 1. λ1、λ2 无量纲格式化不带 " 1"
  assert.match(html, />0\.2070</);
  assert.match(html, />0\.0000</);
  assert.doesNotMatch(html, /0\.2070\s+1/);
  assert.doesNotMatch(html, /0\.0000\s+1/);

  // 2. 缺失的 T2 明确显示“未输出”，θamb 显示保存输入快照来源标签
  assert.match(html, /<dt>T2<\/dt><dd class="is-muted">未输出<\/dd>/);
  assert.match(html, /保存工况输入快照：地表温度/);

  // 3. 无保存损耗分项时不画损耗比例条、不前端反算 Wc
  assert.doesNotMatch(html, /已保存损耗分解/);
  assert.doesNotMatch(html, /loss-bars-list/);

  // 4. 已有 T1–T4 值时内嵌比例条与第 4 步公式
  assert.match(html, /thermal-stack-svg/);
  assert.match(html, /I = 615\.4 A/);
  assert.match(html, /IEC 60287 允许电流公式/);
});

test("extractStandardMissingField 严格从标准核对工件已保存缺项声明读取“缺：字段名”，已满足或未覆盖项不捏造缺项", () => {
  assert.equal(
    extractStandardMissingField({ verdict: "passed", actual: 4.6, limit: 4.5 }),
    null,
  );
  assert.equal(
    extractStandardMissingField({ verdict: "uncovered", reason: "标准未覆盖该结构" }),
    null,
  );
  assert.equal(
    extractStandardMissingField({ verdict: "passed", reason: "缺少不影响本项的说明" }),
    null,
  );

  const fromBasis = extractStandardMissingField(
    {
      verdict: "uncovered",
      source_status: "input-missing",
      basis_missing_fields: [{ field: "/armour_material", label: "铠装材料" }],
    },
  );
  assert.deepEqual(fromBasis, {
    shortText: "缺：铠装材料",
    detailText: "待补齐：铠装材料",
  });

  const definitionsAreNotMissing = extractStandardMissingField(
    {
      verdict: "missing",
      engineering_inputs: [{ field: "screen_short_circuit_ka", label: "金属屏蔽短路电流" }],
      reason: "待录入金属屏蔽短路容量与工程依据",
    },
  );
  assert.equal(definitionsAreNotMissing, null);

  const fromMissingInputs = extractStandardMissingField(
    {
      verdict: "missing",
      actual: 5.1,
      missing_input_fields: [{ field: "/cable_types/cable/cores/core/conductor/r20", label: "导体电阻" }],
    },
  );
  assert.deepEqual(fromMissingInputs, {
    shortText: "缺：导体电阻",
    detailText: "待补齐：导体电阻",
  });
});

test("IEC 保存运行依据仅来自所选 trace 声明", () => {
  const caseRow = trace => ({ artifacts: { "x-cablesim.iec60287-trace": trace } });
  assert.deepEqual(iecRunBasis(caseRow({
    reference_basis: "tb880_reference",
    result_scope: "旧版 TB880 参考复现，不能作为 IEC 2023 工程结论",
  })), { label: "CIGRE TB 880 参考复现", referenceOnly: true });
  assert.deepEqual(iecRunBasis(caseRow({
    reference_basis: "iec2023",
    electrical_basis: "IEC 60287-1-1:2023",
    sources: ["IEC 60287-2-1:2023"],
  })), { label: "IEC 60287-1-1:2023 · IEC 60287-2-1:2023", referenceOnly: false });
  assert.deepEqual(iecRunBasis({}), { label: "依据未声明", referenceOnly: false });
});

test("结果模式往返只恢复仍存在的模块、保存运行、工况与预览", () => {
  const runs = [{
    id: "run-1",
    snapshot: { module: "", cases: [{ case_id: "case-1" }, { case_id: "case-0" }] },
    output: { cases: [{ case_id: "case-1" }, { case_id: "case-0" }] },
  }];
  const selection = { module: "ampacity", run: "run-1", case: "case-1", view: "three" };
  assert.deepEqual(
    restoreStudyResultSelection(selection, { calculatedModule: "ampacity", resultModules: ["ampacity"], runs }),
    selection,
  );
  assert.deepEqual(
    restoreStudyResultSelection({ ...selection, case: "removed" }, { calculatedModule: "ampacity", resultModules: ["ampacity"], runs }),
    { ...selection, case: "" },
  );
  assert.deepEqual(
    restoreStudyResultSelection(selection, { calculatedModule: "ampacity", resultModules: ["ampacity"], runs: [] }),
    { module: "ampacity", run: "", case: "", view: "three" },
  );
  assert.deepEqual(
    restoreStudyResultSelection({ ...selection, run: "", case: "case-0" }, { calculatedModule: "ampacity", resultModules: ["ampacity"], runs }),
    { module: "ampacity", run: "", case: "case-0", view: "three" },
  );
  assert.deepEqual(
    restoreStudyResultSelection({ ...selection, module: "removed" }, { calculatedModule: "ampacity", resultModules: ["ampacity"], runs }),
    { module: "ampacity", run: "", case: "", view: "three" },
  );
});

test("标准核对动作将点分隔字段转换为 JSON Pointer", () => {
  assert.equal(
    standardCheckFieldPath("cable_types.0.cores.0.layers.3.minimum_tape_thickness"),
    "/cable_types/0/cores/0/layers/3/minimum_tape_thickness",
  );
  assert.equal(
    standardCheckFieldPath("/cable_types/0/cores/0/layers/3/minimum_tape_thickness"),
    "/cable_types/0/cores/0/layers/3/minimum_tape_thickness",
  );
});

test("标准核对处理入口优先聚焦声明字段，并避开不存在的 parameters 路由", () => {
  const engineering = standardCheckAction({
    verdict: "missing",
    missing_input_fields: [{ field: "/engineering/screen_current_ka", label: "屏蔽短路电流" }],
    engineering_inputs: [{ field: "/engineering/screen_current_ka", label: "屏蔽短路电流" }],
  }, "cable");
  assert.deepEqual(engineering, {
    kind: "engineering",
    field: "/engineering/screen_current_ka",
    label: "屏蔽短路电流",
  });
  assert.deepEqual(standardCheckAction({
    verdict: "missing",
    basis: "measurement",
    missing_input_fields: [{ field: "/layers/common/screen/r20", label: "屏蔽电阻" }],
    path: "/layers/common/screen/r20",
  }, "cable"), {
    kind: "measurement",
    field: "/layers/common/screen/r20",
    label: "屏蔽电阻",
  });
  assert.deepEqual(standardCheckAction({
    verdict: "missing",
    basis_missing_fields: [{ field: "/cable_types/cable/cores/core/conductor/standard_kind", label: "导体材料标准类别" }],
  }, "cable"), {
    kind: "basis",
    field: "/cable_types/cable/cores/core/conductor/standard_kind",
    label: "导体材料标准类别",
  });
  const parameterAction = standardCheckAction({
    status: "missing",
    missing_parameters: ["temperature_k"],
  }, "cable");
  assert.equal(parameterAction?.kind, "route");
  assert.equal(parameterAction?.module, "requirements");
  assert.equal(parameterAction?.tab, "list");
});

test("派生值来源标签仅标注前端合计与扫描估算", () => {
  assert.equal(resultBreakdownSourceLabel("thermal"), "由保存分项合计");
  assert.equal(resultBreakdownSourceLabel("loss", null), "由保存分项合计");
  assert.equal(resultBreakdownSourceLabel("loss", 4.7), undefined);
  assert.equal(sweepSummarySourceLabel("区间平均每增加 0.1 K·m/W 约降 22 A"), "由扫描点估算");
  assert.equal(sweepSummarySourceLabel("尚不足两个有效采样点"), undefined);
});

test("ResourceSourceReference 与 focusRequestField 兼容标准 Disclosure 折叠容器与深层请求字段聚焦", () => {
  const plainHtml = renderToStaticMarkup(
    createElement(ResourceSourceReference, { reference: "GB/T 12706.2—2020 表 7", label: "出处 1" }),
  );
  assert.doesNotMatch(plainHtml, /data-slot="disclosure"/);
  assert.match(plainHtml, /GB\/T 12706\.2—2020 表 7/);

  const structuredHtml = renderToStaticMarkup(
    createElement(ResourceSourceReference, {
      reference: JSON.stringify({ record_id: "materials-table/r1/density", source_sha256: "a".repeat(64) }),
      label: "出处 2",
    }),
  );
  assert.match(structuredHtml, /data-slot="disclosure"/);
  assert.match(structuredHtml, /resource-source-reference/);
  assert.match(structuredHtml, /查看结构化出处原文/);

  let triggerClicked = false;
  let innerFocused = false;
  const innerCombobox = {
    focus() {
      innerFocused = true;
    },
    scrollIntoView() {},
  };
  const closedDisclosure = {
    querySelector(sel) {
      return sel === '[data-slot="collapsible-trigger"]'
        ? { click() { triggerClicked = true; } }
        : null;
    },
  };
  const fieldWrapper = {
    dataset: { requestPath: "/method" },
    closest(sel) {
      if (sel === '[data-slot="disclosure"][data-state="closed"]') return closedDisclosure;
      return null;
    },
    matches() {
      return false;
    },
    querySelector() {
      return innerCombobox;
    },
  };
  const prevDoc = globalThis.document;
  globalThis.document = {
    querySelectorAll() {
      return [fieldWrapper];
    },
  };
  try {
    focusRequestField("/method");
  } finally {
    globalThis.document = prevDoc;
  }
  assert.equal(triggerClicked, true);
  assert.equal(innerFocused, true);
});
