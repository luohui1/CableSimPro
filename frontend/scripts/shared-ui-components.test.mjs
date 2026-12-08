import test, { after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const frontend = fileURLToPath(new URL("../", import.meta.url));
const server = await createServer({
  configFile: false,
  root: frontend,
  server: { middlewareMode: true },
  optimizeDeps: { noDiscovery: true, include: [] },
  resolve: { alias: { "@": path.join(frontend, "src") } },
});
after(() => server.close());

const { StageHeader } = await server.ssrLoadModule("/src/components/stage-header.tsx");
const { UnitField } = await server.ssrLoadModule("/src/components/unit-field.tsx");
const { FilterPillGroup } = await server.ssrLoadModule("/src/components/filter-pill-group.tsx");
const { TraceDisclosure } = await server.ssrLoadModule("/src/components/trace-disclosure.tsx");
const { IecPipelineCard } = await server.ssrLoadModule("/src/components/iec-pipeline-card.tsx");
const { extractResultBreakdowns } = await server.ssrLoadModule("/src/lib/result-breakdowns.ts");
const { extractStandardMissingField } = await server.ssrLoadModule("/src/features/type/standard-check.tsx");
const { ResourceSourceReference } = await server.ssrLoadModule("/src/features/resources/source-reference.tsx");
const { focusRequestField } = await server.ssrLoadModule("/src/features/documents/request-fields.ts");

test("StageHeader 统一呈现步骤标签、标题、职责说明与下一步出口", () => {
  const html = renderToStaticMarkup(
    createElement(StageHeader, {
      step: "步骤 3 / 8 · 要求",
      title: "标准核对",
      description: "逐条比对当前设计尺寸、实测与工程输入。",
      nextStep: { label: "下一步：电气参数", onClick: () => {} },
    }),
  );
  assert.match(html, /data-slot="stage-header"/);
  assert.match(html, /步骤 3 \/ 8 · 要求/);
  assert.match(html, /标准核对/);
  assert.match(html, /下一步：电气参数/);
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

test("FilterPillGroup 与 TraceDisclosure 基于标准分段组件与折叠组件渲染", () => {
  const pills = renderToStaticMarkup(
    createElement(FilterPillGroup, {
      label: "核对结论筛选",
      value: "all",
      onValueChange: () => {},
      items: [
        { value: "all", label: "全部", count: 17 },
        { value: "missing", label: "待补数据", count: 3, badgeVariant: "warning" },
      ],
    }),
  );
  assert.match(pills, /data-slot="toggle-group"/);
  assert.match(pills, /待补数据/);
  assert.match(pills, />17</);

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
    extractStandardMissingField({ verdict: "passed", actual: 4.6, limit: 4.5 }, "cable"),
    null,
  );
  assert.equal(
    extractStandardMissingField({ verdict: "uncovered", reason: "标准未覆盖该结构" }, "cable"),
    null,
  );

  const fromBasis = extractStandardMissingField(
    {
      verdict: "uncovered",
      source_status: "input-missing",
      basis_missing_fields: [{ field: "/armour_material", label: "铠装材料" }],
    },
    "cable",
  );
  assert.deepEqual(fromBasis, {
    shortText: "缺：铠装材料",
    detailText: "待补齐标准依据字段：铠装材料",
  });

  const fromEngineering = extractStandardMissingField(
    {
      verdict: "missing",
      engineering_inputs: [{ field: "screen_short_circuit_ka", label: "金属屏蔽短路电流" }],
      reason: "待录入金属屏蔽短路容量与工程依据",
    },
    "cable",
  );
  assert.equal(fromEngineering?.shortText, "缺：金属屏蔽短路电流");
  assert.match(fromEngineering?.detailText || "", /金属屏蔽短路容量/);

  const fromMissingInputs = extractStandardMissingField(
    {
      verdict: "missing",
      missing_input_fields: ["/cable_types/cable/cores/core/conductor/r20"],
    },
    "cable",
  );
  assert.match(fromMissingInputs?.shortText || "", /^缺：/);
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
