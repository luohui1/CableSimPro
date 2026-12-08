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
