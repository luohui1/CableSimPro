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
  server: { middlewareMode: true, hmr: false },
  optimizeDeps: { noDiscovery: true, include: [] },
  resolve: { preserveSymlinks: true, alias: { "@": path.join(frontend, "src") } },
});
after(() => server.close());

const { PageHeader, KpiStrip, InputPageLayout, visibleKpiItems } = await server.ssrLoadModule("/src/components/page-layout.tsx");
const { UnitField } = await server.ssrLoadModule("/src/components/unit-field.tsx");
const { TraceDisclosure } = await server.ssrLoadModule("/src/components/trace-disclosure.tsx");
const { IecPipelineCard } = await server.ssrLoadModule("/src/components/iec-pipeline-card.tsx");
const { extractResultBreakdowns, resultBreakdownSourceLabel } = await server.ssrLoadModule("/src/lib/result-breakdowns.ts");
const { iecRunBasis } = await server.ssrLoadModule("/src/lib/iec-run-basis.ts");
const {
  computeResultInspectorTargetCollapsed,
  restoreStudyResultSelection,
  resolveResultInspectorCollapsed,
} = await server.ssrLoadModule("/src/lib/study-result-selection.ts");
const {
  batchAxisSampleCount,
  batchGridSampleCounts,
  createBatchConfigurationSummary,
  createBatchDatasetSnapshotSummary,
} = await server.ssrLoadModule("/src/lib/batch-space.ts");
const { focusPreflightField } = await server.ssrLoadModule("/src/lib/missing-input.ts");
const { resolveRatingResultRowDisplay } = await server.ssrLoadModule("/src/features/type/rating-table.tsx");
const { matchConvergenceJobForRun } = await server.ssrLoadModule("/src/features/field/adaptive-convergence.tsx");
const {
  extractStandardMissingField,
  groupStandardCheckRows,
  standardCheckAction,
  standardCheckFieldPath,
  validateStandardCheckCounts,
} = await server.ssrLoadModule("/src/features/type/standard-check.tsx");
const { TypeBatchActions, shouldShowTypeBatchBar } = await server.ssrLoadModule("/src/features/type/batch-actions.tsx");
const { TypeNavigationContext } = await server.ssrLoadModule("/src/features/type/navigation.tsx");
const { sweepSummarySourceLabel } = await server.ssrLoadModule("/src/lib/sweep-summary.ts");
const { ResourceSourceReference } = await server.ssrLoadModule("/src/features/resources/source-reference.tsx");
const { focusRequestField, resolveRequestFocusTarget } = await server.ssrLoadModule("/src/features/documents/request-fields.ts");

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

test("resolveRatingResultRowDisplay 结果行仅读取保存 condition 或固定快照，不混入草稿，缺失显示未输出", () => {
  const fromSaved = resolveRatingResultRowDisplay(
    {
      id: "case-1",
      name: "原结果名",
      value_a: 620.5,
      condition: {
        name: "夏季直埋",
        layout: "trefoil",
        ambient_temperature_c: 25,
        depth_m: 1.0,
        soil_rho_k_m_w: 1.2,
        source: "GB 50217",
      },
    },
    {
      name: "快照旧名",
      layout: "flat",
      ambient_temperature_c: 20,
    },
  );
  assert.equal(fromSaved.name, "夏季直埋");
  assert.equal(fromSaved.layout, "trefoil");
  assert.equal(fromSaved.ambientTemperatureC, 25);
  assert.equal(fromSaved.depthM, 1.0);
  assert.match(fromSaved.conditionSummary, /直埋 · 品字 · 25\.0 °C · 1\.00 m · 1\.20 K·m\/W/);

  const fromSnapshot = resolveRatingResultRowDisplay(
    { id: "case-2", value_a: 510 },
    { name: "空气工况", layout: "air", ambient_temperature_c: 40, source: "设计任务书" },
  );
  assert.equal(fromSnapshot.name, "空气工况");
  assert.equal(fromSnapshot.conditionSummary, "空气 · 40.0 °C");

  const missingSavedCondition = resolveRatingResultRowDisplay(
    { id: "case-3", value_a: 480 },
    undefined,
  );
  assert.equal(missingSavedCondition.name, "未输出");
  assert.equal(missingSavedCondition.conditionSummary, "未输出");
  assert.equal(missingSavedCondition.hasSavedCondition, false);

});

test("低压四芯标准核对仅第 4 芯不满足时 KPI=1、筛选出 1 组 1 行，且保留历史快照额外芯", () => {
  const cores = [{ id: "core-1" }, { id: "core-2" }, { id: "core-3" }, { id: "core-4" }];
  const rows = [
    { id: "r1", title: "绝缘最薄厚度", verdict: "passed", target: { scope: "core", core_id: "core-1" } },
    { id: "r2", title: "绝缘最薄厚度", verdict: "passed", target: { scope: "core", core_id: "core-2" } },
    { id: "r3", title: "绝缘最薄厚度", verdict: "passed", target: { scope: "core", core_id: "core-3" } },
    { id: "r4", title: "绝缘最薄厚度", verdict: "failed", target: { scope: "core", core_id: "core-4" } },
    { id: "r5", title: "外护套标称厚度", verdict: "passed", target: { scope: "common" } },
  ];
  const counts = validateStandardCheckCounts({ passed: 4, failed: 1 }, rows);
  assert.equal(counts.failed, 1);
  assert.equal(counts.passed, 4);
  assert.equal("missing" in counts, false);
  assert.equal("uncovered" in counts, false);

  const failedGroups = groupStandardCheckRows(rows, cores, "failed");
  assert.equal(failedGroups.length, 1);
  assert.equal(failedGroups[0].baseLabel, "芯 4");
  assert.equal(failedGroups[0].label, "芯 4 · 不满足 1");
  assert.deepEqual(failedGroups[0].rows.map((r) => r.id), ["r4"]);

  const historicalExtraCore = groupStandardCheckRows(rows, cores.slice(0, 3), "failed");
  assert.equal(historicalExtraCore.length, 1);
  assert.equal(historicalExtraCore[0].baseLabel, "芯 4");
  assert.equal(historicalExtraCore[0].rows[0].id, "r4");
});

test("validateStandardCheckCounts 拒绝缺失已出现判定的保存计数，且只保留已声明键", () => {
  const rows = [
    { id: "r1", verdict: "passed" },
    { id: "r2", verdict: "failed" },
  ];
  assert.throws(
    () => validateStandardCheckCounts({ passed: 1 }, rows),
    /要求统计缺少已出现判定的保存计数/,
  );
  assert.throws(
    () => validateStandardCheckCounts({ passed: 2, failed: 1 }, rows),
    /不一致/,
  );
  assert.deepEqual(
    validateStandardCheckCounts({ passed: 1, failed: 1, missing: 0 }, rows),
    { passed: 1, failed: 1, missing: 0 },
  );
});

test("铜带屏蔽实际“待补：”前缀可提取缺项并打开工程输入聚焦第一个缺项", () => {
  const row = {
    verdict: "missing",
    actual: 25,
    unit: "mm²",
    target: { scope: "core", core_id: "core-1", role: "screen" },
    reason:
      "需工程输入与短路容量依据；待补：屏蔽短路电流、屏蔽短路持续时间、屏蔽短路容量依据。标准未规定固定截面，不据此判为通过。",
    engineering_inputs: [
      { field: "/cable_types/c1/cores/core-1/layers/screen/engineering/screen_area", label: "屏蔽设计截面" },
      { field: "/cable_types/c1/cores/core-1/layers/screen/engineering/fault_current", label: "屏蔽短路电流" },
      { field: "/cable_types/c1/cores/core-1/layers/screen/engineering/fault_duration", label: "屏蔽短路持续时间" },
      { field: "/cable_types/c1/cores/core-1/layers/screen/engineering/capacity_reference", label: "屏蔽短路容量依据" },
    ],
  };
  assert.deepEqual(extractStandardMissingField(row), {
    shortText: "缺：屏蔽短路电流、屏蔽短路持续时间、屏蔽短路容量依据",
    detailText: row.reason,
  });
  assert.deepEqual(standardCheckAction(row, "c1"), {
    kind: "engineering",
    field: "/cable_types/c1/cores/core-1/layers/screen/engineering/fault_current",
    label: "屏蔽短路电流",
  });

  // 兼容“待补齐：”，不误匹配泛化“待补数据”
  assert.equal(
    extractStandardMissingField({ verdict: "missing", reason: "待补齐：导体直流电阻" })?.shortText,
    "缺：导体直流电阻",
  );
  assert.equal(
    extractStandardMissingField({ verdict: "missing", reason: "待补数据后重算" }),
    null,
  );
  // 原因中的名称不在 engineering_inputs 中时，不盲目匹配第一个工程输入定义
  const unmatched = standardCheckAction({
    verdict: "missing",
    reason: "待补：未登记项。",
    engineering_inputs: [{ field: "/eng/other", label: "其他字段" }],
  }, "c1");
  assert.notEqual(unmatched?.kind, "engineering");
});

test("matchConvergenceJobForRun 仅按明确运行 ID 关联匹配，不因 study 相同误绑其他历史运行", () => {
  const jobA = {
    id: "conv-a",
    study: "study-1",
    source_run_id: "run-source-a",
    rating_run_id: "run-rating-a",
    current_run_id: "run-current-a",
    rows: [{ run_id: "run-mesh-2" }],
    attempts: [{ run_id: "run-attempt-3" }],
    history_attempts: [{ run_id: "run-parent-1" }],
    validation_history: { rows: [{ run_id: "run-val-4" }] },
    run_executions: { "run-exec-5": { actual_cpu_seconds: 10 } },
  };
  for (const id of [
    "run-source-a",
    "run-rating-a",
    "run-current-a",
    "run-mesh-2",
    "run-attempt-3",
    "run-parent-1",
    "run-val-4",
    "run-exec-5",
  ]) {
    assert.equal(matchConvergenceJobForRun([jobA], id)?.id, "conv-a");
  }
  assert.equal(matchConvergenceJobForRun([jobA], "run-unrelated-same-study"), undefined);
  assert.equal(matchConvergenceJobForRun([jobA], ""), undefined);
});

test("离散与连续采样轴点数计数共用函数：未完成返回 null 不显示兜底总数", () => {
  assert.equal(batchAxisSampleCount({ choices: ["a", "b", "c"], levels: 2 }), 3);
  assert.equal(batchAxisSampleCount({ choices: [], levels: 4 }), 4);
  assert.equal(batchAxisSampleCount({ levels: "5" }), 5);
  assert.equal(batchAxisSampleCount({ levels: 2 }), 2);
  assert.equal(batchAxisSampleCount({ levels: "" }), null);
  assert.equal(batchAxisSampleCount({ levels: "1" }), null);
  assert.equal(batchAxisSampleCount({ levels: "2.5" }), null);

  assert.deepEqual(
    batchGridSampleCounts([
      { choices: ["trefoil", "flat", "ducts"], levels: "2" },
      { levels: "4" },
    ]),
    { perAxis: [3, 4], total: 12 },
  );
  assert.deepEqual(
    batchGridSampleCounts([
      { choices: ["trefoil", "flat", "ducts"] },
      { levels: "" },
    ]),
    { perAxis: [3, null], total: null },
  );
  assert.deepEqual(batchGridSampleCounts([]), { perAxis: [], total: null });
});

test("批量历史数据集快照摘要仅读所选数据集固定来源与配置，与当前可编辑配置区分", () => {
  const datasetSummary = createBatchDatasetSnapshotSummary(
    {
      id: "ds-old",
      created: "2026-08-01T10:00:00Z",
      status: "completed",
      historical: true,
      configuration_revision: 2,
      sample_count: 12,
      valid_count: 11,
      plan_sha256: "b".repeat(64),
      source: { workspace_revision: 3, study_revision: 5 },
      parameter_space: {
        sampling: "grid",
        seed: 7,
        source: "任务书 v2",
        axes: [
          { name: "layout", label: "排列", choices: ["a", "b", "c"] },
          { name: "soil_rho", label: "土壤热阻率", choices: [], minimum: 0.6, maximum: 1, levels: 4, unit: "K·m/W" },
        ],
      },
      execution: { backend: "slurm" },
      method: { name: "FEM", version: "1.2.0" },
    },
    undefined,
    false,
    false,
  );
  assert.ok(datasetSummary);
  assert.match(datasetSummary.caseLabel, /固定数据集快照/);
  assert.equal(datasetSummary.items.find((i) => i.label === "配置修订")?.value, "第 2 版（固定）");
  assert.equal(datasetSummary.items.find((i) => i.label === "固定来源")?.value, "工程 v3 · 研究 v5");
  assert.equal(datasetSummary.items.find((i) => i.label === "排列")?.value, "离散 · 3 个选项");
  assert.match(datasetSummary.items.find(i => i.label === "土壤热阻率").value, /0\.6.* – 1.*（4 点）/);
  assert.equal(createBatchDatasetSnapshotSummary(undefined, undefined, false, false), null);

  const configSummary = createBatchConfigurationSummary(
    {
      lock_digest: "c".repeat(64),
      configuration: {
        revision: 9,
        definition: {
          source_module: "thermal-field",
          parameter_space: {
            sampling: "grid",
            axes: [{ choices: ["a", "b", "c"] }, { choices: [], levels: 4 }],
          },
        },
      },
      source_modules: [{ id: "thermal-field", title: "稳态温度场" }],
    },
    undefined,
    null,
    false,
    false,
  );
  assert.equal(configSummary.caseLabel, "当前可编辑配置");
  assert.equal(configSummary.items.find((i) => i.label === "采样规模")?.value, "N = 12 个独立样本（网格）");
});

test("computeResultInspectorTargetCollapsed 区分手动偏好、断点默认与临时展开恢复", () => {
  // 普通视图显式应用手动偏好
  assert.equal(computeResultInspectorTargetCollapsed({ viewportWidth: 1920, userOverride: true, temporaryExpanded: false }), true);
  assert.equal(computeResultInspectorTargetCollapsed({ viewportWidth: 1366, userOverride: false, temporaryExpanded: false }), false);
  // 无偏好按 1600px 断点
  assert.equal(computeResultInspectorTargetCollapsed({ viewportWidth: 1366, userOverride: null, temporaryExpanded: false }), true);
  assert.equal(computeResultInspectorTargetCollapsed({ viewportWidth: 1600, userOverride: null, temporaryExpanded: false }), false);
  // 方法 / Agent / 聚焦临时展开覆盖收起偏好，退出后恢复收起
  assert.equal(computeResultInspectorTargetCollapsed({ viewportWidth: 1920, userOverride: true, temporaryExpanded: true }), false);
  assert.equal(computeResultInspectorTargetCollapsed({ viewportWidth: 1920, userOverride: true, temporaryExpanded: true, temporaryDismissed: true }), true);
  assert.equal(computeResultInspectorTargetCollapsed({ viewportWidth: 1920, userOverride: true, temporaryExpanded: false }), true);
});

test("resolveRequestFocusTarget 与 focusRequestField 优先可用 combobox 并跳过 hidden / disabled / inert 控件", () => {
  // 假 DOM 要像浏览器一样在 focus() 后更新 document.activeElement：产品代码用
  // activeElement 核对焦点是否真的落到目标上，否则「聚焦隐藏/惰性容器」会被误判成功。
  let activeElement = null;
  const makeNode = (tag, attrs = {}, parentElement = null) => ({
    tagName: tag.toUpperCase(),
    parentElement,
    focused: false,
    hasAttribute(name) { return Object.prototype.hasOwnProperty.call(attrs, name) && attrs[name] !== false; },
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(attrs, name) ? String(attrs[name]) : null; },
    matches(sel) {
      if (tag === "input" && sel.includes("input")) return true;
      if (attrs.role === "combobox" && sel.includes('[role="combobox"]')) return true;
      return false;
    },
    focus() { this.focused = true; activeElement = this; },
    scrollIntoView() {},
  });

  const hiddenInput = makeNode("input", { type: "hidden", name: "conductor" });
  const disabledCombo = makeNode("button", { role: "combobox", disabled: true });
  const inertParent = makeNode("aside", { inert: true });
  const inertCombo = makeNode("button", { role: "combobox" }, inertParent);
  const visibleCombo = makeNode("button", { role: "combobox" });

  const container = {
    dataset: { requestPath: "/new_model/conductor" },
    tagName: "DIV",
    parentElement: null,
    hasAttribute() { return false; },
    getAttribute() { return null; },
    matches() { return false; },
    closest() { return null; },
    querySelectorAll(sel) {
      if (sel === '[role="combobox"]') return [disabledCombo, inertCombo, visibleCombo];
      if (sel.includes("input")) return [hiddenInput];
      return [];
    },
  };
  assert.equal(resolveRequestFocusTarget(container), visibleCombo);

  const prevDoc = globalThis.document;
  globalThis.document = { get activeElement() { return activeElement; }, querySelectorAll: () => [container] };
  try {
    assert.equal(focusRequestField("/new_model/conductor"), true);
    assert.equal(visibleCombo.focused, true);
    assert.equal(activeElement, visibleCombo, "焦点必须真的落到可见组合框上");
    assert.equal(hiddenInput.focused, false);
  } finally {
    globalThis.document = prevDoc;
  }

  // 仅有 hidden / disabled 时返回 false，不聚焦隐藏 input
  const blockedContainer = {
    ...container,
    querySelectorAll(sel) {
      if (sel === '[role="combobox"]') return [disabledCombo, inertCombo];
      if (sel.includes("input")) return [hiddenInput];
      return [];
    },
  };
  assert.equal(resolveRequestFocusTarget(blockedContainer), null);
});

test("focusPreflightField 在检查器 inert 解除并成功聚焦后才触发 onFocused", async () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  let isInert = true;
  let focused = false;
  let activeEl = null;

  const aside = {
    tagName: "ASIDE",
    parentElement: null,
    hasAttribute: (name) => name === "inert" && isInert,
    getAttribute: () => null,
  };
  const input = {
    tagName: "INPUT",
    parentElement: aside,
    hasAttribute: () => false,
    getAttribute: (name) => (name === "type" ? "number" : null),
    matches: (sel) => sel.includes("input"),
    focus() { activeEl = input; },
    scrollIntoView() {},
  };
  const fieldNode = {
    dataset: { fieldPath: "/sections/0/placements/0/x" },
    tagName: "DIV",
    parentElement: aside,
    hasAttribute: () => false,
    getAttribute: () => null,
    matches: () => false,
    closest: () => null,
    querySelectorAll: (sel) => (sel.includes("input") ? [input] : []),
  };

  const intervals = new Map();
  let nextId = 1;
  globalThis.document = {
    get activeElement() { return activeEl; },
    querySelector: () => null,
    querySelectorAll: (sel) => (sel === "[data-field-path]" ? [fieldNode] : []),
  };
  globalThis.window = {
    setInterval(fn) {
      const id = nextId++;
      intervals.set(id, fn);
      return id;
    },
    clearInterval(id) { intervals.delete(id); },
  };
  try {
    const cancel = focusPreflightField("/sections/0/placements/0/x", undefined, {
      onFocused: () => { focused = true; },
    });
    assert.equal(focused, false, "检查器处于 inert 时不应提前触发 onFocused");
    for (const fn of [...intervals.values()]) fn();
    assert.equal(focused, false, "仍为 inert 时保持等待");
    isInert = false;
    for (const fn of [...intervals.values()]) fn();
    assert.equal(focused, true, "解除 inert 且聚焦成功后触发 onFocused");
    assert.equal(activeEl, input);
    cancel();
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});

test("InputPageLayout 支持 canvasMax，且建议项 #13/#14/#15 与 #8 接线正确", () => {
  const html = renderToStaticMarkup(
    createElement(InputPageLayout, {
      canvas: createElement("div", null, "模型"),
      inspector: createElement("div", null, "参数"),
      canvasMax: true,
    }),
  );
  assert.match(html, /data-canvas-max="true"/);
  assert.match(html, /class="input-page-inspector"[^>]*inert/);

  const addStudySrc = fs.readFileSync(path.join(frontend, "src/components/add-study-dialog.tsx"), "utf8");
  assert.match(addStudySrc, /maxContentHeight="roomy"/);

  const workbenchCss = fs.readFileSync(path.join(frontend, "src/styles/workbench.css"), "utf8");
  assert.doesNotMatch(workbenchCss, /\.study-workbench\[data-canvas="max"\]\s*>\s*\.workbench-canvas/);

  const batchCss = fs.readFileSync(path.join(frontend, "src/features/type/batch.css"), "utf8");
  assert.match(batchCss, /\.type-batch-select-content\s+\.select-item[\s\S]*white-space:\s*nowrap/);

  const studyWorkspaceSrc = fs.readFileSync(path.join(frontend, "src/pages/study-workspace.tsx"), "utf8");
  assert.match(studyWorkspaceSrc, /onViewResults=\{returnToResults\}/);
});

test("layerGridFieldTarget 把真实 …/conductor/r20 缺项映射到分层网格的导体 R₂₀ 单元格", async () => {
  const { layerGridFieldTarget } = await server.ssrLoadModule("/src/components/cable-layer-grid.tsx");
  const rows = [
    {
      id: "/cable_types/cable-1/cores/0/conductor",
      specs: {
        area: { path: "/cable_types/cable-1/cores/0/conductor/nominal_area", label: "标称截面", unit: "mm²" },
        r20: { path: "/cable_types/cable-1/cores/0/conductor/r20", label: "R₂₀", unit: "Ω/km" },
      },
    },
    {
      id: "/cable_types/cable-1/cores/0/layers/0",
      specs: {
        thickness: { path: "/cable_types/cable-1/cores/0/layers/0/thickness", label: "厚度", unit: "mm" },
      },
    },
  ];
  assert.deepEqual(layerGridFieldTarget("/cable_types/cable-1/cores/0/conductor/r20", rows), {
    rowId: "/cable_types/cable-1/cores/0/conductor",
    quantity: "r20",
  });
  assert.deepEqual(layerGridFieldTarget("/cable_types/cable-1/cores/0/layers/0/thickness", rows), {
    rowId: "/cable_types/cable-1/cores/0/layers/0",
    quantity: "thickness",
  });
  assert.equal(layerGridFieldTarget("/cable_types/cable-1/rating/u0", rows), undefined);
  const lockedConductor = { ...rows[0], locked: { r20: true } };
  assert.equal(layerGridFieldTarget("/cable_types/cable-1/cores/0/conductor/r20", [lockedConductor]), undefined);
  assert.equal(layerGridFieldTarget("", rows), undefined);
});

test("focusPreflightField 4s 内始终无法聚焦时调用 onGiveUp（不静默清除），目标挂载并聚焦后调用 onFocused", async () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevNow = Date.now;
  let isInert = true;
  let focused = false;
  let gaveUp = false;
  let activeEl = null;

  const aside = {
    tagName: "ASIDE",
    parentElement: null,
    hasAttribute: (name) => name === "inert" && isInert,
    getAttribute: () => null,
  };
  const input = {
    tagName: "INPUT",
    parentElement: aside,
    hasAttribute: () => false,
    getAttribute: (name) => (name === "type" ? "number" : null),
    matches: (sel) => sel.includes("input"),
    focus() { activeEl = input; },
    scrollIntoView() {},
  };
  const fieldNode = {
    dataset: { fieldPath: "/cable_types/cable-1/cores/0/conductor/r20" },
    tagName: "DIV",
    parentElement: aside,
    hasAttribute: () => false,
    getAttribute: (name) => name === "role" ? "gridcell" : null,
    matches: (selector) => selector.includes('[tabindex="0"]'),
    closest: () => null,
    querySelectorAll: (sel) => (sel.includes("input") ? [input] : []),
  };

  const intervals = new Map();
  let nextId = 1;
  let now = 0;
  globalThis.document = {
    get activeElement() { return activeEl; },
    querySelector: () => null,
    querySelectorAll: (sel) => (sel === "[data-field-path]" ? [fieldNode] : []),
  };
  globalThis.window = {
    setInterval(fn) { const id = nextId++; intervals.set(id, fn); return id; },
    clearInterval(id) { intervals.delete(id); },
  };
  Date.now = () => now;
  const tick = () => { for (const fn of [...intervals.values()]) fn(); };
  try {
    const cancel = focusPreflightField(
      "/cable_types/cable-1/cores/0/conductor/r20",
      undefined,
      { onFocused: () => { focused = true; }, onGiveUp: () => { gaveUp = true; } },
    );
    tick();
    assert.equal(gaveUp, false, "4s 未到不得提前放弃");
    assert.equal(focused, false, "目标仍 inert 时不得提前完成");
    now = 4001;
    tick();
    assert.equal(gaveUp, true, "4s 定位失败必须给出可见反馈回调，而不是静默清除");
    assert.equal(focused, false);
    cancel();

    // 目标挂载且真正取得焦点后才完成（activeElement 核对）。
    now = 0;
    gaveUp = false;
    focused = false;
    isInert = true;
    const cancel2 = focusPreflightField(
      "/cable_types/cable-1/cores/0/conductor/r20",
      undefined,
      { onFocused: () => { focused = true; }, onGiveUp: () => { gaveUp = true; } },
    );
    tick();
    assert.equal(focused, false, "检查器 inert 未解除时不得完成");
    isInert = false;
    tick();
    assert.equal(focused, true, "目标挂载且 activeElement 确认后应完成");
    assert.equal(activeEl, input);
    assert.equal(gaveUp, false);
    cancel2();
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    Date.now = prevNow;
  }
});
