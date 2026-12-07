import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const frontendRoot = fileURLToPath(new URL("../", import.meta.url));

async function withViteModules(fn) {
  const server = await createServer({
    root: frontendRoot,
    server: { middlewareMode: true, watch: null, hmr: false, ws: false },
    logLevel: "error",
  });
  try {
    return await fn(server);
  } finally {
    await server.close();
  }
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
