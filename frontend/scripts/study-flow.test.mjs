import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const frontendRoot = fileURLToPath(new URL("../", import.meta.url));

let sharedServer;

before(async () => {
  sharedServer = await createServer({
    root: frontendRoot,
    server: { middlewareMode: true, watch: null, hmr: false, ws: false },
    ssr: { noExternal: ["@tanstack/react-router"] },
    define: { "import.meta.env.VITE_API_BASE": JSON.stringify("/agent-sidecar") },
    logLevel: "error",
    plugins: [
      {
        name: "study-flow-test-stubs",
        enforce: "pre",
        resolveId(id, importer) {
          if (id === "@tanstack/react-router") {
            return "\0virtual:router-stub";
          }
          if (
            (id === "./ui/dialog" || id.endsWith("/components/ui/dialog")) &&
            importer?.includes("preflight-dialog")
          ) {
            return "\0virtual:inline-dialog";
          }
          return null;
        },
        load(id) {
          if (id === "\0virtual:router-stub") {
            return `export const useNavigate = () => () => Promise.resolve();`;
          }
          if (id === "\0virtual:inline-dialog") {
            return `
              import React from 'react';
              export function Dialog({ open, title, description, actions, children }) {
                if (!open) return null;
                return React.createElement('div', { role: 'dialog', 'aria-label': title },
                  React.createElement('h2', null, title),
                  React.createElement('p', null, description),
                  children,
                  actions);
              }
            `;
          }
          return null;
        },
      },
    ],
  });
});

after(async () => {
  await sharedServer?.close();
});

async function withViteModules(fn) {
  return fn(sharedServer);
}

const sampleDomain = {
  schema_version: "cablesim.domain/1",
  name: "城南直埋示范工程",
  cable_types: [
    {
      id: "cable-1",
      label: "YJL02-12/20 kV 1×400",
      cores: [{ id: "core-1", conductor: { material: "mat-cu" }, layers: [] }],
      common_layers: [],
      rating: {
        u0: 12000,
        max_conductor_temperature: { normal: 363.15 },
      },
    },
  ],
  sections: [
    {
      id: "sec-1",
      label: "直埋标准断面",
      kind: "ground",
      medium: {
        surface_temperature: 293.15,
        material: "mat-soil",
      },
      placements: [
        { cable: "c-a", x: -0.08, z: -0.9 },
        { cable: "c-b", x: 0, z: -0.9 },
        { cable: "c-c", x: 0.08, z: -0.9 },
      ],
      enclosures: [],
    },
  ],
  circuits: [
    {
      id: "circuit-1",
      label: "回路 1",
      cables: [
        { id: "c-a", phase: "A" },
        { id: "c-b", phase: "B" },
        { id: "c-c", phase: "C" },
      ],
    },
  ],
  load_cases: [
    {
      id: "load-1",
      label: "额定负荷",
      currents: { "circuit-1": 500 },
    },
  ],
  materials: [
    {
      id: "mat-soil",
      label: "回填土壤",
      category: "soil",
      thermal_resistivity: 0.8,
    },
  ],
};

const baseDefinition = {
  title: "直埋载流量研究",
  task: "rating",
  input_source: "domain",
  driver: { kind: "single", cases: [] },
  method: {
    plugin_id: "cablesim.iec60287",
    capability: "steady-rating",
    version: "1.2.1",
    release_digest: "a".repeat(64),
  },
  parameters: {},
  crosschecks: [],
};

test("步骤状态推导：仅从宿主预检与参数契约推导五步状态与缺项数，不重复计数也不编造规则", async () => {
  await withViteModules(async (server) => {
    const { deriveStudyFlowSteps } = await server.ssrLoadModule(
      "/src/lib/study-flow-steps.ts",
    );

    const parameterSchema = {
      type: "object",
      required: ["electromagnetic_options", "section_id"],
      properties: {
        section_id: { type: "string", title: "敷设截面" },
        electromagnetic_options: {
          type: "object",
          title: "电磁求解选项",
          required: ["frequency_hz"],
          properties: {
            frequency_hz: { type: "number", title: "工频频率" },
          },
        },
      },
    };

    const preflightWithDefects = {
      ready: false,
      input_ready: false,
      local_only: true,
      cases: [
        {
          case_id: "case-0",
          status: "failed",
          error: {
            code: "INPUT_INVALID",
            issues: [
              {
                path: "/method_input/cable_types/0/rating/u0",
                message: "必填项未填写，请补齐。",
              },
              {
                path: "/method_input/sections/0/placements/0/z",
                message: "必填项未填写，请补齐。",
              },
              {
                path: "/method_input/sections/1/placements/0/x",
                message: "必填项未填写，请补齐。",
              },
              {
                path: "/method_input/load_cases/0/currents/circuit-1",
                message: "必填项未填写，请补齐。",
              },
              {
                path: "/parameters/electromagnetic_options",
                message: "必填项未填写，请补齐。",
              },
            ],
          },
        },
      ],
    };

    const steps = deriveStudyFlowSteps({
      preflightData: preflightWithDefects,
      parameterSchema,
      currentParameters: { section_id: "sec-1" },
      hasConfiguration: true,
      calculationModule: "electrothermal",
      domain: sampleDomain,
      currentModule: "electrothermal",
    });

    assert.deepEqual(
      steps.map((s) => s.label),
      ["型号", "敷设截面", "工况", "计算", "交付"],
    );
    assert.equal(steps[0].missingCount, 1);
    assert.equal(steps[0].dot, "error");
    assert.equal(steps[0].firstMissingPath, "/method_input/cable_types/0/rating/u0");

    assert.equal(steps[1].missingCount, 2);
    assert.equal(steps[1].dot, "error");
    assert.equal(steps[1].firstMissingPath, "/method_input/sections/0/placements/0/z");

    assert.equal(steps[2].missingCount, 1);
    assert.equal(steps[2].dot, "error");
    assert.equal(steps[2].firstMissingPath, "/method_input/load_cases/0/currents/circuit-1");

    // /parameters/electromagnetic_options 已由预检返回，不得与契约 required 重复叠加
    assert.equal(steps[3].missingCount, 1);
    assert.equal(steps[3].dot, "error");
    assert.equal(steps[3].firstMissingPath, "/parameters/electromagnetic_options");

    assert.equal(steps[4].missingCount, 0);
    assert.equal(steps[4].statusText, "待计算");

    // 全部预检通过并计算成功、已生成计算书
    const completedRun = {
      id: "run-2",
      status: "succeeded",
      integrity: "verified",
      freshness: "current",
    };
    const doneSteps = deriveStudyFlowSteps({
      preflightData: {
        ready: true,
        input_ready: true,
        cases: [{ case_id: "case-0", status: "succeeded" }],
      },
      parameterSchema: {},
      currentParameters: {},
      hasConfiguration: true,
      domain: sampleDomain,
      run: completedRun,
      hasCurrentDelivery: true,
      currentModule: "report",
    });
    assert.deepEqual(
      doneSteps.map((s) => [s.label, s.dot, s.statusText, s.missingCount]),
      [
        ["型号", "ok", "就绪", 0],
        ["敷设截面", "ok", "就绪", 0],
        ["工况", "ok", "就绪", 0],
        ["计算", "ok", "已计算", 0],
        ["交付", "ok", "已生成", 0],
      ],
    );
    assert.equal(doneSteps[4].active, true);
  });
});

test("试用 8：介质、温限与系统电压跳转工况输入，普通敷设路径仍跳转坐标", async () => {
  await withViteModules(async (server) => {
    const { missingInputDestination } = await server.ssrLoadModule("/src/lib/missing-input.ts");
    for (const field of [
      "/method_input/sections/0/medium/temperature",
      "/criteria/max_conductor_temperature",
      "/circuits/circuit-1/system/voltage",
    ]) {
      assert.deepEqual(missingInputDestination(field, "ampacity"),
        { module: "conditions", tab: "inputs", label: "工况输入" });
    }
    assert.equal(missingInputDestination("/sections/0/placements/0/z", "ampacity").module, "section");
  });
});

test("缺项聚焦路径匹配与折叠分组展开：支持 /method_input 索引映射及 Accordion 展开", async () => {
  await withViteModules(async (server) => {
    const { matchingFieldPath, expandFieldAncestors } =
      await server.ssrLoadModule("/src/lib/missing-input.ts");

    const available = [
      "/cable_types/cable-1/rating/u0",
      "/sections/sec-1/placements/c-a/z",
      "/load_cases/load-1/currents/circuit-1",
      "/electromagnetic_options/frequency_hz",
      "/sample_count",
    ];

    assert.equal(
      matchingFieldPath(
        "/method_input/cable_types/0/rating/u0",
        available,
        sampleDomain,
      ),
      "/cable_types/cable-1/rating/u0",
    );
    assert.equal(
      matchingFieldPath(
        "/method_input/sections/0/placements/0/z",
        available,
        sampleDomain,
      ),
      "/sections/sec-1/placements/c-a/z",
    );
    assert.equal(
      matchingFieldPath(
        "/method_input/load_cases/0/currents/circuit-1",
        available,
        sampleDomain,
      ),
      "/load_cases/load-1/currents/circuit-1",
    );
    assert.equal(
      matchingFieldPath("/parameters/electromagnetic_options", available),
      "/electromagnetic_options/frequency_hz",
    );
    assert.equal(
      matchingFieldPath("/modules/sweep/parameters/sample_count", available),
      "/sample_count",
    );

    // 验证闭合的 <details> 与闭合的 Radix AccordionItem 会自动展开
    let triggerClicked = 0;
    const detailsNode = {
      tagName: "DETAILS",
      dataset: {},
      parentElement: null,
      _open: false,
      hasAttribute(name) {
        return name === "open" ? this._open : false;
      },
      setAttribute(name) {
        if (name === "open") this._open = true;
      },
    };
    const accordionItem = {
      tagName: "DIV",
      dataset: { slot: "accordion-item", state: "closed" },
      parentElement: detailsNode,
      querySelector(sel) {
        if (sel === '[data-slot="accordion-trigger"]') {
          return {
            click() {
              triggerClicked += 1;
              accordionItem.dataset.state = "open";
            },
          };
        }
        return null;
      },
    };
    const leafField = {
      tagName: "DIV",
      dataset: { fieldPath: "/electromagnetic_options/frequency_hz" },
      parentElement: accordionItem,
    };

    const opened = expandFieldAncestors(leafField);
    assert.equal(opened, true);
    assert.equal(triggerClicked, 1);
    assert.equal(detailsNode._open, true);
  });
});

test("运行身份单一来源：最新运行、历史运行 #n 快照摘要、回到最新及跨子模块隔离", async () => {
  await withViteModules(async (server) => {
    const { resolveStudyActiveRun, formatAgentActiveContext } =
      await server.ssrLoadModule("/src/lib/study-active-run.ts");
    const { buildAgentEmbedQuery } = await server.ssrLoadModule(
      "/src/features/agent/agent-embed.tsx",
    );

    const run1 = {
      id: "run-1",
      sequence: 1,
      created: "2026-12-07T01:00:00Z",
      status: "succeeded",
      integrity: "verified",
      freshness: "historical",
      input_digest: "1".repeat(64),
      snapshot: {
        module: "",
        definition: baseDefinition,
        workspace_state: { domain: sampleDomain },
        cases: [{ case_id: "case-0", input: sampleDomain }],
      },
      output: {
        cases: [{ case_id: "case-0", status: "succeeded" }],
      },
    };

    const editedDomain = structuredClone(sampleDomain);
    editedDomain.materials[0].thermal_resistivity = 1.2;

    const run2 = {
      id: "run-2",
      sequence: 2,
      created: "2026-12-07T01:10:00Z",
      status: "succeeded",
      integrity: "verified",
      freshness: "current",
      input_digest: "2".repeat(64),
      snapshot: {
        module: "",
        definition: baseDefinition,
        workspace_state: { domain: editedDomain },
        cases: [{ case_id: "case-0", input: editedDomain }],
      },
      output: {
        cases: [{ case_id: "case-0", status: "succeeded" }],
      },
    };

    const study = {
      id: "study-1",
      workspace: "ws-1",
      title: "直埋载流量研究",
      task: "载流量",
      revision: 2,
      definition: baseDefinition,
      raw: {
        id: "study-1",
        latest_run: run2,
        latest_module_run_ids: { "": "run-2" },
      },
    };

    // 1. 默认查看最新有效运行（run-2）
    const latestActive = resolveStudyActiveRun({
      study,
      runs: [run2],
      module: "ampacity",
      requestedRunId: "",
    });
    assert.equal(latestActive.runId, "run-2");
    assert.equal(latestActive.sequence, 2);
    assert.equal(latestActive.isHistorical, false);
    assert.equal(latestActive.viewingHistorical, false);
    assert.equal(latestActive.canReturnToLatest, false);
    assert.equal(latestActive.snapshotSummary, null);

    // 2. 查看历史第 1 次运行（即使 studyRunsQuery 按需只返回 [run1]，也能凭 latest_module_run_ids 识别历史身份）
    const historicalActive = resolveStudyActiveRun({
      study,
      runs: [run1],
      module: "ampacity",
      requestedRunId: "run-1",
    });
    assert.equal(historicalActive.runId, "run-1");
    assert.equal(historicalActive.sequence, 1);
    assert.equal(historicalActive.isOlderThanLatest, true);
    assert.equal(historicalActive.isHistorical, true);
    assert.equal(historicalActive.viewingHistorical, true);
    assert.equal(
      historicalActive.historicalBannerLabel,
      "正在查看第 1 次运行（历史）",
    );
    assert.equal(historicalActive.canReturnToLatest, true);
    assert.ok(historicalActive.snapshotSummary, "历史运行须提取当时的输入快照摘要");
    const rhoItem = historicalActive.snapshotSummary.items.find(
      (item) => item.label === "介质热阻率",
    );
    assert.ok(
      rhoItem && rhoItem.value.includes("0.8"),
      `快照摘要须反映第 1 次运行当时的 0.8 K·m/W，实际为 ${JSON.stringify(rhoItem)}`,
    );

    // 3. Agent 上下文与嵌入地址查询参数与顶栏/结果区完全同源
    const agentText = formatAgentActiveContext({
      studyTitle: study.title,
      moduleLabel: "载流量",
      activeRun: historicalActive,
      caseLabel: "工况 1",
    });
    assert.match(agentText.summary, /第 1 次运行（历史）/);
    const query = buildAgentEmbedQuery({
      theme: "light",
      workspaceId: "ws-1",
      studyId: "study-1",
      context: agentText.contextLabel,
      compact: true,
      activeRun: {
        module: historicalActive.module,
        moduleLabel: "载流量",
        runId: historicalActive.runId,
        sequence: historicalActive.sequence,
        caseId: historicalActive.caseId,
        caseLabel: "工况 1",
        isHistorical: historicalActive.isHistorical,
      },
    });
    assert.equal(query.get("run"), "run-1");
    assert.equal(query.get("module"), "ampacity");
    assert.equal(query.get("case"), "case-0");
    assert.equal(query.get("historical"), "1");

    // 4. 子模块隔离：参数扫描尚未运行，但研究最近运行在载流量模块
    const sweepActive = resolveStudyActiveRun({
      study,
      runs: [run2],
      module: "sweep",
      requestedRunId: "",
    });
    assert.equal(sweepActive.run, undefined);
    assert.equal(sweepActive.runId, "");
    assert.equal(sweepActive.studyLatestInOtherModule, true);
    assert.equal(sweepActive.studyLatestModule, "ampacity");
  });
});

test("当前运行按 runId 识别，不把每研究序号与全局序号比较", async () => {
  await withViteModules(async (server) => {
    const { resolveStudyActiveRun, formatAgentActiveContext } =
      await server.ssrLoadModule("/src/lib/study-active-run.ts");
    const currentRun = {
      id: "run-1",
      sequence: 1,
      study_ordinal: 1,
      status: "succeeded",
      integrity: "verified",
      freshness: "current",
      snapshot: { module: "" },
    };
    const makeStudy = (latestRunId, globalSequence) => ({
      id: "study-current",
      workspace: "ws-current",
      title: "新建载流量研究",
      task: "载流量",
      revision: 1,
      definition: baseDefinition,
      raw: {
        id: "study-current",
        latest_run: { ...currentRun, id: latestRunId, sequence: globalSequence },
        latest_module_run_ids: { "": latestRunId },
      },
    });

    const firstRun = resolveStudyActiveRun({
      study: makeStudy("run-1", 130),
      runs: [currentRun],
      module: "ampacity",
      requestedRunId: "run-1",
    });
    assert.equal(firstRun.runId, "run-1");
    assert.equal(firstRun.isHistorical, false);
    assert.equal(firstRun.viewingHistorical, false);

    const earlierRun = { ...currentRun, id: "run-1", global_sequence: 130 };
    const latestRun = { ...currentRun, id: "run-2", sequence: 2, study_ordinal: 2, global_sequence: 131 };
    const twoRunStudy = makeStudy("run-2", 131);
    const viewingFirst = resolveStudyActiveRun({
      study: twoRunStudy,
      runs: [earlierRun],
      module: "ampacity",
      requestedRunId: "run-1",
    });
    assert.equal(viewingFirst.isHistorical, true);
    assert.equal(viewingFirst.viewingHistorical, true);

    const returnedToLatest = resolveStudyActiveRun({
      study: twoRunStudy,
      runs: [latestRun],
      module: "ampacity",
      requestedRunId: "",
    });
    assert.equal(returnedToLatest.runId, "run-2");
    assert.equal(returnedToLatest.sequence, 2);
    assert.equal(returnedToLatest.isHistorical, false);
    assert.equal(returnedToLatest.viewingHistorical, false);
    assert.equal(returnedToLatest.canReturnToLatest, false);
    const requestedRunId = "";
    assert.equal(Boolean(requestedRunId) || returnedToLatest.viewingHistorical, false);
    assert.match(formatAgentActiveContext({
      studyTitle: "新建载流量研究",
      moduleLabel: "载流量",
      activeRun: returnedToLatest,
    }).summary, /第 2 次运行（当前）/);
  });
});

test("latest-only 运行查询使用完整历史中的 runId 序号", async () => {
  await withViteModules(async (server) => {
    const { formatAgentActiveContext } =
      await server.ssrLoadModule("/src/lib/study-active-run.ts");
    const { savedRunLabel, studyRunOrdinalMap, withStudyRunOrdinals } =
      await server.ssrLoadModule("/src/components/study-run-label.ts");
    const fullHistory = [
      { id: "run-1", sequence: 130, created: "2026-06-21T10:00:00Z" },
      { id: "run-2", sequence: 131, created: "2026-06-21T10:01:00Z" },
    ];
    const ordinals = studyRunOrdinalMap(fullHistory);
    const [latest] = withStudyRunOrdinals([fullHistory[1]], ordinals);

    assert.equal(latest.sequence, 2);
    assert.equal(latest.study_ordinal, 2);
    assert.equal(latest.global_sequence, 131);
    assert.match(savedRunLabel(latest), /第 2 次运行/);
    assert.match(formatAgentActiveContext({
      studyTitle: "新建载流量研究",
      moduleLabel: "载流量",
      activeRun: {
        runId: latest.id,
        sequence: latest.sequence,
        caseId: "",
        isHistorical: false,
      },
    }).contextLabel, /第 2 次运行（当前）/);
  });
});

test("阻断 1：历史运行多工况按 runId+caseId 按需加载并校验摘要，绝不回退基础型号，失败显示“该工况输入未取得”", async () => {
  const { createHash } = await import("node:crypto");
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");

  await withViteModules(async (server) => {
    const { extractRunSnapshotSummary } = await server.ssrLoadModule(
      "/src/lib/study-active-run.ts",
    );
    const { caseRun, hydrateCaseInputs } = await server.ssrLoadModule(
      "/src/features/cad/saved-field-controls.tsx",
    );
    const { RunSnapshotSummaryCard } = await server.ssrLoadModule(
      "/src/components/study-flow-bar.tsx",
    );

    const baseModelDomain = structuredClone(sampleDomain);
    baseModelDomain.cable_types[0].label = "YJL02-12/20 kV 1×185（基础型号）";

    const caseADomain = structuredClone(sampleDomain);
    caseADomain.cable_types[0].label = "YJL02-12/20 kV 1×240";
    caseADomain.load_cases[0].currents["circuit-1"] = 460;

    const caseBDomain = structuredClone(sampleDomain);
    caseBDomain.cable_types[0].label = "YJL02-12/20 kV 1×400";
    caseBDomain.load_cases[0].currents["circuit-1"] = 620;

    const shaA = createHash("sha256")
      .update(JSON.stringify(caseADomain))
      .digest("hex");
    const shaB = createHash("sha256")
      .update(JSON.stringify(caseBDomain))
      .digest("hex");
    const runInputDigest = "9".repeat(64);

    // 模拟 run_details.py 的 detail 投影：case.input 已被弹出为 input_ref，workspace_state.domain 仍保留基础型号
    const projectedRun = {
      id: "run-hist-1",
      workspace: "ws-1",
      study: "study-1",
      sequence: 1,
      created: "2026-12-07T01:00:00Z",
      status: "succeeded",
      integrity: "verified",
      freshness: "historical",
      input_digest: runInputDigest,
      snapshot_view: "inputs-on-demand",
      snapshot: {
        module: "",
        definition: baseDefinition,
        workspace_state: { domain: baseModelDomain },
        cases: [
          {
            case_id: "case-a",
            input_ref: {
              url: "/api/workspaces/ws-1/studies/study-1/runs/run-hist-1/cases/case-a/input",
              sha256: shaA,
            },
          },
          {
            case_id: "case-b",
            input_ref: {
              url: "/api/workspaces/ws-1/studies/study-1/runs/run-hist-1/cases/case-b/input",
              sha256: shaB,
            },
          },
        ],
      },
      output: {
        cases: [
          { case_id: "case-a", status: "succeeded" },
          { case_id: "case-b", status: "succeeded" },
        ],
      },
    };

    // 1) 未加载完成或缺失内联 input 时，绝不能把 workspace_state 基础型号当作工况 B 显示
    const unhydratedSummary = extractRunSnapshotSummary(
      projectedRun,
      1,
      "case-b",
    );
    assert.equal(unhydratedSummary.inputStatus, "unavailable");
    assert.deepEqual(unhydratedSummary.items, []);
    const unavailableHtml = renderToStaticMarkup(
      React.createElement(RunSnapshotSummaryCard, { summary: unhydratedSummary }),
    );
    assert.match(unavailableHtml, /该工况输入未取得/);
    assert.doesNotMatch(unavailableHtml, /1×185/);

    const loadingSummary = extractRunSnapshotSummary(
      projectedRun,
      1,
      "case-b",
      [],
      { inputLoading: true },
    );
    assert.equal(loadingSummary.inputStatus, "loading");
    assert.deepEqual(loadingSummary.items, []);

    // 2) 通过 hydrateCaseInputs 按 runId + caseId 加载并校验 sha256 与 run_input_digest
    const originalFetch = globalThis.fetch;
    let shouldTamperDigest = false;
    globalThis.fetch = async (url) => {
      const urlStr = String(url);
      if (urlStr.endsWith("/cases/case-b/input")) {
        return new Response(
          JSON.stringify({
            run_id: "run-hist-1",
            case_id: "case-b",
            input: caseBDomain,
            input_digest: shouldTamperDigest ? "f".repeat(64) : shaB,
            run_input_digest: runInputDigest,
            integrity: "verified",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    };
    try {
      const hydrated = await hydrateCaseInputs(
        caseRun(projectedRun, "case-b"),
        new AbortController().signal,
      );
      const readySummary = extractRunSnapshotSummary(
        projectedRun,
        1,
        "case-b",
        [],
        { hydratedRun: hydrated },
      );
      assert.equal(readySummary.inputStatus, "ready");
      const modelItem = readySummary.items.find((item) => item.label === "型号");
      const loadItem = readySummary.items.find(
        (item) => item.label === "保存负荷",
      );
      assert.equal(modelItem?.value, "YJL02-12/20 kV 1×400");
      assert.match(loadItem?.value || "", /620/);

      // 3) 摘要校验不匹配时明确拒绝，前端显示“该工况输入未取得”
      shouldTamperDigest = true;
      await assert.rejects(
        hydrateCaseInputs(
          caseRun(projectedRun, "case-b"),
          new AbortController().signal,
        ),
        /身份或摘要不匹配/,
      );
      const failedSummary = extractRunSnapshotSummary(
        projectedRun,
        1,
        "case-b",
        [],
        { inputError: true },
      );
      assert.equal(failedSummary.inputStatus, "unavailable");
      const failedHtml = renderToStaticMarkup(
        React.createElement(RunSnapshotSummaryCard, { summary: failedSummary }),
      );
      assert.match(failedHtml, /该工况输入未取得/);
      assert.doesNotMatch(failedHtml, /1×185/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test("阻断 2：Agent 运行绑定验证——挂载真实 AgentEmbed 并在同一会话切换到历史运行后，iframe 普通聊天与“发送给 Agent”实际发送的 HTTP 请求均携带同一 run_id 与 case_id", async () => {
  const React = (await import("react")).default;
  const { createRoot } = await import("react-dom/client");
  const { QueryClient, QueryClientProvider } = await import(
    "@tanstack/react-query"
  );

  const server = sharedServer;

  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevLocation = globalThis.location;
  const prevIframe = globalThis.HTMLIFrameElement;
  const prevSessionStorage = globalThis.sessionStorage;
  const prevAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const originalFetch = globalThis.fetch;

  const postedToIframe = [];
  const sentChatRequests = [];
  let mountedRoot = null;
  let activeQueryClient = null;

  try {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    const storageMap = new Map();
    globalThis.sessionStorage = {
      getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => storageMap.set(k, String(v)),
      removeItem: (k) => storageMap.delete(k),
    };

    const makeEl = (tag) => ({
      nodeType: 1,
      tagName: String(tag).toUpperCase(),
      style: {},
      dataset: {},
      attributes: new Map(),
      children: [],
      parentNode: null,
      _text: "",
      get textContent() {
        return (
          this._text +
          this.children
            .map((c) => (c.nodeType === 3 ? c.nodeValue : c.textContent))
            .join("")
        );
      },
      get options() {
        return this.children.filter((c) => c.tagName === "OPTION");
      },
      set textContent(val) {
        this.children = [];
        this._text = String(val ?? "");
      },
      contentWindow:
        String(tag).toLowerCase() === "iframe"
          ? {
              postMessage(payload, targetOrigin) {
                postedToIframe.push({ payload, targetOrigin });
              },
            }
          : undefined,
      ownerDocument: null,
      appendChild(c) {
        this._text = "";
        if (c && typeof c === "object") c.parentNode = this;
        this.children.push(c);
        return c;
      },
      removeChild(c) {
        this.children = this.children.filter((x) => x !== c);
        return c;
      },
      insertBefore(c, before) {
        if (c && typeof c === "object") c.parentNode = this;
        const i = this.children.indexOf(before);
        if (i === -1) this.children.push(c);
        else this.children.splice(i, 0, c);
        return c;
      },
      setAttribute(k, v) {
        const s = String(v);
        this.attributes.set(k, s);
        this[k] = s;
      },
      getAttribute(k) {
        return this.attributes.has(k) ? this.attributes.get(k) : null;
      },
      removeAttribute(k) {
        this.attributes.delete(k);
      },
      addEventListener() {},
      removeEventListener() {},
    });

    const doc = {
      nodeType: 9,
      defaultView: globalThis,
      body: makeEl("body"),
      documentElement: makeEl("html"),
      createElement(tag) {
        const el = makeEl(tag);
        el.ownerDocument = doc;
        return el;
      },
      createElementNS(_ns, tag) {
        const el = makeEl(tag);
        el.ownerDocument = doc;
        return el;
      },
      createTextNode(val) {
        return { nodeType: 3, nodeValue: String(val), ownerDocument: doc };
      },
      addEventListener() {},
      removeEventListener() {},
    };
    globalThis.document = doc;
    globalThis.HTMLIFrameElement = class HTMLIFrameElement {};
    globalThis.location = { origin: "http://127.0.0.1:8100", search: "" };
    globalThis.window = globalThis;
    globalThis.addEventListener ??= () => {};
    globalThis.removeEventListener ??= () => {};

    globalThis.fetch = async (url, init = {}) => {
      const urlStr = String(url);
      if (urlStr === "/agent-sidecar/api/status") {
        return new Response(
          JSON.stringify({
            agent: { configured: true, model: "gpt-test", provider: "test" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (urlStr === "/agent-app/fusion.html") {
        return new Response("", { status: 200 });
      }
      if (urlStr.endsWith("/api/chat/messages")) {
        const parsed = JSON.parse(String(init.body || "{}"));
        sentChatRequests.push({ url: urlStr, body: parsed });
        return new Response(
          JSON.stringify({
            session: parsed.session || "sess-same-1",
            accepted: "started",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { status: 200 });
    };

    const { AgentEmbed } = await server.ssrLoadModule(
      "/src/features/agent/agent-embed.tsx",
    );
    const fusionOpen = await server.ssrLoadModule(
      path.resolve(frontendRoot, "../studio/ui/fusion/open.ts"),
    );
    const { api: studioApi } = await server.ssrLoadModule(
      path.resolve(frontendRoot, "../studio/ui/state/api.ts"),
    );

    const wid = "11111111-1111-4111-8111-111111111111";
    const sid = "22222222-2222-4222-8222-222222222222";
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    activeQueryClient = queryClient;
    queryClient.setQueryData(["agent-sidecar-status"], {
      agent: { configured: true, model: "gpt-test", provider: "test" },
    });

    const container = doc.createElement("div");
    const root = createRoot(container);
    mountedRoot = root;

    const findNodes = (node, pred, out = []) => {
      if (!node || node.nodeType !== 1) return out;
      if (pred(node)) out.push(node);
      for (const c of node.children || []) findNodes(c, pred, out);
      return out;
    };
    const textOfNode = (node) => {
      if (!node) return "";
      if (node.nodeType === 3) return node.nodeValue || "";
      return (node._text || "") + (node.children || []).map(textOfNode).join("");
    };
    const reactProps = (node) => {
      const k = Object.keys(node).find((key) => key.startsWith("__reactProps$"));
      return k ? node[k] : null;
    };

    // 1) 初始挂载：当前运行 run-2 / case-a，会话 sess-same-1
    const currentLabel = "直埋研究 · 载流量 · 第 2 次运行（当前） · 工况 1";
    const currentRunMeta = {
      module: "ampacity",
      moduleLabel: "载流量",
      runId: "run-2",
      sequence: 2,
      caseId: "case-a",
      caseLabel: "工况 1",
      isHistorical: false,
    };

    await React.act(async () => {
      root.render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(AgentEmbed, {
            theme: "light",
            workspaceId: wid,
            studyId: sid,
            context: currentLabel,
            compact: true,
            sessionId: "sess-same-1",
            activeRun: currentRunMeta,
          }),
        ),
      );
    });

    const iframeEl = findNodes(container, (n) => n.tagName === "IFRAME")[0];
    assert.ok(iframeEl, "AgentEmbed 应渲染内嵌对话 iframe");
    const iframeSrc = iframeEl.getAttribute("src") || "";
    const iframeSearch = `?${iframeSrc.split("?")[1].split("#")[0]}`;
    fusionOpen.hostContextStore.setState(
      fusionOpen.hostContextFromSearch(iframeSearch),
    );

    // 触发真实 studioApi.send（与 runtime.ts 完全相同的发送入口）
    await studioApi.send(
      "解释当前允许电流",
      "sess-same-1",
      [],
      fusionOpen.toFusionChatContext(fusionOpen.hostContextStore.getState()),
    );
    assert.equal(sentChatRequests.length, 1);
    assert.deepEqual(sentChatRequests[0].body, {
      session: "sess-same-1",
      text: "解释当前允许电流",
      attachments: [],
      context: {
        workspace_id: wid,
        study_id: sid,
        label: currentLabel,
        run_id: "run-2",
        case_id: "case-a",
      },
    });

    // 2) 同一会话切换到历史运行 run-1 / case-b，并附带解释请求卡片
    postedToIframe.length = 0;
    const historicalLabel = "直埋研究 · 载流量 · 第 1 次运行（历史） · 工况 2";
    const historicalRunMeta = {
      module: "ampacity",
      moduleLabel: "载流量",
      runId: "run-1",
      sequence: 1,
      caseId: "case-b",
      caseLabel: "工况 2",
      isHistorical: true,
    };

    await React.act(async () => {
      root.render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(AgentEmbed, {
            theme: "light",
            workspaceId: wid,
            studyId: sid,
            context: historicalLabel,
            compact: true,
            sessionId: "sess-same-1",
            activeRun: historicalRunMeta,
            explainRequest: {
              id: "exp-1",
              runId: "run-1",
              sequence: 1,
              isHistorical: true,
              caseId: "case-b",
              caseLabel: "工况 2",
              metricName: "允许电流（回路 1）",
              valueText: "648.0",
              unit: "A",
              prompt: "请解释历史第 1 次运行工况 2 的允许电流",
            },
          }),
        ),
      );
    });

    // 验证宿主确实向 iframe.contentWindow 发出了 active-run postMessage，且 iframe 消费后更新上下文
    const activeRunMsg = postedToIframe.find(
      (m) => m.payload?.type === "active-run",
    );
    assert.ok(activeRunMsg, "切换历史运行时 AgentEmbed 必须向 iframe 发送 active-run 消息");
    assert.equal(fusionOpen.applyHostMessage(activeRunMsg.payload), true);

    // 路径 A：同一会话普通聊天发送实际请求
    await studioApi.send(
      "这次历史运行为何偏高？",
      "sess-same-1",
      [],
      fusionOpen.toFusionChatContext(fusionOpen.hostContextStore.getState()),
    );

    // 路径 B：点击真实 AgentEmbed 中的“发送给 Agent”按钮触发实际请求
    const explainSendBtn = findNodes(
      container,
      (n) => n.tagName === "BUTTON" && textOfNode(n).includes("发送给 Agent"),
    )[0];
    assert.ok(explainSendBtn, "应渲染“发送给 Agent”按钮");
    await React.act(async () => {
      reactProps(explainSendBtn).onClick();
      await new Promise((r) => setTimeout(r, 20));
    });

    assert.equal(sentChatRequests.length, 3);
    assert.equal(sentChatRequests[1].body.session, "sess-same-1");
    assert.equal(sentChatRequests[2].body.session, "sess-same-1");
    assert.deepEqual(sentChatRequests[1].body.context, {
      workspace_id: wid,
      study_id: sid,
      label: historicalLabel,
      run_id: "run-1",
      case_id: "case-b",
    });
    assert.deepEqual(
      sentChatRequests[2].body.context,
      sentChatRequests[1].body.context,
      "同一会话切换历史运行后，普通聊天与“发送给 Agent”实际发送的请求必须带完全一致的 run_id 与 case_id",
    );

    await React.act(async () => {
      root.unmount();
    });
    mountedRoot = null;
    queryClient.clear();
  } finally {
    if (mountedRoot) {
      await React.act(async () => {
        mountedRoot.unmount();
      });
    }
    activeQueryClient?.clear();
    globalThis.fetch = originalFetch;
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.location = prevLocation;
    globalThis.HTMLIFrameElement = prevIframe;
    globalThis.sessionStorage = prevSessionStorage;
    globalThis.IS_REACT_ACT_ENVIRONMENT = prevAct;
  }
});

function findResultElement(node, label) {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findResultElement(child, label);
      if (found) return found;
    }
    return null;
  }
  if (node?.props?.label === label) return node;
  return node?.props ? findResultElement(node.props.children, label) : null;
}

test("阻断 3：多工况切换单一来源——结果下拉框更新 search.case，结论条、结果明细、历史摘要与 Agent 统一消费校验后的 activeRun.caseId", async () => {
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");

  await withViteModules(async (server) => {
    const { resolveStudyActiveRun, resolveValidatedCaseId } =
      await server.ssrLoadModule("/src/lib/study-active-run.ts");
    const { StudyResults } = await server.ssrLoadModule(
      "/src/components/study-results.tsx",
    );

    const domainA = structuredClone(sampleDomain);
    domainA.cable_types[0].label = "型号 A（240）";
    const domainB = structuredClone(sampleDomain);
    domainB.cable_types[0].label = "型号 B（400）";

    const multiCaseRun = {
      id: "run-multi-1",
      sequence: 1,
      status: "succeeded",
      integrity: "verified",
      freshness: "historical",
      input_digest: "c".repeat(64),
      saved_case_labels: {
        "case-a": { label: "工况 1", entities: { "circuit-1": "回路 1" } },
        "case-b": { label: "工况 2", entities: { "circuit-1": "回路 1" } },
      },
      snapshot: {
        module: "",
        definition: baseDefinition,
        cases: [
          { case_id: "case-a", input: domainA },
          { case_id: "case-b", input: domainB },
        ],
      },
      output: {
        plugin_id: "cablesim.iec60287",
        plugin_version: "1.2.1",
        cases: [
          {
            case_id: "case-a",
            status: "succeeded",
            results: [
              {
                key: "ampacity",
                entity: "circuit-1",
                case: "rating",
                status: "available",
                value: 512,
                unit: "A",
              },
            ],
            artifacts: {},
          },
          {
            case_id: "case-b",
            status: "succeeded",
            results: [
              {
                key: "ampacity",
                entity: "circuit-1",
                case: "rating",
                status: "available",
                value: 648,
                unit: "A",
              },
            ],
            artifacts: {},
          },
        ],
      },
    };

    const study = {
      id: "study-multi",
      workspace: "ws-1",
      title: "多工况研究",
      task: "载流量",
      revision: 2,
      definition: baseDefinition,
      raw: { id: "study-multi", latest_run: multiCaseRun },
    };

    // 越界/失效的 search.case 须回退到有效默认工况 case-a
    assert.equal(resolveValidatedCaseId(multiCaseRun, "nonexistent"), "case-a");

    let searchCase = "";
    const computeView = () => {
      const active = resolveStudyActiveRun({
        study,
        runs: [multiCaseRun],
        module: "ampacity",
        requestedRunId: "run-multi-1",
        requestedCaseId: searchCase,
      });
      const conclusionHtml = renderToStaticMarkup(
        React.createElement(StudyResults, {
          run: active.run,
          caseId: active.caseId,
          onCaseChange: (next) => {
            searchCase = next;
          },
          onSelect: () => {},
          part: "conclusion",
        }),
      );
      let details;
      function CaptureDetails() {
        details = StudyResults({
          run: active.run,
          caseId: active.caseId,
          onCaseChange: (next) => {
            searchCase = next;
          },
          onSelect: () => {},
          part: "details",
        });
        return details;
      }
      renderToStaticMarkup(React.createElement(CaptureDetails));
      // AG Grid 的实际数据行由客户端渲染，直接校验传入网格的数据。
      const grid = findResultElement(details, "研究物理量结果 · 电气参数");
      const caseSelector = findResultElement(details, "运行工况");
      return { active, conclusionHtml, rows: grid.props.rows, caseSelector };
    };

    const initial = computeView();
    assert.equal(initial.active.caseId, "case-a");
    assert.match(initial.conclusionHtml, /512/);
    assert.deepEqual(initial.rows.map((row) => row.value), [512]);
    assert.equal(
      initial.active.snapshotSummary.items.find((i) => i.label === "型号")
        ?.value,
      "型号 A（240）",
    );

    initial.caseSelector.props.onChange("case-b");
    assert.equal(searchCase, "case-b");
    const switched = computeView();
    assert.equal(switched.active.caseId, "case-b");
    assert.match(switched.conclusionHtml, /648/);
    assert.doesNotMatch(switched.conclusionHtml, /512/);
    assert.deepEqual(switched.rows.map((row) => row.value), [648]);
    assert.equal(
      switched.active.snapshotSummary.items.find((i) => i.label === "型号")
        ?.value,
      "型号 B（400）",
    );
  });
});

test("阻断 4 + 渲染意见 2 + 非阻断 1：方法不适用不计缺项、无预检保留待核对、预检弹窗与步骤条统一按可编辑字段计数且唯一当前步骤", async () => {
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");

  await withViteModules(async (server) => {
    const {
      deriveStudyFlowSteps,
      countUniqueEditablePreflightFields,
    } = await server.ssrLoadModule("/src/lib/study-flow-steps.ts");
    const { StudyFlowBar } = await server.ssrLoadModule(
      "/src/components/study-flow-bar.tsx",
    );

    // 1) 方法不适用（not_applicable + 带路径）不得计为缺字段，也不渲染“前往填写”
    const outOfScopePreflight = {
      ready: false,
      cases: [
        {
          case_id: "case-0",
          status: "not_applicable",
          error: {
            code: "DOMAIN_NOT_SUPPORTED",
            path: "/cable_types/0/cores",
            message: "当前不覆盖四芯结构，请改用有限元方法。",
          },
        },
      ],
    };
    const scopeSteps = deriveStudyFlowSteps({
      preflightData: outOfScopePreflight,
      hasConfiguration: true,
      domain: sampleDomain,
      currentModule: "ampacity",
    });
    assert.deepEqual(
      scopeSteps.map((s) => s.missingCount),
      [0, 0, 0, 0, 0],
    );
    assert.equal(scopeSteps[3].statusText, "不适用");
    const scopeBarHtml = renderToStaticMarkup(
      React.createElement(StudyFlowBar, {
        steps: scopeSteps,
        mode: "input",
        onSelectStep: () => {},
        onFocusMissing: () => {},
      }),
    );
    assert.match(scopeBarHtml, /role="tab"[^>]*aria-selected="true"[^>]*>[^<]*<span[^>]*>输入建模<\/span>/);
    assert.match(scopeBarHtml, />输入建模<\/span>/);
    assert.match(scopeBarHtml, />计算结果<\/span>/);
    assert.match(scopeBarHtml, />正式计算书<\/span>/);
    assert.doesNotMatch(scopeBarHtml, /前往填写/);
    assert.doesNotMatch(scopeBarHtml, /缺\s*\d+\s*项/);

    // 2) 没有预检结论时，即使 domain 数组非空也必须保留“待核对”，不能标为“已填写”
    const uncheckedSteps = deriveStudyFlowSteps({
      preflightData: undefined,
      hasConfiguration: true,
      domain: sampleDomain,
      currentModule: "ampacity",
      currentView: "section",
    });
    assert.deepEqual(
      uncheckedSteps.slice(0, 3).map((s) => [s.label, s.dot, s.statusText]),
      [
        ["型号", "off", "待核对"],
        ["敷设截面", "off", "待核对"],
        ["工况", "off", "待核对"],
      ],
    );

    // 3) 单个工况含 5 个可编辑缺项字段：预检计数、分组标题“工况 1 · 缺 5 项”与步骤条“缺 5 项”完全一致
    const fiveFieldsPreflight = {
      ready: false,
      input_ready: false,
      local_only: true,
      cases: [
        {
          case_id: "case-0",
          status: "failed",
          error: {
            code: "INPUT_INVALID",
            issues: [
              { path: "/parameters/electromagnetic_options", message: "未填写" },
              { path: "/parameters/mesh", message: "未填写" },
              { path: "/parameters/thermal_boundary", message: "未填写" },
              { path: "/parameters/material_scope", message: "未填写" },
              { path: "/parameters/initial_temperature_k", message: "未填写" },
            ],
          },
        },
      ],
    };
    assert.equal(
      countUniqueEditablePreflightFields(fiveFieldsPreflight.cases),
      5,
    );
    const fiveSteps = deriveStudyFlowSteps({
      preflightData: fiveFieldsPreflight,
      hasConfiguration: true,
      calculationModule: "electrothermal",
      currentModule: "electrothermal",
    });
    assert.equal(fiveSteps[3].missingCount, 5);
    const fiveBarHtml = renderToStaticMarkup(
      React.createElement(StudyFlowBar, {
        steps: fiveSteps,
        onSelectStep: () => {},
        onFocusMissing: () => {},
      }),
    );
    assert.match(fiveBarHtml, /前往填写（缺 5 项）/);

    // 4) 任意视图组合下最多且仅有一个步骤带 aria-current="step"
    for (const combo of [
      { currentModule: "ampacity", currentView: "section", currentInspector: "input", run: { id: "r1", status: "succeeded", integrity: "verified" } },
      { currentModule: "ampacity", currentView: "cable", currentInspector: "input", run: { id: "r1", status: "succeeded", integrity: "verified" } },
      { currentModule: "ampacity", currentView: "section", currentInspector: "method", run: undefined },
      { currentModule: "report", currentView: "", currentInspector: "input", run: { id: "r1", status: "succeeded", integrity: "verified" } },
    ]) {
      const steps = deriveStudyFlowSteps({
        preflightData: { ready: true, cases: [{ case_id: "c0", status: "succeeded" }] },
        ...combo,
      });
      assert.equal(
        steps.filter((s) => s.active).length,
        1,
        `组合 ${JSON.stringify(combo)} 必须仅有一个 active 步骤`,
      );
    }
  });
});

test("阻断 5 + 非阻断 3：字段匹配同时支持稳定 ID 与数组下标，缺项携带计算模块并支持取消聚焦轮询", async () => {
  await withViteModules(async (server) => {
    const {
      matchingFieldPath,
      focusPreflightField,
      cancelPreflightFieldFocus,
    } = await server.ssrLoadModule("/src/lib/missing-input.ts");
    const { extractStudyFlowIssues } = await server.ssrLoadModule(
      "/src/lib/study-flow-steps.ts",
    );

    const domain = {
      cable_types: [{ id: "c1", rating: { u0: 12000 } }],
      load_cases: [{ id: "L1", currents: { A: 500 } }],
      sections: [{ id: "S1", placements: [{ cable: "cab-a", x: 0, z: -1 }] }],
    };

    const domWithStableIds = [
      "/cable_types/c1/rating/u0",
      "/load_cases/L1/currents/A",
      "/sections/S1/placements/cab-a/z",
    ];
    const domWithNumericIndices = [
      "/cable_types/0/rating/u0",
      "/load_cases/0/currents/A",
      "/sections/0/placements/0/z",
    ];

    // 稳定 ID 输入匹配稳定 ID DOM 与下标 DOM
    assert.equal(
      matchingFieldPath("/cable_types/c1/rating/u0", domWithStableIds, domain),
      "/cable_types/c1/rating/u0",
    );
    assert.equal(
      matchingFieldPath(
        "/cable_types/c1/rating/u0",
        domWithNumericIndices,
        domain,
      ),
      "/cable_types/0/rating/u0",
    );
    assert.equal(
      matchingFieldPath("/load_cases/L1/currents/A", domWithStableIds, domain),
      "/load_cases/L1/currents/A",
    );
    assert.equal(
      matchingFieldPath(
        "/load_cases/L1/currents/A",
        domWithNumericIndices,
        domain,
      ),
      "/load_cases/0/currents/A",
    );

    // 下标输入同样匹配稳定 ID DOM 与下标 DOM
    assert.equal(
      matchingFieldPath("/cable_types/0/rating/u0", domWithStableIds, domain),
      "/cable_types/c1/rating/u0",
    );
    assert.equal(
      matchingFieldPath("/load_cases/0/currents/A", domWithStableIds, domain),
      "/load_cases/L1/currents/A",
    );

    // 缺项携带产生它的计算模块，在 report 页点击时可准确跳回原计算模块而非停留 report
    const issues = extractStudyFlowIssues({
      preflightData: {
        ready: false,
        cases: [
          {
            case_id: "case-0",
            status: "failed",
            error: {
              code: "INPUT_INVALID",
              issues: [
                {
                  path: "/parameters/electromagnetic_options",
                  message: "必填项未填写",
                },
              ],
            },
          },
        ],
      },
      calculationModule: "electrothermal",
    });
    assert.equal(issues.length, 1);
    assert.equal(issues[0].calculationModule, "electrothermal");

    // 验证 focusPreflightField 返回的清理函数立即终止轮询定时器
    let clearedCount = 0;
    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    globalThis.document = {
      querySelector: () => null,
      querySelectorAll: () => [],
      activeElement: null,
    };
    globalThis.window = {
      dispatchEvent: () => true,
      setInterval: () => 777,
      clearInterval: (id) => {
        if (id === 777) clearedCount += 1;
      },
    };
    try {
      const cancel = focusPreflightField("/cable_types/c1/rating/u0", domain);
      cancel();
      assert.equal(clearedCount, 1);
      cancelPreflightFieldFocus();
    } finally {
      globalThis.window = prevWindow;
      globalThis.document = prevDocument;
    }
  });
});

test("阻断 7 + 渲染意见 2：PreflightDialog 实际渲染按可编辑字段计数（“有 5 项需要修正”“工况 1 · 缺 5 项”），可访问名称与走查脚本选择器一致", async () => {
  const fs = await import("node:fs");
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");

  const server = sharedServer;

  try {
    const { PreflightDialog } = await server.ssrLoadModule(
      "/src/components/preflight-dialog.tsx",
    );

    const fiveMissingData = {
      ready: false,
      input_ready: false,
      local_only: true,
      cases: [
        {
          case_id: "case-0",
          status: "failed",
          error: {
            code: "INPUT_INVALID",
            issues: [
              { path: "/parameters/domain_options/bounds_m/2", message: "截面计算边界未填写" },
              { path: "/parameters/electromagnetic_options", message: "电磁求解选项未填写" },
              { path: "/parameters/mesh", message: "网格未填写" },
              { path: "/parameters/thermal_boundary", message: "热边界未填写" },
              { path: "/parameters/initial_temperature_k", message: "初始绝对温度未填写" },
            ],
          },
        },
      ],
    };

    const labels = {
      "/parameters/domain_options/bounds_m/2": "截面计算边界",
      "/parameters/electromagnetic_options": "电磁求解选项",
      "/parameters/mesh": "网格",
      "/parameters/thermal_boundary": "热边界",
      "/parameters/initial_temperature_k": "初始绝对温度",
    };

    const html = renderToStaticMarkup(
      React.createElement(PreflightDialog, {
        open: true,
        onOpenChange: () => {},
        method: "电缆有限元仿真 · 1.7.2",
        loading: false,
        data: fiveMissingData,
        ack: false,
        onAck: () => {},
        running: false,
        disabled: false,
        onRun: () => {},
        onMissing: () => {},
        missingLabel: (field) => labels[field] || "方法参数",
      }),
    );

    assert.match(html, /有 5 项需要修正/);
    assert.doesNotMatch(html, /有 1 项需要修正/);
    assert.match(html, /工况 1 · 缺 5 项/);
    assert.match(html, /aria-label="前往填写 · 截面计算边界"/);

    // 超范围（not_applicable）渲染：顶部显示“有 1 项超出范围”，不渲染任何“前往填写”按钮
    const uncoveredHtml = renderToStaticMarkup(
      React.createElement(PreflightDialog, {
        open: true,
        onOpenChange: () => {},
        method: "IEC 60287 · 1.2.1",
        loading: false,
        data: {
          ready: false,
          cases: [
            {
              case_id: "case-0",
              status: "not_applicable",
              error: {
                code: "DOMAIN_NOT_SUPPORTED",
                path: "/cable_types/0/cores",
                message: "当前不覆盖四芯电缆",
              },
            },
          ],
        },
        ack: false,
        onAck: () => {},
        running: false,
        disabled: false,
        onRun: () => {},
        onMissing: () => {},
        missingLabel: () => "电缆分层参数",
      }),
    );
    assert.match(uncoveredHtml, /有 1 项超出范围/);
    assert.doesNotMatch(uncoveredHtml, /前往填写/);
    assert.doesNotMatch(uncoveredHtml, /缺\s*\d+\s*项/);

    // 确认走查脚本选择器均已同步为“前往填写”可访问名称
    const formWalkSource = fs.readFileSync(
      path.join(frontendRoot, "scripts/verify-form-real-use.mjs"),
      "utf8",
    );
    const uncoveredWalkSource = fs.readFileSync(
      path.join(
        frontendRoot,
        "src/features/field/verify-uncovered-preflight.mjs",
      ),
      "utf8",
    );
    assert.match(formWalkSource, /前往填写\.\*截面计算边界/);
    assert.doesNotMatch(formWalkSource, /修正\.\*截面计算边界/);
    assert.match(uncoveredWalkSource, /\^前往填写/);
    assert.doesNotMatch(uncoveredWalkSource, /修正\.\*分层/);
  } finally {
    /* sharedServer closed in after() */
  }
});

test("预审 2 阻断 1：同一字段路径返回多条校验错误时，PreflightDialog 顶部、单工况分组标题与 StudyFlowBar 共享按字段路径去重计数", async () => {
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");

  const server = sharedServer;
  const {
    countUniqueEditablePreflightFields,
    deriveStudyFlowSteps,
  } = await server.ssrLoadModule("/src/lib/study-flow-steps.ts");
  const { PreflightDialog } = await server.ssrLoadModule(
    "/src/components/preflight-dialog.tsx",
  );
  const { StudyFlowBar } = await server.ssrLoadModule(
    "/src/components/study-flow-bar.tsx",
  );

  // 工况 1 中 /parameters/mesh 返回两条不同校验错误，/parameters/thermal_boundary 返回一条，另有一条超范围提示
  const duplicatePathData = {
    ready: false,
    input_ready: false,
    local_only: true,
    cases: [
      {
        case_id: "case-0",
        status: "failed",
        error: {
          code: "INPUT_INVALID",
          issues: [
            {
              path: "/parameters/mesh",
              message: "网格最小单元尺寸必须大于 0",
            },
            {
              path: "/parameters/mesh",
              message: "导体边界层层数不能小于 1",
            },
            {
              path: "/parameters/thermal_boundary",
              message: "地表热边界未填写",
            },
            {
              code: "DOMAIN_NOT_APPLICABLE",
              path: "/cable_types/0/cores",
              message: "当前方法不适用该线芯结构",
            },
          ],
        },
      },
    ],
  };

  assert.equal(
    countUniqueEditablePreflightFields(duplicatePathData.cases),
    2,
    "总计应按可编辑字段路径去重为 2 项",
  );
  assert.equal(
    countUniqueEditablePreflightFields([duplicatePathData.cases[0]]),
    2,
    "单工况标题应按同一路径去重为 2 项",
  );

  const dialogHtml = renderToStaticMarkup(
    React.createElement(PreflightDialog, {
      open: true,
      onOpenChange: () => {},
      method: "电缆有限元仿真 · 1.7.2",
      loading: false,
      data: duplicatePathData,
      ack: false,
      onAck: () => {},
      running: false,
      disabled: false,
      onRun: () => {},
      onMissing: () => {},
      missingLabel: (field) =>
        field === "/parameters/mesh" ? "网格" : "热边界",
    }),
  );

  assert.match(dialogHtml, /有 2 项需要修正/);
  assert.match(dialogHtml, /工况 1 · 缺 2 项/);
  assert.doesNotMatch(dialogHtml, /工况 1 · 缺 [34] 项/);

  const steps = deriveStudyFlowSteps({
    preflightData: duplicatePathData,
    hasConfiguration: true,
    calculationModule: "thermal-field",
    currentModule: "thermal-field",
  });
  const calcStep = steps.find((s) => s.id === "calculation");
  assert.equal(calcStep.missingCount, 2);

  const flowBarHtml = renderToStaticMarkup(
    React.createElement(StudyFlowBar, {
      steps,
      onSelectStep: () => {},
      onFocusMissing: () => {},
    }),
  );
  assert.match(flowBarHtml, /缺 2 项/);
  assert.match(flowBarHtml, /前往填写（缺 2 项）/);
});

test("预审 2 阻断 2：resolveSavedCaseDomain 按工况严格核验输入，未就绪或摘要不匹配时绝不回退基础模型", async () => {
  const { createHash } = await import("node:crypto");
  const server = sharedServer;
  const { resolveSavedCaseDomain } = await server.ssrLoadModule(
    "/src/lib/study-active-run.ts",
  );

  const baseModelDomain = structuredClone(sampleDomain);
  baseModelDomain.cable_types[0].label = "YJL02-12/20 kV 1×185（基础型号）";

  const caseBDomain = structuredClone(sampleDomain);
  caseBDomain.cable_types[0].label = "YJL02-12/20 kV 1×400";
  caseBDomain.load_cases[0].currents["circuit-1"] = 620;

  const shaB = createHash("sha256")
    .update(JSON.stringify(caseBDomain))
    .digest("hex");

  const projectedRun = {
    id: "run-hist-2",
    workspace: "ws-1",
    study: "study-1",
    status: "succeeded",
    integrity: "verified",
    input_digest: "a".repeat(64),
    snapshot: {
      module: "",
      definition: baseDefinition,
      workspace_state: { domain: baseModelDomain },
      cases: [
        {
          case_id: "case-a",
          input_ref: {
            url: "/api/workspaces/ws-1/studies/study-1/runs/run-hist-2/cases/case-a/input",
            sha256: "b".repeat(64),
          },
        },
        {
          case_id: "case-b",
          input_ref: {
            url: "/api/workspaces/ws-1/studies/study-1/runs/run-hist-2/cases/case-b/input",
            sha256: shaB,
          },
        },
      ],
    },
    output: {
      cases: [
        { case_id: "case-a", status: "succeeded" },
        { case_id: "case-b", status: "succeeded" },
      ],
    },
  };

  // 1) 加载中：返回 loading，domain 为 undefined（不回退 1×185）
  const loadingRes = resolveSavedCaseDomain(projectedRun, "case-b", {
    inputLoading: true,
  });
  assert.equal(loadingRes.status, "loading");
  assert.equal(loadingRes.domain, undefined);

  // 2) 未加载或报错：返回 unavailable，domain 为 undefined（不回退 1×185）
  const failedRes = resolveSavedCaseDomain(projectedRun, "case-b", {
    inputError: true,
  });
  assert.equal(failedRes.status, "unavailable");
  assert.equal(failedRes.domain, undefined);

  // 3) 伪造不同 input_digest 的 hydratedRun：拒绝并返回 unavailable
  const tamperedRes = resolveSavedCaseDomain(projectedRun, "case-b", {
    hydratedRun: {
      ...projectedRun,
      input_digest: "c".repeat(64),
      snapshot: {
        ...projectedRun.snapshot,
        cases: [{ case_id: "case-b", input: caseBDomain }],
      },
    },
  });
  assert.equal(tamperedRes.status, "unavailable");
  assert.equal(tamperedRes.domain, undefined);

  // 4) 已核验的 hydratedRun：返回 ready 及工况 B 真实模型（1×400，620 A）
  const verifiedRes = resolveSavedCaseDomain(projectedRun, "case-b", {
    hydratedRun: {
      ...projectedRun,
      snapshot: {
        ...projectedRun.snapshot,
        cases: [
          projectedRun.snapshot.cases[0],
          { ...projectedRun.snapshot.cases[1], input: caseBDomain },
        ],
      },
    },
  });
  assert.equal(verifiedRes.status, "ready");
  assert.equal(
    verifiedRes.domain?.cable_types[0]?.label,
    "YJL02-12/20 kV 1×400",
  );
  assert.equal(
    verifiedRes.domain?.load_cases[0]?.currents["circuit-1"],
    620,
  );
});

test("预审 2 阻断 3：选型无推荐不伪造默认候选、收敛参考温度场统一消费 activeRun.caseId、失败工况保留“运行工况”切换入口", async (t) => {
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");

  const server = sharedServer;
  const { resolveStudyActiveRun, resolveValidatedCaseId } =
    await server.ssrLoadModule("/src/lib/study-active-run.ts");
  const { temperatureView } = await server.ssrLoadModule(
    "/src/lib/temperature-view.ts",
  );
  const { StudyResults } = await server.ssrLoadModule(
    "/src/components/study-results.tsx",
  );

  // 1) 选型运行无推荐候选（例如全部未满足目标电流）且 URL 未指定 case 时，caseId 为空串，绝不伪造选定第一个未达标候选
  const noRecSelectionRun = {
    id: "run-sel-norec",
    sequence: 1,
    status: "succeeded",
    integrity: "verified",
    freshness: "current",
    snapshot: {
      module: "selection",
      definition: {
        title: "选型校核",
        task: "selection",
        method: baseDefinition.method,
        driver: { kind: "selection", minimum: 900, target_unit: "A" },
      },
      candidate_snapshots: [
        {
          state: "reviewed",
          payload: {
            name: "候选 185",
            specification: { area_m2: 185e-6 },
            cable_type: { label: "1×185" },
          },
        },
      ],
      cases: [{ case_id: "case-0" }],
    },
    output: {
      cases: [{ case_id: "case-0", status: "succeeded" }],
      assessment: [
        {
          case_id: "case-0",
          status: "not_satisfied",
          value: 450,
          margin: -450,
          unit: "A",
          reason: { message: "载流量不足" },
        },
      ],
    },
  };
  assert.equal(
    resolveValidatedCaseId(noRecSelectionRun, ""),
    "",
    "选型无推荐且未指定 URL case 时不得自动选中未达标候选",
  );
  assert.equal(
    resolveValidatedCaseId(noRecSelectionRun, "case-0"),
    "case-0",
    "URL 明确请求存在的候选工况时保留该工况 ID",
  );

  // 2) 自适应收敛运行（带 convergence.reference_case_id）未指定 URL case 时，activeRun.caseId 与温度场统一指向参考工况
  const makeIecField = (traceSha, maxK) => ({
    schema_version: "cablesim.temperature-field/1",
    association: "node",
    temperature_unit: "K",
    mesh: {
      length_unit: "m",
      coordinates: "section-x-z; z-up",
      points: [
        [0, 0],
        [1, 0],
        [0, -1],
      ],
      triangles: [[0, 1, 2]],
    },
    temperature_k: [300, 310, maxK],
    samples: [
      {
        entity: "soil",
        point_m: [0, -1],
        temperature_k: maxK,
        time_s: 0,
        method: "iec",
      },
    ],
    hotspot: {
      entity: "soil",
      point_m: [0, -1],
      temperature_k: maxK,
      time_s: 0,
      method: "iec",
    },
    source: { binding: "iec-trace", trace_sha256: traceSha },
    analytical_soil_view: { limitations: ["仅土壤域"], excluded_regions: [] },
  });

  const convergenceRun = {
    id: "run-conv-1",
    sequence: 1,
    status: "succeeded",
    integrity: "verified",
    freshness: "current",
    convergence: { reference_case_id: "mesh-fine" },
    artifact_status: {
      "mesh-coarse": {
        "x-cablesim.temperature-field": { status: "verified" },
      },
      "mesh-fine": {
        "x-cablesim.temperature-field": { status: "verified" },
      },
    },
    snapshot: {
      module: "",
      definition: baseDefinition,
      cases: [{ case_id: "mesh-coarse" }, { case_id: "mesh-fine" }],
    },
    output: {
      cases: [
        {
          case_id: "mesh-coarse",
          status: "succeeded",
          artifact_digests: {
            "x-cablesim.temperature-field": "d1",
            "x-cablesim.iec60287-trace": "t1",
          },
          artifacts: {
            "x-cablesim.temperature-field": makeIecField("t1", 330),
          },
        },
        {
          case_id: "mesh-fine",
          status: "succeeded",
          artifact_digests: {
            "x-cablesim.temperature-field": "d2",
            "x-cablesim.iec60287-trace": "t2",
          },
          artifacts: {
            "x-cablesim.temperature-field": makeIecField("t2", 342),
          },
        },
      ],
    },
  };
  const studyRow = {
    id: "study-1",
    workspace: "ws-1",
    title: "收敛校核",
    task: "ampacity",
    revision: 1,
    definition: baseDefinition,
    raw: { latest_run: { id: "run-conv-1", sequence: 1, snapshot: { module: "" } } },
  };
  const resolvedConv = resolveStudyActiveRun({
    study: studyRow,
    runs: [convergenceRun],
    module: "ampacity",
    requestedRunId: "",
    requestedCaseId: "",
  });
  assert.equal(resolvedConv.caseId, "mesh-fine");
  const unifiedField = temperatureView(convergenceRun, resolvedConv.caseId);
  assert.equal(unifiedField?.case.case_id, "mesh-fine");
  assert.equal(unifiedField?.maximum, 342);

  // 切换到无温度场的失败工况时，按 activeRun.caseId 严格查询，不借用邻近工况的温度场
  const partialFieldRun = {
    ...convergenceRun,
    convergence: undefined,
    output: {
      cases: [
        {
          case_id: "case-failed",
          status: "failed",
          error: { message: "热阻矩阵奇异" },
        },
        convergenceRun.output.cases[1],
      ],
    },
    snapshot: {
      ...convergenceRun.snapshot,
      cases: [{ case_id: "case-failed" }, { case_id: "mesh-fine" }],
    },
  };
  const selectedFailedActive = resolveStudyActiveRun({
    study: studyRow,
    runs: [partialFieldRun],
    module: "ampacity",
    requestedCaseId: "case-failed",
  });
  assert.equal(selectedFailedActive.caseId, "case-failed");
  assert.equal(
    temperatureView(partialFieldRun, selectedFailedActive.caseId),
    undefined,
    "选中失败工况时温度场不得借用其他成功工况的场图",
  );

  await t.test("试用 6：底部保存温度场按选定工况显示，缺场时不回退", async () => {
    const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
    const { StudyTemperature } = await server.ssrLoadModule("/src/components/study-temperature.tsx");
    const client = new QueryClient();
    const render = (caseId) => {
      let tree;
      function Capture() {
        tree = StudyTemperature({ run: partialFieldRun, caseId, tab: "field", onSelect() {} });
        return null;
      }
      renderToStaticMarkup(React.createElement(QueryClientProvider, { client }, React.createElement(Capture)));
      return tree;
    };
    assert.equal(render("mesh-fine").props.className, "input-module");
    assert.equal(render(selectedFailedActive.caseId).props.title, "该工况没有温度场工件");
    client.clear();
  });

  // 3) StudyResults 切换到失败工况时仍保留“运行工况”选择器，并可触发 onCaseChange 切回成功工况
  const mixedResultsRun = {
    id: "run-mixed-1",
    sequence: 2,
    status: "partial",
    integrity: "verified",
    freshness: "current",
    saved_case_labels: {
      "case-ok": { label: "夏季满载", entities: { "circuit-1": "一回" } },
      "case-fail": { label: "应急过载", entities: { "circuit-1": "一回" } },
    },
    snapshot: {
      module: "",
      definition: baseDefinition,
      cases: [{ case_id: "case-ok" }, { case_id: "case-fail" }],
    },
    output: {
      cases: [
        {
          case_id: "case-ok",
          status: "succeeded",
          results: [
            {
              key: "ampacity",
              title: "允许载流量",
              entity: "circuit-1",
              case: "rating",
              status: "available",
              value: 515,
              unit: "A",
            },
          ],
          artifacts: {},
        },
        {
          case_id: "case-fail",
          status: "failed",
          error: { message: "应急负荷超出迭代收敛域" },
        },
      ],
    },
  };

  const failedDetailsHtml = renderToStaticMarkup(
    React.createElement(StudyResults, {
      run: mixedResultsRun,
      caseId: "case-fail",
      onCaseChange: () => {},
      onSelect: () => {},
      part: "details",
    }),
  );
  assert.match(failedDetailsHtml, /所选工况未成功/);
  assert.match(failedDetailsHtml, /应急负荷超出迭代收敛域/);
  assert.match(
    failedDetailsHtml,
    /运行工况/,
    "切换到失败工况后结果明细工具栏仍须保留“运行工况”切换入口",
  );

  // 验证失败工况下 StudyResults 返回的 React 元素树中“运行工况” Select 存在、当前值为 case-fail、包含成功与未成功两个选项，且调用其 onChange("case-ok") 触发 onCaseChange 并恢复显示成功结果
  let currentCase = "case-fail";
  const switched = [];
  const handleCaseChange = (next) => {
    switched.push(next);
    currentCase = next;
  };
  let resultTree = null;
  function CaptureResultTree() {
    resultTree = StudyResults({
      run: mixedResultsRun,
      caseId: currentCase,
      onCaseChange: handleCaseChange,
      onSelect: () => {},
      part: "details",
    });
    return resultTree;
  }
  renderToStaticMarkup(React.createElement(CaptureResultTree));
  const caseSelectEl = findResultElement(resultTree, "运行工况");
  assert.ok(caseSelectEl, "失败工况下必须保留 label=\"运行工况\" 的 Select 组件");
  assert.equal(caseSelectEl.props.value, "case-fail");
  assert.equal(caseSelectEl.props.options.length, 2);
  caseSelectEl.props.onChange("case-ok");
  assert.deepEqual(switched, ["case-ok"]);
  assert.equal(currentCase, "case-ok");

  const recoveredHtml = renderToStaticMarkup(React.createElement(CaptureResultTree));
  assert.doesNotMatch(recoveredHtml, /所选工况未成功/);
  const recoveredGrid = findResultElement(resultTree, "研究物理量结果 · 电气参数");
  assert.deepEqual(recoveredGrid.props.rows.map((row) => row.value), [515]);

  await t.test("试用 4：结论与明细的同一工具栏可从失败工况切回成功", () => {
    for (const part of ["conclusion", "details"]) {
      let selected = "case-fail";
      let tree;
      function Capture() {
        tree = StudyResults({
          run: mixedResultsRun,
          caseId: selected,
          onCaseChange: (caseId) => { selected = caseId; },
          onSelect() {},
          part,
        });
        return tree;
      }
      const render = () => renderToStaticMarkup(React.createElement(Capture));
      assert.match(render(), /所选工况未成功/);
      const toolbar = tree.props.children[0];
      findResultElement(toolbar, "运行工况").props.onChange("case-ok");
      assert.doesNotMatch(render(), /所选工况未成功/);
      assert.equal(tree.props.children[0].type, toolbar.type);
      assert.equal(findResultElement(tree.props.children[0], "运行工况").props.value, "case-ok");
    }
  });
});
