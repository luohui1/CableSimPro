import test, { mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import katex from "katex";
import { niceAxis, tickPrecision } from "../src/lib/chart-axis.ts";
import { sweepSummary, sweepSummarySourceLabel } from "../src/lib/sweep-summary.ts";
import { extractResultBreakdowns } from "../src/lib/result-breakdowns.ts";
import { deriveStudyConclusion } from "../src/lib/study-conclusion.ts";
import {
  buildIec60287Formula,
  extractIec60287CalculationSteps,
} from "../src/lib/iec-formula.ts";
import { filterStudyPreviewHeadlines } from "../src/lib/study-preview-headlines.ts";
import { stripScopePrefix } from "../src/lib/standard-check-scope.ts";
import { prepareUplotSeries } from "../src/lib/uplot-series.ts";
import { describeThermalReference } from "../src/lib/thermal-reference.ts";
import {
  gridRowDomId,
  resolveGridFilterKind,
  shouldActivateGridRowOnKey,
  shouldSuppressGridCellKeyboardEvent,
} from "../src/lib/grid-interaction.ts";
import {
  displayName,
  displayText,
  displayUnit,
} from "../src/lib/display-names.ts";
import { internalTokens } from "./visible-names.mjs";
import { matchingFieldPath, pointerParts } from "../src/lib/missing-input.ts";
import {
  requestErrorPointer,
  requestFieldMatch,
  resolveRequestFocusTarget,
  focusRequestField,
  focusRequestFieldAfterOpen,
  REQUEST_FOCUS_POLL_INTERVAL_MS,
  REQUEST_FOCUS_POLL_TIMEOUT_MS,
} from "../src/features/documents/request-fields.ts";
import {
  convergenceJobInheritedRunIds,
  convergenceJobOperationRequest,
  convergenceJobOwnRunIds,
  convergenceJobRunIds,
  matchConvergenceJobForRun,
  matchConvergenceJobs,
} from "../src/features/field/convergence-jobs.ts";

const frontendRoot = fileURLToPath(new URL("../", import.meta.url));

test("资料请求按完整路径定位，不混淆同名字段或数组元素", () => {
  assert.equal(
    requestErrorPointer({ loc: ["body", "new_model", "u0_v"] }),
    "/new_model/u0_v",
  );
  assert.equal(
    requestErrorPointer({ loc: ["body", "selections", 2, "region", 0] }),
    "/selections/2/region/0",
  );
  assert.equal(
    requestErrorPointer({ loc: ["body", "a/b", "c~d"] }),
    "/a~1b/c~0d",
  );
  assert.equal(
    requestFieldMatch("/new_model/name", [
      "/model/name",
      "/new_model",
      "/new_model/name",
    ]),
    "/new_model/name",
  );
  assert.equal(
    requestFieldMatch("/selections/2/region/0", [
      "/selections",
      "/selections/0",
      "/selections/2",
    ]),
    "/selections/2",
  );
  assert.equal(
    requestFieldMatch("/selections/2/page", [
      "/selections/0/page",
      "/selections/1/page",
    ]),
    undefined,
  );
});

test("预检位置按 RFC6901 解码，区分数组下标并支持方法参数根", () => {
  assert.deepEqual(pointerParts("/load_cases/0/currents/circuit~1c1"), [
    "load_cases",
    "0",
    "currents",
    "circuit/c1",
  ]);
  assert.deepEqual(pointerParts("/a~0b/c~1d"), ["a~b", "c/d"]);
  assert.equal(
    matchingFieldPath("/parameters/values/core_lay_length", [
      "/values/core_lay_length",
    ]),
    "/values/core_lay_length",
  );
  assert.equal(
    matchingFieldPath("/load_cases/1/currents/circuit~1c1", [
      "/load_cases/0/currents/circuit~1c1",
    ]),
    undefined,
  );
  assert.equal(
    matchingFieldPath("缺少 core_lay_length", ["/values/core_lay_length"]),
    undefined,
  );
  const input = {
    load_cases: [{ id: "load/base", currents: { "circuit/c1": 500 } }],
  };
  assert.equal(
    matchingFieldPath(
      "/load_cases/0/currents/circuit~1c1",
      ["/load_cases/load~1base/currents/circuit~1c1"],
      input,
    ),
    "/load_cases/load~1base/currents/circuit~1c1",
  );
});

test("工程刻度覆盖负数、常量和微小量；同轴精度一致", () => {
  assert.deepEqual(niceAxis(531, 648).ticks, [520, 560, 600, 640, 680]);
  for (const [low, high] of [
    [-9, -2],
    [0, 0],
    [1e-9, 8e-9],
    [1, 1],
  ]) {
    const axis = niceAxis(low, high);
    assert.ok(axis.low <= low && axis.high >= high && axis.high > axis.low);
    assert.ok(axis.ticks.every(Number.isFinite));
    assert.ok(axis.ticks.length <= 8);
  }
  assert.equal(tickPrecision([0.6, 0.8, 1]), 2);
});

test("端点差与手算一致，缺点或转折不编造趋势", () => {
  const points = [
    { x: 0.6, value: 648 },
    { x: 0.8, value: 590 },
    { x: 1, value: 531 },
  ];
  assert.match(
    sweepSummary(points, "土壤热阻率", "K*m/W", "ampacity", "A"),
    /0.1 K·m\/W 约降 29 A/,
  );
  assert.equal(
    sweepSummarySourceLabel(sweepSummary(points, "土壤热阻率", "K*m/W", "ampacity", "A")),
    "由扫描点估算",
  );
  assert.doesNotMatch(
    sweepSummary(
      [
        { x: 0.6, value: 648 },
        { x: 0.8, value: null },
        { x: 1, value: 531 },
      ],
      "土壤热阻率",
      "K*m/W",
      "ampacity",
      "A",
    ),
    /平均|约降/,
  );
  assert.match(
    sweepSummary(
      [
        { x: 0.6, value: 600 },
        { x: 0.8, value: 700 },
        { x: 1, value: 650 },
      ],
      "土壤热阻率",
      "K*m/W",
      "ampacity",
      "A",
    ),
    /结果非单调\/突变，请检查/,
  );
});

test("突变不被平均值掩盖；按间距归一化并覆盖平段和零值", () => {
  const summary = (values) =>
    sweepSummary(values, "土壤热阻率", "K*m/W", "ampacity", "A");
  const anomaly = summary([
    { x: 0.6, value: 451.9 },
    { x: 0.8, value: 376.4 },
    { x: 1, value: 181.3 },
  ]);
  assert.match(anomaly, /结果非单调\/突变，请检查/);
  assert.doesNotMatch(anomaly, /平均|约降/);
  assert.match(
    summary([
      { x: 0, value: 100 },
      { x: 0.1, value: 90 },
      { x: 0.3, value: 72 },
    ]),
    /平均/,
  );
  assert.match(
    summary([
      { x: 0, value: 100 },
      { x: 1, value: 100 },
      { x: 2, value: 50 },
    ]),
    /请检查/,
  );
  assert.match(
    summary([
      { x: 0, value: 0 },
      { x: 1, value: 0 },
      { x: 2, value: 0 },
    ]),
    /保持不变/,
  );
});

test("显示名不改变内部身份；未知键让门禁继续报错", () => {
  assert.equal(displayName("ampacity"), "载流量");
  assert.equal(displayName("circuit/c1"), "回路 1");
  assert.equal(displayName("core/1"), "线芯 1");
  assert.equal(displayText("材料 material/cu"), "材料 铜");
  assert.equal(displayUnit("K*m/W"), "K·m/W");
  assert.deepEqual(
    internalTokens("GB/T 3956 K·m/W YJV22-8.7/15 kV 3×300 IEC 60287"),
    [],
  );
  for (const value of [
    "ampacity",
    "core/1",
    "material/cu",
    "unknown_field",
    "cablesim.iec60287",
  ])
    assert.ok(internalTokens(value).length);
  assert.ok(internalTokens(displayName("novel", "Novel parameter")).length);
});

// Blocking #1: Load ratio & overload vs study target consistency + simultaneous limiting cable
test("阻断 1：负荷率按所选回路最大相电流与额定方式取值，区分未达研究目标与运行过载", () => {
  // 1a. Unbalanced 3-phase load: hottest middle phase carries 440 A, outer phase carries 520 A, ampacity 500 A
  const unbalancedCase = {
    case_id: "base",
    status: "succeeded",
    results: [
      { key: "ampacity", entity: "circuit/c1", case: "rating", status: "available", value: 500, unit: "A" },
      { key: "conductor_temperature", entity: "cable/c1-A", case: "operating", status: "available", value: 351.15, unit: "K" },
      { key: "conductor_temperature", entity: "cable/c1-B", case: "operating", status: "available", value: 358.15, unit: "K" },
      { key: "conductor_temperature", entity: "cable/c1-C", case: "operating", status: "available", value: 353.15, unit: "K" },
    ],
    artifacts: {
      "x-cablesim.iec60287-trace": {
        schema: "cablesim.iec60287.group-trace/1",
        operating: {
          cable_states: [
            { entity: "cable/c1-A", circuit: "circuit/c1", current_a: 520, conductor_temperature_c: 78 },
            { entity: "cable/c1-B", circuit: "circuit/c1", current_a: 440, conductor_temperature_c: 85 },
            { entity: "cable/c1-C", circuit: "circuit/c1", current_a: 460, conductor_temperature_c: 80 },
          ],
          hottest_cable: "cable/c1-B",
          limiting_cable: "cable/c1-B",
        },
        circuit_ratings: [{ entity: "circuit/c1", ampacity_a: 500, limiting_cable: "cable/c1-B" }],
        goal_checks: [
          {
            id: "research.current/circuit/c1",
            entity: "circuit/c1",
            key: "ampacity",
            condition: "rating",
            actual: 500,
            target: 520,
            verdict: "not_satisfied",
            source: "保存负荷（不平衡时为最大相电流）",
          },
        ],
      },
    },
  };
  const unbalanced = deriveStudyConclusion({ run: {}, selectedCase: unbalancedCase });
  assert.equal(unbalanced.loadCurrent, 520);
  assert.equal(unbalanced.loadRatioPct, 104);
  assert.equal(unbalanced.operatingOverload, true);
  assert.equal(unbalanced.targetNotSatisfied, false);
  assert.equal(unbalanced.kpiCards[0].alertText, "运行过载");

  // 1b. Saved load 500 A, permissible ampacity 600 A, study target 700 A -> "未达研究目标", NOT overload
  const targetMissCase = {
    case_id: "base",
    status: "succeeded",
    results: [
      { key: "ampacity", entity: "circuit/c1", case: "rating", status: "available", value: 600, unit: "A" },
    ],
    artifacts: {
      "x-cablesim.iec60287-trace": {
        operating: {
          cable_states: [
            { entity: "cable/c1-A", circuit: "circuit/c1", current_a: 500, conductor_temperature_c: 76 },
          ],
        },
        circuit_ratings: [{ entity: "circuit/c1", ampacity_a: 600, limiting_cable: "cable/c1-A" }],
        goal_checks: [
          {
            id: "research.current/circuit/c1",
            entity: "circuit/c1",
            key: "ampacity",
            condition: "rating",
            actual: 600,
            target: 700,
            verdict: "not_satisfied",
            source: "研究目标电流",
          },
        ],
      },
    },
  };
  const targetMiss = deriveStudyConclusion({ run: {}, selectedCase: targetMissCase });
  assert.equal(targetMiss.loadCurrent, 500);
  assert.equal(targetMiss.studyTargetCurrent, 700);
  assert.equal(targetMiss.loadRatioPct, 83);
  assert.equal(targetMiss.operatingOverload, false);
  assert.equal(targetMiss.targetNotSatisfied, true);
  assert.equal(targetMiss.kpiCards[0].alertText, "未达研究目标");
  assert.match(targetMiss.kpiCards[0].sublabel ?? "", /研究目标 700 A/);
  assert.equal(targetMiss.kpiCards[0].sublabelTail, "负荷率 83%");
  assert.equal(targetMiss.kpiCards[0].sourceLabel, "由保存负荷与载流量计算");

  // 1c. Scalar steady_rating with saved domain load 500 A, ampacity 600 A, study target 700 A
  const scalarTargetMiss = deriveStudyConclusion({
    run: {
      snapshot: {
        cases: [
          {
            case_id: "base",
            input: {
              schema_version: "cablesim.domain/1",
              circuits: [{ id: "circuit/c1", cables: [{ id: "cable/c1-A" }] }],
              load_cases: [{ id: "load/base", currents: { "circuit/c1": 500 } }],
            },
          },
        ],
      },
    },
    selectedCase: {
      case_id: "base",
      status: "succeeded",
      results: [
        { key: "ampacity", entity: "circuit/c1", case: "rating", status: "available", value: 600, unit: "A" },
      ],
      artifacts: {
        "x-cablesim.iec60287-trace": {
          method: "cablesim.iec60287.single-core-trefoil-buried",
          goal_checks: [
            {
              id: "research.current",
              key: "ampacity",
              condition: "rating",
              actual: 600,
              target: 700,
              verdict: "not_satisfied",
              source: "研究目标电流",
            },
          ],
        },
      },
    },
  });
  assert.equal(scalarTargetMiss.loadCurrent, 500);
  assert.equal(scalarTargetMiss.kpiCards[0].alertText, "未达研究目标");

  // 1d. Fallback to simultaneous rating: limiting cable MUST come from simultaneous_rating, and load uses simultaneous group scope
  const simultaneousFallback = deriveStudyConclusion({
    run: {},
    selectedCase: {
      case_id: "base",
      status: "succeeded",
      results: [
        { key: "ampacity", entity: "circuit/c1", case: "rating", status: "unavailable", value: null, unit: "A" },
        { key: "ampacity", entity: "circuit/c1", case: "rating-simultaneous", status: "available", value: 580, unit: "A" },
      ],
      artifacts: {
        "x-cablesim.iec60287-trace": {
          schema: "cablesim.iec60287.group-trace/1",
          operating: {
            cable_states: [
              { entity: "cable/c1-B", circuit: "circuit/c1", current_a: 400, conductor_temperature_c: 82 },
              { entity: "cable/c2-B", circuit: "circuit/c2", current_a: 620, conductor_temperature_c: 94 },
            ],
            limiting_cable: "cable/c2-B",
          },
          circuit_ratings: [
            { entity: "circuit/c1", ampacity_a: null, limiting_cable: "cable/c1-B" },
          ],
          simultaneous_rating: {
            ampacity_a: 580,
            limiting_cable: "cable/c2-B",
          },
        },
      },
    },
  });
  assert.equal(simultaneousFallback.usingSimultaneous, true);
  assert.equal(simultaneousFallback.limitingCable, "cable/c2-B");
  assert.equal(simultaneousFallback.loadCurrent, 620);
  assert.equal(simultaneousFallback.kpiCards[0].alertText, "运行过载");
});

test("试用 1：选定回路缺温度、温限校核和损耗时，不借用另一回路的值", () => {
  const row = (key, entity, value, unit, condition = "operating") =>
    ({ key, entity, value, unit, case: condition, status: "available" });
  const selectedCase = {
    results: [
      { ...row("ampacity", "circuit/a", null, "A", "rating"), status: "unavailable" },
      row("ampacity", "circuit/a", 500, "A", "rating-simultaneous"),
      row("ampacity", "circuit/b", 550, "A", "rating"),
      row("conductor_temperature", "cable/b", 370, "K"),
      row("losses.total", "cable/b", 22, "W/m"),
    ],
    artifacts: { trace: {
      operating: { cable_states: [{ entity: "cable/b", circuit: "circuit/b", conductor_temperature_c: 96 }] },
      simultaneous_rating: { limiting_cable: "cable/b" },
      goal_checks: [
        { key: "conductor_temperature", condition: "operating", entity: "cable/b", margin: -7, verdict: "not_satisfied" },
      ],
    } },
  };
  const result = deriveStudyConclusion({ run: {}, selectedCase, chosenCircuit: "circuit/a" });
  assert.equal(result.usingSimultaneous, true);
  assert.equal(result.tempOverLimit, false);
  assert.equal(result.breakdowns.losses.available, false);
  assert.deepEqual(result.kpiCards.slice(1).map(({ value, textValue }) => [value, textValue]),
    [[null, "未输出"], [null, "未输出"], [null, "未输出"]]);
  assert.ok(result.rows.every(({ key }) => !["conductor_temperature", "losses.total"].includes(key)));
  const other = deriveStudyConclusion({ run: {}, selectedCase, chosenCircuit: "circuit/b" });
  assert.deepEqual(other.kpiCards.slice(1).map(({ value }) => value), [370, -7, 22]);
  assert.equal(other.tempOverLimit, true);
});

test("试用 2：标量 IEC 品字形的额定温限只出现在允许电流卡", () => {
  const result = deriveStudyConclusion({
    run: {},
    selectedCase: {
      results: [
        { key: "ampacity", entity: "circuit/c1", status: "available", value: 600, unit: "A" },
        { key: "conductor_temperature", entity: "cable/c1-A", status: "available", value: 363.15, unit: "K" },
      ],
      artifacts: { "x-cablesim.iec60287-trace": {
        method: "cablesim.iec60287.single-core-trefoil-buried",
        rating_components: { temperature_c: 90 },
      } },
    },
  });
  assert.equal(result.kpiCards[0].label, "允许电流 · 导体温限 90 °C");
  assert.equal(result.kpiCards[1].textValue, "未输出");
  assert.equal(result.hottest, undefined);
});

test("试用 3：研究目标只读相同回路及额定条件的已保存判定", () => {
  const ratingGoal = { key: "ampacity", entity: "circuit/a", condition: "rating", target: 650, source: "研究目标电流" };
  const selectedCase = {
    results: [
      { key: "ampacity", entity: "circuit/a", case: "rating", status: "unavailable", unit: "A" },
      { key: "ampacity", entity: "circuit/a", case: "rating-simultaneous", status: "available", value: 500, unit: "A" },
    ],
    artifacts: { trace: { goal_checks: [
      { ...ratingGoal, entity: "circuit/b", verdict: "not_satisfied" },
      { ...ratingGoal, condition: "rating-simultaneous", verdict: "not_satisfied" },
      { ...ratingGoal, verdict: "unavailable" },
    ] } },
  };
  const derive = () => deriveStudyConclusion({ run: {}, selectedCase, chosenCircuit: "circuit/a" });
  const unavailable = derive();
  assert.equal(unavailable.targetNotSatisfied, false);
  assert.equal(unavailable.kpiCards[0].sublabelTail, "目标校核不可用");
  selectedCase.artifacts.trace.goal_checks[2].verdict = "satisfied";
  assert.equal(derive().targetNotSatisfied, false);
  selectedCase.artifacts.trace.goal_checks[2].verdict = "not_satisfied";
  assert.equal(derive().targetNotSatisfied, true);
});

// Blocking #2: Loss breakdown entity + case + key isolation, losses.total priority, Σ vs 已知分项小计
test("阻断 2：损耗分解严格按 entity + case + key 取值，不跨实体回退，缺项标为已知分项小计", () => {
  const row = (key, value, entity, caseName = "operating") => ({
    key,
    value,
    entity,
    status: "available",
    case: caseName,
    unit: "W/m",
  });
  const A = "cable/A";
  const B = "cable/B";
  const baseResults = [
    row("losses.conductor", 10, A),
    row("losses.sheath", 2, A),
    row("losses.dielectric", 1, A),
  ];

  const withoutB = extractResultBreakdowns({ results: baseResults }, A).losses;
  const withBArmourAndOtherCase = extractResultBreakdowns(
    {
      results: [
        ...baseResults,
        row("x-cablesim.iec60287.losses.armour", 5, B, "operating"),
        row("x-cablesim.iec60287.losses.armour", 7, A, "rating"),
        row("losses.total", 99, B, "operating"),
        row("losses.total", 88, A, "rating"),
      ],
    },
    A,
  ).losses;

  assert.equal(withoutB.available, true);
  assert.equal(withBArmourAndOtherCase.available, true);
  if (withoutB.available && withBArmourAndOtherCase.available) {
    assert.equal(withoutB.subtotal, 13);
    assert.equal(withoutB.total, 13);
    assert.equal(withoutB.complete, false);
    assert.equal(withoutB.totalLabel, "已知分项小计");
    assert.equal(withoutB.items.at(-1)?.value, null);

    assert.equal(withBArmourAndOtherCase.subtotal, 13);
    assert.equal(withBArmourAndOtherCase.total, 13);
    assert.equal(withBArmourAndOtherCase.complete, false);
    assert.equal(withBArmourAndOtherCase.totalLabel, "已知分项小计");
    assert.equal(withBArmourAndOtherCase.items.at(-1)?.value, null);
  }

  // KPI Card 4 shows "已知分项小计" when losses.total is absent and armour is missing
  const partialSummary = deriveStudyConclusion({
    run: {},
    selectedCase: {
      case_id: "base",
      status: "succeeded",
      results: [
        ...baseResults,
        row("x-cablesim.iec60287.losses.armour", 5, B, "operating"),
      ],
    },
  });
  const partialLossCard = partialSummary.kpiCards.find((c) => c.id === "total_loss");
  assert.equal(partialLossCard?.label, "已知分项小计");
  assert.equal(partialLossCard?.value, 13);
  assert.equal(partialLossCard?.sourceLabel, "由保存分项合计");

  // When same-entity, same-case losses.total is saved, prioritize losses.total
  const withSavedTotal = deriveStudyConclusion({
    run: {},
    selectedCase: {
      case_id: "base",
      status: "succeeded",
      results: [...baseResults, row("losses.total", 16.5, A, "operating")],
    },
  });
  const savedTotalCard = withSavedTotal.kpiCards.find((c) => c.id === "total_loss");
  assert.equal(savedTotalCard?.label, "总损耗");
  assert.equal(savedTotalCard?.value, 16.5);
  assert.equal(savedTotalCard?.sourceLabel, undefined);
  assert.equal(
    withSavedTotal.breakdowns.losses.available && withSavedTotal.breakdowns.losses.total,
    16.5,
  );
});

// Blocking #3: T4 scalar trefoil vs group model self-resistance + T2 missing stays "未输出" and not Σ
test("阻断 3：按轨迹类型解释 T4，标量品字形不谎报单根外部热阻，T2 缺失保留未输出且不标 Σ", () => {
  // 3a. Scalar trefoil path writes last.t4_k_m_w (1.351) to both thermal_resistance.external and rating_components.t4_k_m_w
  const scalarTrefoilCase = {
    results: [
      { key: "thermal_resistance.insulation", entity: "cable/c1-A", status: "available", case: "rating", value: 0.835 },
      { key: "thermal_resistance.oversheath", entity: "cable/c1-A", status: "available", case: "rating", value: 0.16 },
      { key: "thermal_resistance.external", entity: "cable/c1-A", status: "available", case: "rating", value: 1.351 },
      { key: "losses.conductor", entity: "cable/c1-A", status: "available", case: "rating", value: 10.79 },
      { key: "losses.sheath", entity: "cable/c1-A", status: "available", case: "rating", value: 9.66 },
      { key: "losses.dielectric", entity: "cable/c1-A", status: "available", case: "rating", value: 0.28 },
      { key: "losses.total", entity: "cable/c1-A", status: "available", case: "rating", value: 20.73 },
    ],
    artifacts: {
      "x-cablesim.iec60287-trace": {
        method: "cablesim.iec60287.single-core-trefoil-buried",
        history: [{ index: 1, t4_k_m_w: 1.351 }],
        rating_components: {
          t1_k_m_w: 0.835,
          t2_k_m_w: 0,
          t3_k_m_w: 0.16,
          t4_k_m_w: 1.351,
          lambda2: 0,
        },
      },
    },
  };
  const scalarOut = extractResultBreakdowns(scalarTrefoilCase, "cable/c1-A");
  assert.equal(scalarOut.thermal.available, true);
  if (scalarOut.thermal.available) {
    assert.equal(scalarOut.thermal.complete, true);
    assert.equal(scalarOut.thermal.totalLabel, "Σ");
    const t4Seg = scalarOut.thermal.segments.find((s) => s.id === "t4");
    assert.equal(t4Seg?.value, 1.351);
    assert.equal(t4Seg?.singleCableValue, null);
    assert.doesNotMatch(t4Seg?.note ?? "", /单根外部/);
  }

  // 3b. Group model explicitly outputs t4_self_soil_k_m_w (0.627) alongside rating_components.t4_k_m_w (1.88)
  const groupMutualCase = {
    results: [
      { key: "thermal_resistance.insulation", entity: "cable/c1-A", status: "available", case: "operating", value: 0.214 },
      { key: "thermal_resistance.oversheath", entity: "cable/c1-A", status: "available", case: "operating", value: 0.163 },
      { key: "thermal_resistance.external", entity: "cable/c1-A", status: "available", case: "operating", value: 0.627 },
      { key: "losses.conductor", entity: "cable/c1-A", status: "available", case: "operating", value: 10.62 },
      { key: "losses.sheath", entity: "cable/c1-A", status: "available", case: "operating", value: 0.78 },
      { key: "losses.dielectric", entity: "cable/c1-A", status: "available", case: "operating", value: 0.02 },
    ],
    artifacts: {
      "x-cablesim.iec60287-trace": {
        schema: "cablesim.iec60287.group-trace/1",
        operating: {
          cable_states: [
            {
              entity: "cable/c1-A",
              t4_self_soil_k_m_w: 0.627,
              t4_air_gap_k_m_w: 0,
              t4_wall_k_m_w: 0,
            },
          ],
        },
        circuit_ratings: [
          {
            entity: "circuit/c1",
            ampacity_a: 612,
            cable_states: [
              {
                entity: "cable/c1-A",
                t4_self_soil_k_m_w: 0.627,
                t4_air_gap_k_m_w: 0,
                t4_wall_k_m_w: 0,
              },
            ],
          },
        ],
        rating_components: {
          t1_k_m_w: 0.214,
          t2_k_m_w: 0,
          t3_k_m_w: 0.163,
          t4_k_m_w: 1.88,
          lambda2: 0,
        },
      },
    },
  };
  const groupOut = extractResultBreakdowns(groupMutualCase, "cable/c1-A");
  assert.equal(groupOut.thermal.available, true);
  if (groupOut.thermal.available) {
    const t4Seg = groupOut.thermal.segments.find((s) => s.id === "t4");
    assert.equal(t4Seg?.value, 1.88);
    assert.equal(t4Seg?.singleCableValue, 0.627);
    assert.ok(t4Seg?.note?.includes("1.880") && t4Seg?.note?.includes("0.627"));
    assert.ok(Math.abs(groupOut.thermal.total - (0.214 + 0 + 0.163 + 1.88)) < 1e-9);
  }

  // 3c. T2 missing (null): stays null with no invented "无内衬层" note, and thermal breakdown marks "已知分项小计" instead of Σ
  const missingT2Case = {
    results: [
      { key: "thermal_resistance.insulation", entity: "cable/c1-A", status: "available", case: "operating", value: 0.42 },
      { key: "thermal_resistance.oversheath", entity: "cable/c1-A", status: "available", case: "operating", value: 0.08 },
      { key: "thermal_resistance.external", entity: "cable/c1-A", status: "available", case: "operating", value: 1.15 },
    ],
    artifacts: {},
  };
  const missingT2 = extractResultBreakdowns(missingT2Case, "cable/c1-A");
  assert.equal(missingT2.thermal.available, true);
  if (missingT2.thermal.available) {
    assert.equal(missingT2.thermal.complete, false);
    assert.equal(missingT2.thermal.totalLabel, "已知分项小计");
    const t2Seg = missingT2.thermal.segments.find((s) => s.id === "t2");
    assert.equal(t2Seg?.value, null);
    assert.equal(t2Seg?.note, undefined);
  }

  // Incomplete T1..T4 still refuses charting and lists missing items
  const partialCase = {
    results: [{ key: "thermal_resistance.insulation", entity: "cable/c1-B", status: "available", value: 0.42 }],
    artifacts: {},
  };
  const incomplete = extractResultBreakdowns(partialCase, "cable/c1-B");
  assert.equal(incomplete.thermal.available, false);
  if (!incomplete.thermal.available) {
    assert.deepEqual(incomplete.thermal.missing, ["T3 外护套热阻", "T4 外部热阻"]);
  }
});

// Blocking #4: KaTeX scalar corrugated sheath substitutes saved dielectric_rise_k directly
test("IEC 60287 计算过程只读取保存分项，缺项返回 null", () => {
  const steps = extractIec60287CalculationSteps({
    artifacts: {
      "x-cablesim.iec60287-trace": {
        rating_components: {
          ampacity_a: 801.1,
          temperature_headroom_k: 65,
          ac_resistance_ohm_m: 0.00007,
          dielectric_loss_w_m: 0.14,
          lambda1: 0.08,
          t1_k_m_w: 0.4,
        },
      },
    },
  });
  assert.ok(steps);
  assert.equal(steps.ampacityA, 801.1);
  assert.equal(steps.temperatureHeadroomK, 65);
  assert.equal(steps.lambda2, null);
  assert.equal(steps.t2, null);
  assert.equal(extractIec60287CalculationSteps({ artifacts: {} }), null);
  assert.equal(
    extractIec60287CalculationSteps({
      artifacts: { "x-cablesim.iec60287-trace": {} },
    })?.ampacityA,
    null,
  );
});

test("IEC 60287 θamb 读取保存输入快照并保留来源，不从温差反推", () => {
  const caseRow = {
    case_id: "case-0",
    artifacts: {
      "x-cablesim.iec60287-trace": {
        rating_components: {
          temperature_c: 90,
          temperature_headroom_k: 65,
        },
      },
    },
  };
  const steps = extractIec60287CalculationSteps(caseRow, {
    cases: [
      {
        case_id: "case-0",
        input: { sections: [{ medium: { surface_temperature: 298.15 } }] },
      },
    ],
  });
  assert.equal(steps?.ambientTemperatureC, 25);
  assert.equal(
    steps?.ambientTemperatureSource,
    "保存工况输入快照：地表温度",
  );
  assert.equal(steps?.temperatureHeadroomK, 65);
  assert.equal(
    extractIec60287CalculationSteps(caseRow)?.ambientTemperatureC,
    null,
  );
});

test("实时预览保留 preview case 的 headline，保存运行仍按实际 case id 筛选", () => {
  const headlines = [
    { key: "ampacity", display_value: 779.36, case_id: "preview" },
    { key: "conductor_temperature", display_value: 37.63, case_id: "preview" },
    { key: "ampacity", display_value: 801.1, case_id: "case-0" },
  ];
  assert.deepEqual(
    filterStudyPreviewHeadlines(headlines, ["preview"]).map((row) => row.case_id),
    ["preview", "preview"],
  );
  assert.deepEqual(
    filterStudyPreviewHeadlines(headlines, ["case-0"]).map((row) => row.case_id),
    ["case-0"],
  );
});

test("标准核对行标题不会重复显示分组作用域", () => {
  assert.equal(
    stripScopePrefix("芯 1 · 绝缘标称厚度", "芯 1"),
    "绝缘标称厚度",
  );
  assert.equal(
    stripScopePrefix("芯 1 · 芯 1 · 绝缘标称厚度", "芯 1"),
    "绝缘标称厚度",
  );
  assert.equal(stripScopePrefix("绝缘标称厚度", "芯 1"), "绝缘标称厚度");
});

test("阻断 4：KaTeX 直接代入已保存 dielectric_rise_k，不在皱纹护套标量路径展开不成立的 0.5·T1 等式", () => {
  // 4a. Confirmed basic path: dielectric_rise_k matches Wd * (0.5 * T1 + T2 + T3 + T4)
  const basicRise = 0.81 * (0.5 * 0.412 + 0 + 0.089 + 1.245);
  const withBasicComponents = buildIec60287Formula({
    artifacts: {
      "x-cablesim.iec60287-trace": {
        rating_components: {
          ampacity_a: 648.2,
          temperature_headroom_k: 65,
          dielectric_rise_k: basicRise,
          dielectric_loss_w_m: 0.81,
          ac_resistance_ohm_m: 7.84e-5,
          lambda1: 0.142,
          lambda2: 0,
          t1_k_m_w: 0.412,
          t2_k_m_w: 0,
          t3_k_m_w: 0.089,
          t4_k_m_w: 1.245,
        },
      },
    },
  });
  assert.ok(withBasicComponents.symbolicLatex.includes("\\Delta\\theta"));
  assert.ok(withBasicComponents.substitutionLatex?.includes("0.5\\,T_1"));
  assert.ok(withBasicComponents.substitutionLatex?.includes("0.5 \\times 0.412"));
  assert.ok(withBasicComponents.substitutionLatex?.includes("648.2"));
  assert.ok(withBasicComponents.substitutionAccessibleText?.includes("Δθ − Wd × [0.5 × T1"));

  // 4b. Scalar corrugated sheath WITHOUT trace.corrugated_sheaths array:
  // buffer resistance makes dielectric_rise_k (0.608) > Wd * (0.5*T1 + T3 + T4) (0.540).
  // Must substitute 0.608 directly AND use Δθ − Δθd in the symbolic numerator & accessible text so left-hand side equals right-hand side!
  const den = 3.188e-5 * (0.835 + (1 + 0.834) * (0.16 + 1.351));
  const solvedI = Math.sqrt((65 - 0.608) / den);
  const scalarCorrugated = buildIec60287Formula({
    artifacts: {
      "x-cablesim.iec60287-trace": {
        method: "cablesim.iec60287.single-core-trefoil-buried",
        rating_components: {
          ampacity_a: Number(solvedI.toFixed(1)),
          temperature_headroom_k: 65,
          dielectric_rise_k: 0.608,
          dielectric_loss_w_m: 0.28,
          ac_resistance_ohm_m: 3.188e-5,
          lambda1: 0.834,
          lambda2: 0,
          t1_k_m_w: 0.835,
          t2_k_m_w: 0,
          t3_k_m_w: 0.16,
          t4_k_m_w: 1.351,
        },
      },
    },
  });
  assert.ok(scalarCorrugated.symbolicLatex.includes("0.5\\,T_1"), "标准符号式区保留 IEC 基础展开式");
  assert.ok(scalarCorrugated.substitutionLatex?.includes("\\Delta\\theta - \\Delta\\theta_{\\mathrm{d}}"));
  assert.ok(!scalarCorrugated.substitutionLatex?.includes("0.5\\,T_1"));
  assert.ok(scalarCorrugated.substitutionLatex?.includes("65.0 - 0.608"));
  assert.ok(!scalarCorrugated.substitutionLatex?.includes("0.5 \\times 0.835"));
  assert.ok(scalarCorrugated.substitutionAccessibleText?.includes("Δθ − Δθd"));
  assert.ok(!scalarCorrugated.substitutionAccessibleText?.includes("0.5 × T1"));

  // 4c. Missing headroom or inconsistent equation without dielectric_rise_k refuses substitution
  const missingHeadroom = buildIec60287Formula({
    artifacts: {
      "x-cablesim.iec60287-trace": {
        rating_components: {
          ampacity_a: 648.2,
          dielectric_loss_w_m: 0.81,
          ac_resistance_ohm_m: 7.84e-5,
          lambda1: 0.142,
          lambda2: 0,
          t1_k_m_w: 0.412,
          t2_k_m_w: 0,
          t3_k_m_w: 0.089,
          t4_k_m_w: 1.245,
        },
      },
    },
  });
  assert.equal(missingHeadroom.substitutionLatex, null);
  assert.deepEqual(missingHeadroom.missingTerms, ["Δθ（允许温升）"]);
});

// Blocking #5: uPlot preserves missing x coordinates and masks explicitly failed numeric points
test("阻断 5：uPlot 保留所有有限横坐标空点断点，且先处理失败状态再校验数值", () => {
  // 5a. Plain missing point without reason (e.g. reproduction page): (1,10), (2,null), (3,20)
  const withPlainGap = prepareUplotSeries(
    [
      {
        id: "s",
        label: "s",
        points: [
          { x: 1, y: 10 },
          { x: 2, y: null },
          { x: 3, y: 20 },
        ],
      },
    ],
    "ampacity",
    "A",
  );
  assert.deepEqual(withPlainGap.xs, [1, 2, 3]);
  assert.deepEqual(withPlainGap.seriesValues, [[10, null, 20]]);
  assert.equal(withPlainGap.hasFailedPoints, false);
  assert.ok(withPlainGap.yLow >= 0 && withPlainGap.yHigh >= 20);

  // 5b. Explicit failed point carrying a numeric y: { x: 1, y: 42, failed: true, reason: '...' }
  const withExplicitFailure = prepareUplotSeries(
    [
      {
        id: "saved",
        label: "保存结果",
        points: [
          { x: 1, y: 42, failed: true, reason: "管内温度超出经验式范围" },
          { x: 2, y: 530 },
          { x: 3, y: 610 },
        ],
      },
    ],
    "ampacity",
    "A",
  );
  assert.equal(withExplicitFailure.hasFailedPoints, true);
  assert.deepEqual(withExplicitFailure.xs, [1, 2, 3]);
  assert.deepEqual(withExplicitFailure.seriesValues[0], [null, 530, 610]);
  assert.equal(withExplicitFailure.seriesMeta[0][0]?.failed, true);
  assert.equal(withExplicitFailure.seriesMeta[0][0]?.reason, "管内温度超出经验式范围");
  // Failed y=42 must NOT pull yLow down into the 0..42 range
  assert.ok(withExplicitFailure.yLow >= 500);
});

// Blocking #6: Section thermal legend distinguishes per-core values, cable-level aggregates, and field-only range
test("阻断 6：断面温度色标按逐芯实际值判定，区分电缆级聚合温度与温度场范围", () => {
  // 6a. Single three-core cable with ONLY cable-level aggregate temperature (no coreId)
  const threeCoreAggregate = describeThermalReference(
    {
      minimum: 78.4,
      maximum: 78.4,
      triangles: [],
      values: [],
      conductors: [{ id: "cable/c1", value: 78.4, label: "回路 1 · 三芯 · 导体" }],
    },
    [{ id: "cable/c1", label: "三芯", phase: "L1L2L3" }],
  );
  assert.deepEqual(threeCoreAggregate, {
    mode: "uniform",
    uniformText: "电缆导体温度 78.4 °C",
  });

  // 6b. Three-core cable with 3 actual per-core values in thermal.conductors
  const threeCorePerCore = describeThermalReference(
    {
      minimum: 78.4,
      maximum: 78.4,
      triangles: [],
      values: [],
      conductors: [
        { id: "cable/c1", coreId: "core/1", value: 78.4 },
        { id: "cable/c1", coreId: "core/2", value: 78.4 },
        { id: "cable/c1", coreId: "core/3", value: 78.4 },
      ],
    },
    [{ id: "cable/c1", label: "三芯", phase: "L1L2L3" }],
  );
  assert.deepEqual(threeCorePerCore, {
    mode: "uniform",
    uniformText: "三相导体均为 78.4 °C",
  });

  // 6c. Temperature-field-only data (no conductor temperatures)
  const fieldRange = describeThermalReference({
    minimum: 20,
    maximum: 72.5,
    triangles: [[0, 1, 2]],
    values: [20, 45, 72.5],
    conductors: [],
  });
  assert.equal(fieldRange.mode, "ramp");
  if (fieldRange.mode === "ramp") {
    assert.equal(fieldRange.caption, "温度场范围 / °C");
    assert.equal(fieldRange.minText, "20.0");
    assert.equal(fieldRange.maxText, "72.5");
  }
  const uniformFieldOnly = describeThermalReference({
    minimum: 20,
    maximum: 20,
    triangles: [[0, 1, 2]],
    values: [20, 20, 20],
    conductors: [],
  });
  assert.deepEqual(uniformFieldOnly, {
    mode: "uniform",
    uniformText: "温度场范围 20.0 °C",
  });

  // 6d. Distinct conductor values that format to the same 1-decimal string must NOT claim isothermal equality
  const nearEqualConductors = describeThermalReference(
    {
      minimum: 89.96,
      maximum: 90.04,
      triangles: [],
      values: [],
      conductors: [
        { id: "cable/c1-A", value: 89.96 },
        { id: "cable/c1-B", value: 90.04 },
        { id: "cable/c1-C", value: 89.96 },
      ],
    },
    [
      { id: "cable/c1-A", label: "A", phase: "A" },
      { id: "cable/c1-B", label: "B", phase: "B" },
      { id: "cable/c1-C", label: "C", phase: "C" },
    ],
  );
  assert.equal(nearEqualConductors.mode, "ramp");
  if (nearEqualConductors.mode === "ramp") {
    assert.equal(nearEqualConductors.minText, "89.96");
    assert.equal(nearEqualConductors.maxText, "90.04");
  }
});

// Blocking #7: Grid keyboard row activation (avoiding checkbox keys) & accessible MathML formula output
test("阻断 7：表格支持 Enter/空格键盘激活行并避开复选框按键，公式输出可访问 MathML", () => {
  const plainCellTarget = { tagName: "DIV", closest: () => null, getAttribute: () => "gridcell" };
  const checkboxTarget = {
    tagName: "INPUT",
    closest: (sel) => (sel.includes("input") ? {} : null),
    getAttribute: () => null,
  };
  const roleCheckboxTarget = {
    tagName: "SPAN",
    closest: (sel) => (sel.includes('[role="checkbox"]') ? {} : null),
    getAttribute: (attr) => (attr === "role" ? "checkbox" : null),
  };

  assert.equal(shouldActivateGridRowOnKey({ key: "Enter", target: plainCellTarget }), true);
  assert.equal(shouldActivateGridRowOnKey({ key: " ", target: plainCellTarget }), true);
  assert.equal(shouldActivateGridRowOnKey({ key: "ArrowDown", target: plainCellTarget }), false);
  assert.equal(shouldActivateGridRowOnKey({ key: " ", target: checkboxTarget }), false);
  assert.equal(shouldActivateGridRowOnKey({ key: "Enter", target: checkboxTarget }), false);
  assert.equal(shouldActivateGridRowOnKey({ key: " ", target: roleCheckboxTarget }), false);
  assert.equal(shouldActivateGridRowOnKey({ key: " ", target: plainCellTarget }, true), false);

  const formulaComponentSource = fs.readFileSync(
    path.join(frontendRoot, "src/components/iec-ampacity-formula.tsx"),
    "utf8",
  );
  assert.match(formulaComponentSource, /output:\s*['"]htmlAndMathml['"]/);
  assert.doesNotMatch(formulaComponentSource, /aria-hidden="true"\s+dangerouslySetInnerHTML/);

  const formula = buildIec60287Formula({
    artifacts: {
      "x-cablesim.iec60287-trace": {
        rating_components: {
          ampacity_a: 648.2,
          temperature_headroom_k: 65,
          dielectric_rise_k: 0.81 * (0.5 * 0.412 + 0.089 + 1.245),
          dielectric_loss_w_m: 0.81,
          ac_resistance_ohm_m: 7.84e-5,
          lambda1: 0.142,
          lambda2: 0,
          t1_k_m_w: 0.412,
          t2_k_m_w: 0,
          t3_k_m_w: 0.089,
          t4_k_m_w: 1.245,
        },
      },
    },
  });
  assert.ok(formula.substitutionLatex);
  assert.ok(formula.substitutionAccessibleText?.includes("648.2 A"));
  const renderedHtml = katex.renderToString(formula.substitutionLatex, {
    displayMode: true,
    output: "htmlAndMathml",
    throwOnError: false,
    strict: "ignore",
  });
  assert.match(renderedHtml, /<math\b/);
  assert.match(renderedHtml, /<mn>648\.2<\/mn>/);
});

// Blocking #8: Grid accessible name, row DOM IDs, filter separation, and E2E locator migration
test("阻断 8：EngineeringGrid 给实际 grid 设置可访问名称与行标识，验收脚本不再查询已迁移旧表格", () => {
  assert.equal(gridRowDomId("运行", "run-123"), "row-运行-run-123");
  assert.equal(gridRowDomId("载流量表", "c1"), "row-载流量表-c1");
  assert.equal(
    resolveGridFilterKind({ numeric: true, sortValue: () => 1 }),
    "agNumberColumnFilter",
  );
  assert.equal(
    resolveGridFilterKind({ numeric: true, filterType: "text", sortValue: () => "2026-12-07" }),
    "agTextColumnFilter",
  );
  assert.equal(resolveGridFilterKind({ filter: false }), false);

  const gridSource = fs.readFileSync(
    path.join(frontendRoot, "src/components/engineering-grid.tsx"),
    "utf8",
  );
  assert.match(gridSource, /setGridAriaProperty\(\s*['"]label['"]\s*,\s*label\s*\)/);
  assert.match(gridSource, /onCellKeyDown=\{handleCellKeyDown\}/);
  assert.doesNotMatch(gridSource, /role="region"/);

  const workbenchTypesSource = fs.readFileSync(
    path.join(frontendRoot, "scripts/verify-workbench-types.mjs"),
    "utf8",
  );
  assert.match(workbenchTypesSource, /getByRole\(\s*['"]grid['"]\s*,\s*\{\s*name:\s*['"]载流量表['"]/);
  assert.match(workbenchTypesSource, /getByRole\(\s*['"]grid['"]\s*,\s*\{\s*name:\s*['"]运行['"]/);
  assert.doesNotMatch(workbenchTypesSource, /getByRole\(\s*['"]table['"]\s*,\s*\{\s*name:\s*['"]载流量表['"]/);
  assert.doesNotMatch(workbenchTypesSource, /getByRole\(\s*['"]table['"]\s*,\s*\{\s*name:\s*['"]运行['"]/);
});

// Round 2 Pre-Review Counterexamples (wp8-review2.out #1 - #7)
test("预审反例 1：多回路默认按保存的 target_circuit_id 定位，且工作台顶部结论与明细共享工况与回路选择", () => {
  const twoCircuitCase = {
    case_id: "base",
    status: "succeeded",
    results: [
      { key: "ampacity", entity: "circuit/c1", case: "rating", status: "available", value: 600, unit: "A" },
      { key: "ampacity", entity: "circuit/c2", case: "rating", status: "available", value: 600, unit: "A" },
      { key: "conductor_temperature", entity: "cable/c1-A", case: "operating", status: "available", value: 333.15, unit: "K" },
      { key: "conductor_temperature", entity: "cable/c2-A", case: "operating", status: "available", value: 353.15, unit: "K" },
    ],
    artifacts: {
      "x-cablesim.iec60287-trace": {
        schema: "cablesim.iec60287.group-trace/1",
        operating: {
          cable_states: [
            { entity: "cable/c1-A", circuit: "circuit/c1", current_a: 300, conductor_temperature_c: 60 },
            { entity: "cable/c2-A", circuit: "circuit/c2", current_a: 500, conductor_temperature_c: 80 },
          ],
        },
        circuit_ratings: [
          { entity: "circuit/c1", ampacity_a: 600, limiting_cable: "cable/c1-A" },
          { entity: "circuit/c2", ampacity_a: 600, limiting_cable: "cable/c2-A" },
        ],
        goal_checks: [
          {
            id: "research.current/circuit/c1",
            entity: "circuit/c1",
            key: "ampacity",
            condition: "rating",
            actual: 600,
            target: 300,
            verdict: "satisfied",
            source: "保存负荷（不平衡时为最大相电流）",
          },
          {
            id: "research.current/circuit/c2",
            entity: "circuit/c2",
            key: "ampacity",
            condition: "rating",
            actual: 600,
            target: 700,
            verdict: "not_satisfied",
            source: "研究目标电流",
          },
        ],
      },
    },
  };

  // Default entry (empty chosenCircuit) locates circuit/c2 via saved target_circuit_id
  const fromSnapshotTarget = deriveStudyConclusion({
    run: {
      snapshot: {
        definition: { parameters: { target_circuit_id: "circuit/c2", target_current_a: 700 } },
      },
    },
    selectedCase: twoCircuitCase,
  });
  assert.equal(fromSnapshotTarget.selectedCircuitId, "circuit/c2");
  assert.equal(fromSnapshotTarget.loadRatioPct, 83);
  assert.equal(fromSnapshotTarget.kpiCards[0].alertText, "未达研究目标");

  // Switching explicitly to circuit/c1 updates conclusion to 50% with no target alert
  const switchedToC1 = deriveStudyConclusion({
    run: {
      snapshot: {
        definition: { parameters: { target_circuit_id: "circuit/c2", target_current_a: 700 } },
      },
    },
    selectedCase: twoCircuitCase,
    chosenCircuit: "circuit/c1",
  });
  assert.equal(switchedToC1.selectedCircuitId, "circuit/c1");
  assert.equal(switchedToC1.loadRatioPct, 50);
  assert.equal(switchedToC1.kpiCards[0].alertText, undefined);

  // 工况由 WP5 的路由状态控制，回路由工作区共享。
  const workspaceSource = fs.readFileSync(
    path.join(frontendRoot, "src/pages/study-workspace.tsx"),
    "utf8",
  );
  const views = workspaceSource.match(/<StudyResults\b[^>]*\/>/g) ?? [];
  for (const part of ["conclusion", "details"]) {
    const view = views.find((source) => source.includes(`part="${part}"`));
    assert.ok(view, `缺少 StudyResults ${part}`);
    assert.match(view, /\brun=\{run\}/);
    assert.match(view, /\bcaseId=\{activeRun\.caseId\}/);
    assert.match(view, /\bonCaseChange=\{selectCase\}/);
    assert.match(view, /\bchosenCircuit=\{activeResultCircuit\}/);
    assert.match(view, /\bonCircuitChange=\{handleResultCircuitChange\}/);
  }
});

test("预审反例 2：同时额定限制电缆用于允许电流说明，温度和裕量取所选回路运行结果", () => {
  const out = deriveStudyConclusion({
    run: {},
    selectedCase: {
      case_id: "base",
      status: "succeeded",
      results: [
        { key: "ampacity", entity: "circuit/c1", case: "rating", status: "unavailable", value: null, unit: "A" },
        { key: "ampacity", entity: "circuit/c1", case: "rating-simultaneous", status: "available", value: 580, unit: "A" },
        { key: "conductor_temperature", entity: "cable/A", case: "operating", status: "available", value: 343.15, unit: "K" },
        { key: "conductor_temperature", entity: "cable/B", case: "operating", status: "available", value: 371.15, unit: "K" },
      ],
      artifacts: {
        "x-cablesim.iec60287-trace": {
          schema: "cablesim.iec60287.group-trace/1",
          operating: {
            cable_states: [
              { entity: "cable/A", circuit: "circuit/c1", current_a: 420, conductor_temperature_c: 70 },
              { entity: "cable/B", circuit: "circuit/c2", current_a: 610, conductor_temperature_c: 98 },
            ],
          },
          simultaneous_rating: {
            ampacity_a: 580,
            limiting_cable: "cable/A",
          },
          goal_checks: [
            {
              id: "research.temperature/cable/A",
              entity: "cable/A",
              key: "conductor_temperature",
              condition: "operating",
              actual: 343.15,
              target: 363.15,
              margin: 20,
              verdict: "satisfied",
            },
            {
              id: "research.temperature/cable/B",
              entity: "cable/B",
              key: "conductor_temperature",
              condition: "operating",
              actual: 371.15,
              target: 363.15,
              margin: -8,
              verdict: "not_satisfied",
            },
          ],
        },
      },
    },
  });

  assert.equal(out.usingSimultaneous, true);
  assert.equal(out.limitingCable, "cable/A");
  // Card 1 subtitle still credits Cable A as the simultaneous rating limiter
  assert.match(out.kpiCards[0].sublabel ?? "", /A/);
  const tempCard = out.kpiCards.find((c) => c.id === "conductor_temperature");
  assert.equal(tempCard?.value, 343.15);
  const marginCard = out.kpiCards.find((c) => c.id === "temperature_margin");
  assert.equal(marginCard?.value, 20);
  assert.equal(out.tempOverLimit, false);
  assert.doesNotMatch(out.kpiCards[0].alertText ?? "", /温度超限/);
});

test("预审反例 3：运行损耗不借用额定轨迹的 lambda2=0，且仅保存 losses.total 时总损耗卡不漏值", () => {
  const caseWithRatingLambdaZero = {
    case_id: "base",
    status: "succeeded",
    results: [
      { key: "losses.conductor", entity: "cable/A", case: "operating", status: "available", value: 10, unit: "W/m" },
      { key: "losses.sheath", entity: "cable/A", case: "operating", status: "available", value: 2, unit: "W/m" },
      { key: "losses.dielectric", entity: "cable/A", case: "operating", status: "available", value: 1, unit: "W/m" },
    ],
    artifacts: {
      "x-cablesim.iec60287-trace": {
        schema: "cablesim.iec60287.group-trace/1",
        operating: { cable_states: [{ entity: "cable/A" }] },
        circuit_ratings: [
          {
            entity: "circuit/c1",
            cable_states: [{ entity: "cable/A", lambda2: 0 }],
          },
        ],
        simultaneous_rating: {
          cable_states: [{ entity: "cable/A", lambda2: 0 }],
        },
        rating_components: {
          lambda2: 0,
        },
      },
    },
  };
  const breakdown = extractResultBreakdowns(caseWithRatingLambdaZero, "cable/A").losses;
  assert.equal(breakdown.available, true);
  if (breakdown.available) {
    assert.equal(breakdown.caseName, "operating");
    assert.equal(breakdown.complete, false);
    assert.equal(breakdown.totalLabel, "已知分项小计");
    assert.equal(breakdown.subtotal, 13);
    assert.equal(breakdown.items.find((i) => i.id === "armour")?.value, null);
  }
  const summaryFromPartial = deriveStudyConclusion({
    run: {},
    selectedCase: caseWithRatingLambdaZero,
  });
  const partialCard = summaryFromPartial.kpiCards.find((c) => c.id === "total_loss");
  assert.equal(partialCard?.label, "已知分项小计");
  assert.equal(partialCard?.value, 13);

  // Only losses.total = 17 W/m saved (no sub-items, no conductor temperatures, no trace)
  const onlyTotalSaved = deriveStudyConclusion({
    run: {},
    selectedCase: {
      case_id: "base",
      status: "succeeded",
      results: [
        { key: "losses.total", entity: "cable/A", case: "operating", status: "available", value: 17, unit: "W/m" },
      ],
    },
  });
  const totalOnlyCard = onlyTotalSaved.kpiCards.find((c) => c.id === "total_loss");
  assert.equal(totalOnlyCard?.label, "总损耗");
  assert.equal(totalOnlyCard?.value, 17);
  assert.equal(totalOnlyCard?.unit, "W/m");
});

test("预审反例 4：组模型按 thermalCase 查找轨迹状态，额定轨迹自热阻不覆盖运行已保存 T4", () => {
  const out = extractResultBreakdowns(
    {
      results: [
        { key: "thermal_resistance.insulation", entity: "cable/A", case: "operating", status: "available", value: 0.25 },
        { key: "thermal_resistance.oversheath", entity: "cable/A", case: "operating", status: "available", value: 0.15 },
        { key: "thermal_resistance.external", entity: "cable/A", case: "operating", status: "available", value: 0.8 },
      ],
      artifacts: {
        "x-cablesim.iec60287-trace": {
          schema: "cablesim.iec60287.group-trace/1",
          operating: { cable_states: [] },
          circuit_ratings: [
            {
              entity: "circuit/c1",
              cable_states: [{ entity: "cable/A", t4_self_soil_k_m_w: 1.2 }],
            },
          ],
        },
      },
    },
    "cable/A",
  );

  assert.equal(out.thermal.available, true);
  if (out.thermal.available) {
    assert.equal(out.thermal.caseName, "operating");
    assert.equal(out.thermal.basis, "运行工况");
    const t4 = out.thermal.segments.find((s) => s.id === "t4");
    assert.equal(t4?.value, 0.8);
    assert.notEqual(t4?.value, 1.2);
  }
});

test("预审反例 5：仅温度场且 FEM 色标扩展到导体温限时，场范围取节点实值，扩展上下界仅标注色标", () => {
  const extendedFemField = describeThermalReference({
    minimum: 20,
    maximum: 90,
    triangles: [[0, 1, 2]],
    values: [20, 30, 40],
    conductors: [],
  });
  assert.equal(extendedFemField.mode, "ramp");
  if (extendedFemField.mode === "ramp") {
    assert.equal(extendedFemField.scaleExtended, true);
    assert.equal(extendedFemField.fieldRangeText, "温度场范围 20.0–40.0 °C");
    assert.equal(extendedFemField.fieldMinText, "20.0");
    assert.equal(extendedFemField.fieldMaxText, "40.0");
    assert.equal(extendedFemField.caption, "色标 / °C");
    assert.equal(extendedFemField.minText, "20.0");
    assert.equal(extendedFemField.maxText, "90.0");
  }
});

test("预审反例 6 与 7：模拟 AG Grid 先处理空格再派发 cellKeyDown 的真实顺序，并验证 uPlot 对比度脚本", () => {
  const plainCellGui = { tagName: "DIV", closest: () => null, getAttribute: () => "gridcell" };
  const checkboxInput = {
    tagName: "INPUT",
    closest: (sel) => (sel.includes("input") ? {} : null),
    getAttribute: () => null,
  };

  function simulateAgGridProcessCellKeyDown({ key, target, colId = "quantity", cellContainsCheckbox = false }) {
    const event = {
      key,
      target,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
    };
    const suppressed = shouldSuppressGridCellKeyboardEvent({
      event,
      editing: false,
      colId,
      cellContainsCheckbox,
    });
    // AG Grid processCellKeyboardEvent: when not suppressed and target === cellGui on Space, calls preventDefault()
    if (!suppressed && event.key === " " && event.target === plainCellGui) {
      event.preventDefault();
    }
    // AG Grid then dispatches cellKeyDown
    const standaloneCheckbox = cellContainsCheckbox && (colId === "compare" || colId === "chosen");
    const activated = shouldActivateGridRowOnKey(event, standaloneCheckbox);
    if (activated) {
      event.preventDefault();
    }
    return { suppressed, activated, defaultPrevented: event.defaultPrevented };
  }

  // Plain cell Space: suppressed before AG Grid swallows it -> row activates!
  const plainSpace = simulateAgGridProcessCellKeyDown({ key: " ", target: plainCellGui });
  assert.equal(plainSpace.suppressed, true);
  assert.equal(plainSpace.activated, true);
  assert.equal(plainSpace.defaultPrevented, true);

  // Focused checkbox Space: NOT suppressed, NOT prevented, row NOT activated -> native checkbox toggles!
  const checkboxSpace = simulateAgGridProcessCellKeyDown({
    key: " ",
    target: checkboxInput,
    colId: "compare",
    cellContainsCheckbox: true,
  });
  assert.equal(checkboxSpace.suppressed, false);
  assert.equal(checkboxSpace.activated, false);
  assert.equal(checkboxSpace.defaultPrevented, false);

  // Checkbox column wrapper cell Space: does NOT activate row
  const checkboxWrapperSpace = simulateAgGridProcessCellKeyDown({
    key: " ",
    target: plainCellGui,
    colId: "compare",
    cellContainsCheckbox: true,
  });
  assert.equal(checkboxWrapperSpace.activated, false);

  // Plain cell nested inside an outer <details class="study-detail-group"> container MUST still activate on Space!
  const outerDetails = { tagName: "DETAILS" };
  const nestedCellGui = {
    tagName: "DIV",
    contains: (node) => node === nestedCellGui,
    closest(sel) {
      if (sel.includes(".ag-cell")) return nestedCellGui;
      if (sel.includes("details")) return outerDetails;
      return null;
    },
    getAttribute: () => "gridcell",
  };
  assert.equal(
    shouldSuppressGridCellKeyboardEvent({
      event: { key: " ", target: nestedCellGui },
      editing: false,
      colId: "quantity",
      cellContainsCheckbox: false,
    }),
    true,
  );
  assert.equal(shouldActivateGridRowOnKey({ key: " ", target: nestedCellGui }), true);

  // Verify verify-component-foundation.mjs checks actual legend/caption and uPlot --text-secondary rather than .series-chart text
  const foundationSource = fs.readFileSync(
    path.join(frontendRoot, "scripts/verify-component-foundation.mjs"),
    "utf8",
  );
  assert.doesNotMatch(foundationSource, /\.series-chart text\b/);
  assert.match(foundationSource, /--text-secondary/);
  assert.match(foundationSource, /\.series-legend/);
});

// ---- 第二轮返修 C / F ----

/** 定位测试用的最小 DOM 替身：只实现被测代码实际读取的属性与方法。 */
function requestFieldStub({ tagName = "DIV", attrs = {}, requestPath, activeElement } = {}) {
  const node = {
    tagName,
    dataset: requestPath ? { requestPath } : {},
    parentElement: null,
    children: [],
    focused: false,
    scrollCalls: 0,
    hasAttribute: (name) => Object.hasOwn(attrs, name),
    getAttribute: (name) => (Object.hasOwn(attrs, name) ? String(attrs[name]) : null),
    matches: (selector) => {
      if (tagName === "INPUT") return selector.includes("input");
      if (tagName === "BUTTON") return selector.includes("button");
      if (attrs.role === "combobox") return selector.includes('[role="combobox"]');
      return false;
    },
    querySelectorAll: () => node.children,
    querySelector: () => node.children[0] ?? null,
    closest: () => null,
    focus() {
      node.focused = true;
      if (activeElement) activeElement.current = node;
    },
    scrollIntoView() {
      node.scrollCalls += 1;
    },
  };
  return node;
}

test("阻断 F：资料表单定位只回退到明确可聚焦容器，隐藏输入 + 禁用组合框 + 普通 div 返回 false", () => {
  const doc = { current: null };
  const hiddenInput = requestFieldStub({ tagName: "INPUT", attrs: { type: "hidden" }, activeElement: doc });
  const disabledCombobox = requestFieldStub({ tagName: "DIV", attrs: { role: "combobox", "aria-disabled": "true" }, activeElement: doc });
  const plainContainer = requestFieldStub({ requestPath: "/new_model/name", activeElement: doc });
  plainContainer.children = [hiddenInput, disabledCombobox];

  // 普通 div 也能调用 focus()，但没有非负 tabindex / contenteditable / href，
  // 不是「明确可聚焦」的回退目标，必须返回 null 而不是把焦点丢给容器。
  assert.equal(resolveRequestFocusTarget(plainContainer), null);
  assert.equal(plainContainer.focused, false);

  const focusableContainer = requestFieldStub({ attrs: { tabindex: "0" }, activeElement: doc });
  assert.equal(resolveRequestFocusTarget(focusableContainer), focusableContainer);
  const linkedContainer = requestFieldStub({ tagName: "A", attrs: { href: "#field" }, activeElement: doc });
  assert.equal(resolveRequestFocusTarget(linkedContainer), linkedContainer);
  assert.equal(resolveRequestFocusTarget(requestFieldStub({ attrs: { tabindex: "-1" } })), null);

  const previousDocument = globalThis.document;
  globalThis.document = { activeElement: null, querySelectorAll: () => [plainContainer] };
  try {
    assert.equal(focusRequestField("/new_model/name"), false);
    assert.equal(hiddenInput.focused, false, "隐藏输入不接收焦点");
    assert.equal(disabledCombobox.focused, false, "禁用组合框不接收焦点");
    assert.equal(plainContainer.focused, false, "普通容器不接收焦点");
  } finally {
    globalThis.document = previousDocument;
  }
});

test("阻断 F：focusRequestFieldAfterOpen 每 50 ms 轮询、4 s 放弃，成功或放弃都清定时器", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const realNow = Date.now;
  let clock = 0;
  Date.now = () => clock;
  const realWindow = globalThis.window;
  globalThis.window = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (id) => clearTimeout(id) };
  const previousDocument = globalThis.document;
  try {
    // 成功：立即试一次失败，目标挂载后在下一次轮询取得焦点。
    const doc = { current: null };
    const input = requestFieldStub({ tagName: "INPUT", activeElement: doc });
    const container = requestFieldStub({ requestPath: "/method", activeElement: doc });
    let present = false;
    container.querySelectorAll = () => (present ? [input] : []);
    globalThis.document = { get activeElement() { return doc.current; }, querySelectorAll: () => (present ? [container] : []) };
    const settled = [];
    focusRequestFieldAfterOpen("/method", { onSettled: (value) => settled.push(value) });
    assert.deepEqual(settled, [], "目标未挂载时不提前判定成功或放弃");
    present = true;
    clock += REQUEST_FOCUS_POLL_INTERVAL_MS;
    mock.timers.tick(REQUEST_FOCUS_POLL_INTERVAL_MS);
    assert.deepEqual(settled, [true]);
    assert.equal(input.focused, true);
    assert.equal(input.scrollCalls, 1);
    clock += REQUEST_FOCUS_POLL_TIMEOUT_MS * 2;
    mock.timers.tick(REQUEST_FOCUS_POLL_TIMEOUT_MS);
    assert.deepEqual(settled, [true], "成功后不再保留定时器");

    // 放弃：目标始终不出现，到 4 s 上限判定失败并清定时器。
    let polls = 0;
    globalThis.document = { activeElement: null, querySelectorAll: () => { polls += 1; return []; } };
    const givenUp = [];
    focusRequestFieldAfterOpen("/never", { onSettled: (value) => givenUp.push(value) });
    assert.equal(polls, 1, "先立即试一次，不等待首个间隔");
    const startedAt = clock;
    for (let index = 0; index < REQUEST_FOCUS_POLL_TIMEOUT_MS / REQUEST_FOCUS_POLL_INTERVAL_MS; index += 1) {
      clock += REQUEST_FOCUS_POLL_INTERVAL_MS;
      mock.timers.tick(REQUEST_FOCUS_POLL_INTERVAL_MS);
    }
    assert.equal(clock - startedAt, REQUEST_FOCUS_POLL_TIMEOUT_MS);
    assert.deepEqual(givenUp, [false], "达到上限只判定一次失败");
    assert.equal(polls, 1 + REQUEST_FOCUS_POLL_TIMEOUT_MS / REQUEST_FOCUS_POLL_INTERVAL_MS, "上限前每 50 ms 轮询一次");
    const reached = polls;
    clock += REQUEST_FOCUS_POLL_TIMEOUT_MS;
    mock.timers.tick(REQUEST_FOCUS_POLL_TIMEOUT_MS);
    assert.equal(polls, reached, "放弃后不再轮询");

    // 取消：返回的函数清掉待执行的定时器。
    let cancelledPolls = 0;
    globalThis.document = { activeElement: null, querySelectorAll: () => { cancelledPolls += 1; return []; } };
    const cancel = focusRequestFieldAfterOpen("/never");
    const before = cancelledPolls;
    clock += REQUEST_FOCUS_POLL_INTERVAL_MS;
    mock.timers.tick(REQUEST_FOCUS_POLL_INTERVAL_MS);
    assert.equal(cancelledPolls, before + 1);
    cancel();
    const afterCancel = cancelledPolls;
    clock += REQUEST_FOCUS_POLL_TIMEOUT_MS;
    mock.timers.tick(REQUEST_FOCUS_POLL_TIMEOUT_MS);
    assert.equal(cancelledPolls, afterCancel, "取消后不再轮询");
  } finally {
    globalThis.document = previousDocument;
    globalThis.window = realWindow;
    Date.now = realNow;
    mock.timers.reset();
  }
});

test("重要 C：父作业与续作同时命中同一运行时显示作业身份，停止/恢复按选定作业 ID 发请求", () => {
  // 续作由后端 continue_from 建立：rows 复制父作业、父作业尝试记入 history_attempts
  // （backend/kernel/batch_convergence.py:133、:209），因此两者都会出现同一 run_id。
  const parent = {
    id: "conv-parent", title: "直埋研究 · 自动收敛", status: "completed", created: "2026-01-01 10:00",
    source_run_id: "run-base",
    rows: [{ run_id: "run-base", kind: "mesh" }, { run_id: "run-mesh-2", kind: "mesh" }],
    attempts: [{ run_id: "run-mesh-2", status: "succeeded" }],
    run_executions: { "run-mesh-2": { actual_cpu_seconds: 10 } },
  };
  const continuation = {
    id: "conv-child", title: "直埋研究 · 自动收敛", status: "running", created: "2026-01-01 11:00",
    source_run_id: "run-base",
    rows: [{ run_id: "run-base", kind: "mesh" }, { run_id: "run-mesh-2", kind: "mesh" }],
    history_attempts: [{ run_id: "run-mesh-2", status: "succeeded" }],
    attempts: [],
  };

  // 本作业执行的运行与续作继承的观测行/尝试记录必须分开。
  assert.deepEqual([...convergenceJobOwnRunIds(parent)].sort(), ["run-base", "run-mesh-2"]);
  assert.deepEqual([...convergenceJobInheritedRunIds(parent)], []);
  assert.deepEqual([...convergenceJobOwnRunIds(continuation)], ["run-base"]);
  assert.deepEqual([...convergenceJobInheritedRunIds(continuation)], ["run-mesh-2"]);
  assert.deepEqual([...convergenceJobRunIds(continuation)].sort(), ["run-base", "run-mesh-2"]);

  // 父作业与续作同时命中基准运行：不自动绑定，先列出作业身份。
  const base = matchConvergenceJobs([parent, continuation], "run-base");
  assert.equal(base.ambiguous, true);
  assert.equal(base.job, undefined);
  assert.deepEqual(base.candidates.map((row) => row.id), ["conv-parent", "conv-child"]);
  assert.deepEqual(base.executed.map((row) => row.id), ["conv-parent", "conv-child"]);
  assert.deepEqual(base.inherited, []);

  // 续作只是继承网格运行的证据，不认领它：唯一候选仍是父作业。
  const mesh = matchConvergenceJobs([parent, continuation], "run-mesh-2");
  assert.equal(mesh.ambiguous, false);
  assert.equal(mesh.job?.id, "conv-parent");
  assert.deepEqual(mesh.inherited.map((row) => row.id), ["conv-child"]);

  // 未选定作业时不发出请求；选定后请求必须带该作业 ID。
  assert.equal(convergenceJobOperationRequest(undefined, "cancel"), null);
  assert.deepEqual(convergenceJobOperationRequest(parent, "cancel"),
    { job_id: "conv-parent", path: "/convergence/conv-parent/cancel" });
  const chosen = base.candidates.find((row) => row.id === "conv-child");
  assert.deepEqual(convergenceJobOperationRequest(chosen, "resume"),
    { job_id: "conv-child", path: "/convergence/conv-child/resume" });

  assert.equal(matchConvergenceJobForRun([parent, continuation], "run-base"), undefined);
  assert.equal(matchConvergenceJobForRun([parent, continuation], "run-mesh-2")?.id, "conv-parent");
  assert.equal(matchConvergenceJobForRun([parent], "run-unrelated-same-study"), undefined);
  assert.equal(matchConvergenceJobForRun([parent], ""), undefined);
});
