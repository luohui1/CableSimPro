import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { isSectionInputTable, methodCardsQuery, savedFieldViewQuery } from '@/lib/study-queries';
import { studySweep } from '@/lib/heavy-components';
import { displayName } from '@/lib/display-names';
import { countInputChanges } from '@/lib/input-changes';
import { Redirect } from "@/components/redirect";
import { studyModuleRoute, studyRootRoute } from "@/router";
import { useStudy } from "@/components/study-provider";
import { AppShell } from "@/components/app-shell";
import { InputPageLayout } from "@/components/page-layout";
import { Badge } from "@/components/ui/badge";
import { Button, IconButton } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
  safeLayoutStorage,
  useDefaultLayout,
  usePanelRef,
} from "@/components/ui/resizable";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { RunRecordsDrawer } from "@/components/run-records-drawer";
import { studyPresentation, StudyRecalculate, useMethodPresentationNotice } from '@/components/study-status';
import { CommandBar, type CommandAction } from '@/components/command-bar';
import { taskName, STATUS_WORDS } from '@/lib/status-vocabulary';
import { deliveries } from '@/api/delivery';
import { batchConfiguration } from '@/api/batch';
import { inputContractQuery } from '@/api/input-contracts';
import { preferences, savePreferences } from '@/lib/preferences';
import { extractRunSnapshotSummary, resolveSavedCaseDomain, resolveStudyActiveRun, formatAgentActiveContext, type RunSnapshotSummary } from '@/lib/study-active-run';
import { deriveStudyFlowSteps, type StudyFlowStep } from '@/lib/study-flow-steps';
import { StudyFlowBar, RunSnapshotSummaryCard, StudyNextSteps, StudyStartGuide } from '@/components/study-flow-bar';
import { savedCaseLabel } from '@/components/study-run-label';
import type { AgentExplainRequest } from '@/features/agent/agent-embed';
import type { StudyMetricExplainInput } from '@/components/study-results';
import { StudyGeometryProposal, type GeometryProposal } from '@/components/study-geometry-proposal';
import { isVersionStale } from '@/lib/version-status';
import { missingInputDestination, focusPreflightField } from "@/lib/missing-input";
import { StatusMark } from "@/components/status-mark";
import { InformationNotice } from '@/components/information-notice';
import { EmptyState, InlineEmpty, LoadingState } from '@/components/states';
import { StudyErrorState as ErrorState } from '@/components/study-error-state';
import { WorkbenchInspector } from "@/components/workbench-inspector";
import { RelationPanel } from "@/components/relation-panel";
import { ProjectExplorer, singleAnswer } from "@/components/project-explorer";
import { PreviewControls, PreviewStrip, useStudyPreview } from "@/components/study-preview";
import { AddStudyDialog } from "@/components/add-study-dialog";
import { StudyDrawing } from "@/components/study-drawing";
import { conductorAnnotations } from "@/lib/result-annotations";
import { temperatureView } from "@/lib/temperature-view";
import { focusField } from '@/components/study-field-focus';
import {
  StudySelection,
  selectedProperties,
} from "@/components/study-selection";
import { StudyReport } from "@/components/study-report";
import { Icon } from "@/components/icon";
import { message, numeric, optionalRecord, text } from "@/api/client";
import { formatNumber } from "@/lib/format";
import { selectionView, type SelectionRow } from "@/lib/selection-view";
import { Select } from '@/components/ui/select';
import { StudyHeatDetail } from "@/components/study-heat-detail";
import { StudyValidation } from "@/components/study-validation";
import { rootModule, studyEntryTab, moduleConfiguration } from "@/lib/study-config";
import { savedTypeRunDestination } from '@/lib/saved-run-destination';
import { modelViews } from '@/components/study-workbench-config';
import { SavedRunConclusion } from '@/components/study-saved-conclusion';
import { FemConclusionBar, FemSavedComparison } from '@/components/study-fem-conclusion';
import {
  CableInputs,
  ConditionsInputs,
  SectionInputs,
  type InputSelection,
} from "@/components/study-inputs";
import { StudyMethodForm } from "@/components/study-method-form";
import { StudyResults } from "@/components/study-results";
import { filterStudyPreviewHeadlines } from "@/lib/study-preview-headlines";
import { restoreStudyResultSelection, type StudyResultSelection } from "@/lib/study-result-selection";
import { SimulationSetup } from "@/components/simulation-setup";
import { StudyRunControl } from "@/components/study-run-control";
import { StudyPhysicsComparison } from "@/components/study-physics-comparison";
import { entityLabel, type DomainDocument } from "@/lib/domain-fields";
import type { StudyDefinition } from "@/api/research";
import type { CadImage } from '@/features/cad/types';
import { caseRun, hydrateCaseInputs } from '@/features/cad/saved-field-controls';
import { downloadBlob } from '@/lib/download';
import { hpcJson } from '@/features/field/run-label';

import { moduleDefinitions, moduleBehavior } from "./study-modules";
import { WorkbenchSplitter } from "@/components/workbench-splitter";
// Optional result viewers load only when opened, leaving the input workbench
// interactive while keeping each viewer's own state and saved evidence intact.
const FieldView = lazy(() => import('@/features/field/field-view').then(m => ({ default: m.FieldView })));
const AgentPanel = lazy(() => import('@/features/agent/agent-panel').then(m => ({ default: m.AgentPanel })));
const StudyHybrid = lazy(() => import('@/components/study-hybrid').then(m => ({ default: m.StudyHybrid })));
const StudyTemperature = lazy(() => import('@/components/study-temperature').then(m => ({ default: m.StudyTemperature })));
const StudyNativeArtifact = lazy(() => import('@/components/study-native-artifact').then(m => ({ default: m.StudyNativeArtifact })));
const StudySweep = studySweep.Component;
const StudyBatch = lazy(() => import('@/components/study-batch').then(m => ({ default: m.StudyBatch })));
const StudyCompare = lazy(() => import('@/components/study-compare').then(m => ({ default: m.StudyCompare })));
const StudySimulation = lazy(() => import('@/components/study-simulation').then(m => ({ default: m.StudySimulation })));
export { moduleDefinitions } from "./study-modules";
function hasSavedViewIntent(search: { view?: string; delivery?: string; generate?: boolean; inspector?: string }) {
  return !!search.view || !!search.delivery || !!search.generate || ['method', 'agent'].includes(search.inspector || '');
}
function createBatchSnapshotSummary(
  data: Record<string, unknown> | undefined,
  run: Record<string, unknown> | undefined,
  sequence: number | null,
  isLoading: boolean,
  hasError: boolean,
): RunSnapshotSummary {
  const configuration = optionalRecord(data?.configuration);
  const definition = optionalRecord(configuration.definition);
  const space = optionalRecord(definition.parameter_space);
  const axes = Array.isArray(space.axes) ? space.axes.map(optionalRecord) : [];
  const sourceModule = text(definition.source_module);
  const moduleTitle = (Array.isArray(data?.source_modules) ? data.source_modules : [])
    .map(optionalRecord)
    .find((item) => text(item.id) === sourceModule);
  const saved = Object.keys(configuration).length > 0;
  const sampling = text(space.sampling);
  const savedCount = numeric(space.sample_count);
  const gridCount = sampling === "grid" && axes.length && axes.every((axis) => numeric(axis.levels) !== null)
    ? axes.reduce((count, axis) => count * Number(axis.levels), 1)
    : null;
  const sampleCount = savedCount ?? gridCount;
  const sampleSummary = sampleCount !== null
    ? `N = ${sampleCount} 个独立样本${sampling ? `（${sampling === "grid" ? "网格" : sampling === "latin_hypercube" ? "拉丁超立方" : "随机"}）` : ""}`
    : saved ? "样本数未声明" : "N = 2 个独立样本（默认值 · 未保存）";
  const baseCase = optionalRecord(data?.base_case);
  const fields = (Array.isArray(data?.fields) ? data.fields : [])
    .map(optionalRecord)
    .filter((field) => text(field.label) && field.value !== null && field.value !== undefined)
    .slice(0, 5)
    .map((field) => ({
      label: text(field.label),
      value: `${String(field.value)}${text(field.unit) ? ` ${text(field.unit)}` : ""}`,
    }));
  const method = optionalRecord(data?.method);
  const items = data ? [
    { label: "批量配置", value: saved ? `第 ${numeric(configuration.revision) ?? "—"} 版 · 已保存` : "默认参数 · 未保存" },
    { label: "采样规模", value: sampleSummary },
    { label: "基准模块", value: text(moduleTitle?.title) || displayName(sourceModule) || sourceModule || "未选择" },
    { label: "基准工况", value: text(baseCase.case_id) || "保存快照" },
    ...fields,
  ] : [];
  return {
    runId: text(run?.id),
    caseId: text(baseCase.case_id),
    caseLabel: "批量基准快照",
    sequence,
    createdText: "",
    methodName: text(method.name) || text(method.plugin_id),
    methodVersion: text(method.version),
    items,
    inputDigest: text(data?.lock_digest),
    caseInputDigest: "",
    inputStatus: isLoading ? "loading" : hasError ? "unavailable" : "ready",
  };
}
/** Resolve only an exact saved archive; pending/invalid evidence never guesses a result page. */
function savedRunEntry(context: ReturnType<typeof useStudy>, search: { run: string; theme: 'light' | 'dark' }, onTheme: () => void): ReactElement | null {
  if (!search.run) return null;
  const { study, runs } = context;
  const state = (children: ReactNode) => <AppShell title={study.title} theme={search.theme} status={null} actions={null}
    onUnavailable={context.notice} onTheme={onTheme}>{children}</AppShell>;
  if (context.loadingRuns) return state(<LoadingState title="正在读取指定运行" />);
  if (context.runError) return state(<ErrorState description={message(context.runError)} action={<Button onClick={context.refresh}>重新读取</Button>} />);
  const run = runs.find(item => item.id === search.run);
  if (!run) return state(<ErrorState description="指定运行不存在或不属于此研究。" action={<Button onClick={context.refresh}>重新读取</Button>} />);
  if (['accepted', 'queued', 'running', 'validating'].includes(text(run.status)))
    return state(<LoadingState title="指定运行尚未完成" />);
  try {
    const destination = savedTypeRunDestination(run, { workspaceId: study.workspace, studyId: study.id, runId: search.run });
    if (destination) return <Redirect to="/types/$wid/$module/$tab" params={{ wid: study.workspace, ...destination }}
      search={{ run: search.run, theme: search.theme }} replace />;
  } catch (error) {
    return state(<ErrorState title="运行记录无法核对" description={message(error)} action={<Button onClick={context.refresh}>重新读取</Button>} />);
  }
  return null;
}
export function StudyEntry(): ReactElement {
  const context = useStudy();
  const { study } = context;
  const search = studyRootRoute.useSearch();
  const navigate = studyRootRoute.useNavigate();
  const savedEntry = hasSavedViewIntent(search) ? null : savedRunEntry(context, search,
    () => void navigate({search:{...search,theme:search.theme === 'light' ? 'dark' : 'light'},replace:true}));
  if (savedEntry) return savedEntry;
  return (
    <Redirect
      to="/studies/$sid/$module/$tab"
      params={{
        sid: study.id,
        module: rootModule(study.definition),
        tab: moduleDefinitions[rootModule(study.definition)].tabs[0].id,
      }}
      search={{ ...search, workspace: study.workspace }}
      replace
    />
  );
}

/** 温度场只说明保存运行的实际负荷，不能借用允许电流来标注。 */
function fieldLoadLabel(savedCase: Record<string, unknown>) {
  const trace = Object.values(optionalRecord(savedCase.artifacts)).map(optionalRecord)
    .find(artifact => Array.isArray(optionalRecord(artifact.operating).cable_states));
  const currents = [...new Set((Array.isArray(optionalRecord(trace?.operating).cable_states)
    ? optionalRecord(trace?.operating).cable_states as unknown[] : [])
    .map(state => numeric(optionalRecord(state).current_a)).filter((value): value is number => value !== null))];
  return currents.length === 1 ? `保存负荷 ${Number(currents[0].toFixed(1))} A` : currents.length ? `保存负荷 ${currents.map(value => Number(value.toFixed(1)) + ' A').join(' / ')}` : '保存负荷（详见本次运行输入）';
}

function StudyCanvasPreview({
  preview,
  saved,
  caseId,
  dirty,
  currentSaved,
  onViewResults,
  onPreflight,
}: {
  preview: ReturnType<typeof useStudyPreview>;
  saved?: unknown;
  caseId: string;
  dirty: boolean;
  currentSaved: boolean;
  onViewResults: () => void;
  onPreflight: () => void;
}) {
  const source = preview.result ? preview.result.headlines : saved;
  const previewCaseIds = preview.result
    ? preview.result.cases.map(row => text(optionalRecord(row).case_id)).filter(Boolean)
    : caseId ? [caseId] : [];
  const rows = filterStudyPreviewHeadlines(source, previewCaseIds);
  const caseRows = rows;
  const ampacity = caseRows.find(row => text(row.key) === "ampacity" || /允许电流/.test(text(row.title)));
  const temperature = caseRows.find(row =>
    text(row.key) === "conductor_temperature" ||
    /最高.*导体.*温度|导体.*最高.*温度/.test(text(row.title)),
  );
  const status = preview.result
    ? dirty ? "试算 · 未保存" : "试算"
    : currentSaved ? "已保存" : dirty ? "已修改未计算" : "就绪";
  return (
    <>
      <div className="trial-bar-status" role="status" aria-label="研究输入预览">
        <Badge variant="secondary">{status}</Badge>
        {preview.result && !ampacity && !temperature && (
          <span>
            {preview.result.status === "failed"
              ? "插件未得出结果，见运行明细。"
              : "实时试算未返回允许电流或最高导体温度；请预检并运行。"}
          </span>
        )}
        {preview.error && <span title={preview.error}>试算未完成</span>}
        {!preview.result && !preview.error && !currentSaved && !dirty && (
          <span>在右侧编辑参数后可实时试算或预检运行</span>
        )}
      </div>
      {(preview.result || currentSaved) && (
        <div className="trial-bar-metrics">
          <strong>
            允许电流 {ampacity ? formatNumber(Number(ampacity.display_value), 1) : "—"}{" "}
            {ampacity ? text(ampacity.display_unit) || text(ampacity.unit) || "A" : "A"}
          </strong>
          <strong>
            最高导体温度 {temperature ? formatNumber(Number(temperature.display_value), 1) : "—"}{" "}
            {temperature ? text(temperature.display_unit) || text(temperature.unit) || "°C" : "°C"}
          </strong>
        </div>
      )}
      <div className="trial-bar-actions">
        {(dirty || !currentSaved) && !preview.result && (
          <Button size="compact" variant="outline" onClick={onPreflight}>
            预检并运行
          </Button>
        )}
        {(preview.result || currentSaved) && (
          <Button size="compact" variant="ghost" onClick={onViewResults}>
            查看结果
          </Button>
        )}
      </div>
    </>
  );
}

export function StudyWorkspace(): ReactElement {
  const { sid, module, tab } = studyModuleRoute.useParams();
  const search = studyModuleRoute.useSearch();
  const navigate = studyModuleRoute.useNavigate();
  const context = useStudy();
  const { study, workspace, runs, draft } = context;
  const theme = search.theme;
  const [fullFieldDomain,setFullFieldDomain]=useState(false);
  useEffect(()=>setFullFieldDomain(false),[sid,search.run]);
  // 曲线研究默认放大数据区；直接打开三维时给模型完整高度，其余模型保留分栏。
  const plotFirst = (key: string) => moduleBehavior.plotFirst.has(key);
  const [dockMax, setDockMax] = useState(!search.view && plotFirst(module));
  const [canvasMax, setCanvasMax] = useState(search.view === 'three');
  const [canvasMounted, setCanvasMounted] = useState(!!search.view || !plotFirst(module));
  const [canvasExpanded,setCanvasExpanded]=useState(!!search.view || module!=='selection');
  useEffect(()=>{
    setCanvasExpanded(!!search.view || module!=='selection');
    setDockMax(!search.view && plotFirst(module));
    setCanvasMax(search.view === 'three');
  },[sid,module,search.view]);
  const [creating, setCreating] = useState(false);
  const catalog = useQuery(methodCardsQuery());
  const [edit, setEdit] = useState(false);
  const [records, setRecords] = useState(false);
  const [guideEnabled, setGuideEnabled] = useState(() => preferences().studyGuide !== false);
  const [preflightSnapshot, setPreflightSnapshot] = useState<Record<string, unknown> | undefined>();
  const lastResultSelection = useRef<{ studyId: string; selection: StudyResultSelection } | null>(null);
  const [agentExplain, setAgentExplain] = useState<AgentExplainRequest | null>(null);
  const [reportImage, setReportImage] = useState<{runId: string; image: CadImage}>();
  const [geometryProposal, setGeometryProposal] = useState<GeometryProposal>();
  const geometryRequest = useRef<AbortController | null>(null);
  const focusCleanupRef = useRef<(() => void) | null>(null);
  const [pendingInspectorFocus, setPendingInspectorFocus] = useState<{
    field: string;
    scrollId?: string;
    expand: boolean;
    targetModule: string;
    targetTab: string;
  } | null>(null);
  useEffect(() => () => geometryRequest.current?.abort(), [sid, module]);
  useEffect(() => {
    setPendingInspectorFocus(null);
  }, [sid]);
  useEffect(
    () => () => {
      focusCleanupRef.current?.();
      focusCleanupRef.current = null;
    },
    [sid, module, tab],
  );
  useEffect(() => {
    setPreflightSnapshot(undefined);
    setAgentExplain(null);
  }, [sid, module, workspace.revision, study.revision]);
  const [resultCircuit, setResultCircuit] = useState<{
    scopeKey: string;
    circuitId: string;
  }>({ scopeKey: "", circuitId: "" });
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);
  const calculatedModule = rootModule(study.definition);
  const resultModules = [...new Set([calculatedModule, ...Object.keys(study.definition.modules || {})])]
    .filter((value) => value !== "report" && !moduleBehavior.input.has(value));
  useEffect(() => {
    if (lastResultSelection.current?.studyId !== sid) {
      lastResultSelection.current = null;
    }
    if (!moduleBehavior.input.has(module) && module !== "report") {
      lastResultSelection.current = {
        studyId: sid,
        selection: {
          module,
          run: search.run,
          case: search.case || "",
          view: search.view,
        },
      };
    }
  }, [sid, module, search.run, search.case, search.view]);
  const configuredModule = study.definition.modules?.[module] ? module : "";
  const activeRun = useMemo(
    () =>
      resolveStudyActiveRun({
        study,
        runs,
        module,
        requestedRunId: search.run,
        requestedCaseId: search.case,
        inputModules: moduleBehavior.input,
        catalog: (catalog.data || []).map(optionalRecord),
      }),
    [study, runs, module, search.run, search.case, catalog.data],
  );
  const run = activeRun.run;
  const activeRunKey = `${activeRun.runId}:${activeRun.caseId}`;
  const selectionScope = JSON.stringify([module, search.run, activeRun.runId, activeRun.caseId]);
  const [inputSelection, setInputSelection] = useState<{ scope: string; value?: InputSelection }>({ scope: selectionScope });
  if (inputSelection.scope !== selectionScope) setInputSelection({ scope: selectionScope });
  const inspectorSelection = inputSelection.scope === selectionScope ? inputSelection.value : undefined;
  const lastActiveRunKey = useRef(activeRunKey);
  useEffect(() => {
    if (lastActiveRunKey.current !== activeRunKey) {
      lastActiveRunKey.current = activeRunKey;
      setAgentExplain(null);
    }
  }, [activeRunKey]);
  const activeModuleForCheck =
    module === "report" ||
    moduleBehavior.input.has(module) ||
    (module === "method-compare" && !study.definition.modules?.["method-compare"])
      ? calculatedModule
      : module;
  const activeConfigForCheck = moduleConfiguration(
    draft?.definition || study.definition,
    activeModuleForCheck,
  );
  const configuredModuleForCheck = study.definition.modules?.[
    activeModuleForCheck
  ]
    ? activeModuleForCheck
    : "";
  const hasBrowserOrigin =
    typeof window !== "undefined" &&
    typeof window.location?.origin === "string";
  const hasCurrentVerifiedRun =
    !!run &&
    !activeRun.isStaleRun &&
    !context.dirty &&
    run.integrity === "verified" &&
    ["succeeded", "partial"].includes(text(run.status));
  const localPreflight = useQuery({
    queryKey: [
      "study-flow-preflight",
      study.workspace,
      sid,
      workspace.revision,
      study.revision,
      configuredModuleForCheck,
    ],
    enabled:
      hasBrowserOrigin &&
      !context.dirty &&
      !!activeConfigForCheck &&
      !hasCurrentVerifiedRun &&
      numeric(workspace.revision) !== null,
    retry: false,
    staleTime: 15000,
    queryFn: ({ signal }) =>
      hpcJson(
        `/workspaces/${encodeURIComponent(study.workspace)}/studies/${encodeURIComponent(sid)}/input-preflight?` +
          new URLSearchParams({
            expected_revision: String(workspace.revision),
            expected_study_revision: String(study.revision),
            ...(configuredModuleForCheck
              ? { module: configuredModuleForCheck }
              : {}),
          }),
        { signal },
      ),
  });
  const activeContract = useQuery({
    ...inputContractQuery(
      activeConfigForCheck?.method || study.definition.method,
    ),
    enabled:
      hasBrowserOrigin &&
      !!activeConfigForCheck &&
      (!hasCurrentVerifiedRun || context.dirty),
  });
  const workspaceDeliveries = useQuery({
    queryKey: ["deliveries", study.workspace],
    enabled: hasBrowserOrigin && !!study.workspace && !!run,
    staleTime: 15000,
    queryFn: ({ signal }) => deliveries(study.workspace, signal),
  });
  const batchSnapshotQuery = useQuery({
    queryKey: ["batch-configuration", study.workspace, sid, null],
    enabled: module === "batch" && !!study.workspace,
    staleTime: 15000,
    queryFn: ({ signal }) => batchConfiguration(study.workspace, sid, undefined, signal),
  });
  const inputModule = moduleBehavior.input.has(module);
  const studyMode = module === "report" ? "report" : inputModule ? "input" : "result";
  useEffect(() => {
    if (inputModule && search.inspector !== "input") {
      void navigate({ search: { ...search, inspector: "input" }, replace: true });
    }
  }, [sid, module]);
  const sectionTable = isSectionInputTable(module, tab);
  const snapshotInput = inputModule && !!search.run;
  const viewingOldInput = activeRun.viewingHistorical || snapshotInput;
  const activeCaseRow = (Array.isArray(optionalRecord(run?.snapshot).cases)
    ? (optionalRecord(run?.snapshot).cases as unknown[])
    : []
  )
    .map(optionalRecord)
    .find((item) => text(item.case_id) === activeRun.caseId);
  const hasInlineActiveCaseInput =
    optionalRecord(activeCaseRow?.input).schema_version === "cablesim.domain/1";
  const savedAmpacityDrawing = module === 'ampacity' && run?.integrity === 'verified' &&
    !!activeRun.caseId && !!activeCaseRow && !['accepted', 'queued', 'running', 'validating'].includes(text(run.status));
  const historicalCaseInputEnabled =
    hasBrowserOrigin &&
    (activeRun.isHistorical || viewingOldInput || savedAmpacityDrawing) &&
    !!run &&
    !context.loadingRuns &&
    !context.runError &&
    run.integrity === "verified" &&
    !["accepted", "queued", "running", "validating"].includes(text(run.status)) &&
    !!activeRun.caseId &&
    !hasInlineActiveCaseInput;
  const historicalCaseInput = useQuery({
    queryKey: ["drawing-saved-input", text(run?.id), activeRun.caseId || undefined],
    enabled: historicalCaseInputEnabled,
    retry: false,
    queryFn: ({ signal }) =>
      hydrateCaseInputs(caseRun(run!, activeRun.caseId), signal),
  });
  const savedCaseResolution = useMemo(
    () =>
      resolveSavedCaseDomain(run, activeRun.caseId, {
        hydratedRun: historicalCaseInput.data,
        inputLoading:
          historicalCaseInputEnabled && historicalCaseInput.isPending,
        inputError: Boolean(historicalCaseInput.error),
      }),
    [
      run,
      activeRun.caseId,
      historicalCaseInput.data,
      historicalCaseInputEnabled,
      historicalCaseInput.isPending,
      historicalCaseInput.error,
    ],
  );
  const enabled = [
    "cable",
    "section",
    "conditions",
    calculatedModule,
    "report",
  ];
  for (const key of Object.keys(study.definition.modules || {}))
    if (moduleDefinitions[key] && !enabled.includes(key))
      enabled.splice(enabled.length - 1, 0, key);
  for (const key of moduleBehavior.supporting)
    if (!enabled.includes(key) && (['sweep','method-compare'].includes(key) ||
      key === 'batch' && study.definition.method_input?.schema_version === 'cablesim.simulation-problem/1' ||
      key === 'simulation' && study.definition.method_input?.schema_version === 'cablesim.simulation-problem/1')) enabled.splice(enabled.length - 1, 0, key);
  if (
    study.definition.task === "operating" &&
    !enabled.includes("thermal-field")
  )
    enabled.splice(enabled.length - 1, 0, "thermal-field");
  const definition = moduleDefinitions[module];
  let selectionError: unknown;
  let view: ReturnType<typeof selectionView> | undefined;
  const pendingRun =
    !!run &&
    (moduleBehavior.input.has(module) || module === 'report' ||
      (text(optionalRecord(run.snapshot).module) === configuredModule && (!!configuredModule || module === calculatedModule))) &&
    ["accepted", "queued", "running", "validating"].includes(text(run.status));
  const selectionContext = module === "selection" || isSectionInputTable(module, tab)
    && text(optionalRecord(optionalRecord(optionalRecord(run?.snapshot).definition).driver).kind) === 'selection';
  let selectedRow: SelectionRow | undefined;
  if (run && !pendingRun && selectionContext)
    try {
      view = selectionView(run);
      if (search.case && !view.rows.some(row => row.id === search.case))
        throw Error('所选候选不存在于这次保存运行，请返回候选结果重新选择。');
      selectedRow = activeRun.caseId
        ? view.rows.find(row => row.id === activeRun.caseId)
        : undefined;
      if (selectedRow && ![optionalRecord(run.output).cases, optionalRecord(run.snapshot).cases].every(cases =>
        Array.isArray(cases) && cases.filter(value => optionalRecord(value).case_id === selectedRow!.id).length === 1))
        throw Error('所选候选缺少对应的保存工况或输入，不能显示其他候选。');
    } catch (problem) {
      selectionError = problem;
    }
  const previewModule = inputModule || module === "report" ? calculatedModule : module;
  const trialPin=optionalRecord(moduleConfiguration(draft?.definition || study.definition,previewModule)?.method || study.definition.method);
  const trialPlugin=(catalog.data || []).find(row=>optionalRecord(row.method).plugin_id===trialPin.plugin_id);
  const trialCapability=(Array.isArray(trialPlugin?.capabilities)?trialPlugin.capabilities:[]).map(optionalRecord).find(cap=>cap.id===trialPin.capability);
  const preview = useStudyPreview({module: previewModule,available:trialCapability?.preview===true && text(optionalRecord(trialPlugin?.execution_policy).backend)!=='slurm' &&
    !activeRun.viewingHistorical && !(search.run && (run?.freshness==='historical' || isVersionStale(run))) && singleAnswer(study) && module!=='report'});
  const shownRun = module === 'ampacity' ? run : preview.result?.view || run;
  const resultScopeKey = `${sid}:${text(run?.id)}`;
  const activeResultCircuit = resultCircuit.scopeKey === resultScopeKey ? resultCircuit.circuitId : "";
  const handleResultCircuitChange = (circuitId: string) =>
    setResultCircuit({ scopeKey: resultScopeKey, circuitId });
  // 运行若带温度场工件（有限元，或插件输出的 IEC 土壤温度场），画布统一按 activeRun.caseId 定位当前工况，不另选邻近或内部参考工况
  const fieldCase = selectionContext
    ? (!selectionError ? activeRun.caseId || undefined : undefined)
    : (activeRun.caseId || undefined);
  const savedCandidateDrawing = selectionContext && !!fieldCase;
  const savedFieldCases = (Array.isArray(optionalRecord(run?.output).cases) ? optionalRecord(run?.output).cases as unknown[] : []).map(optionalRecord);
  const activeFieldCases = fieldCase ? savedFieldCases.filter(item => item.case_id === fieldCase) : savedFieldCases;
  const hasFemField = activeFieldCases.some(item => {
    const field = optionalRecord(optionalRecord(item.artifacts)['x-cablesim.temperature-field']);
    return !!field.schema_version && optionalRecord(field.source).binding !== 'iec-trace';
  });
  const savedMethod = optionalRecord(optionalRecord(optionalRecord(run?.snapshot).definition).method);
  const remoteMethod = (catalog.data || []).map(optionalRecord).find(item => optionalRecord(item.method).plugin_id === savedMethod.plugin_id);
  // The detail endpoint already verifies source digests and returns the display
  // mesh. Reuse that exact artifact; only absent/unsupported views need /view.
  // temperatureView also checks its artifact receipt and source binding.
  const savedFieldView = useMemo(() => {
    if (!shownRun || pendingRun || !shownRun.output || selectionContext && !fieldCase) return undefined;
    try { return temperatureView(shownRun, fieldCase); } catch { return undefined; }
  }, [shownRun, pendingRun, fieldCase, selectionContext]);
  const needsFieldProjection = !selectionError && (!selectionContext || !!fieldCase) && !!run && !pendingRun && (hasFemField && !savedFieldView || !run.output && text(optionalRecord(remoteMethod?.execution_policy).backend) === 'slurm');
  const fieldProjection = useQuery({...savedFieldViewQuery(text(run?.workspace),text(run?.id)), enabled:needsFieldProjection});
  const fieldRun = needsFieldProjection ? fieldProjection.data : run;
  const fieldView = useMemo(() => {
    if (!needsFieldProjection) return savedFieldView;
    if (!fieldRun || pendingRun) return undefined;
    try { return temperatureView(fieldRun, fieldCase); } catch { return undefined; }
  }, [fieldRun, pendingRun, fieldCase, savedFieldView, needsFieldProjection]);
  // 场值换算只做一次：每次渲染都新建数组会让场图重算等温线和定位网格，切换属性页时整页卡死
  const fieldValues = useMemo(() => fieldView?.temperatures.map((kelvin) => kelvin - 273.15), [fieldView]);
  const focusedField = useMemo(() => {
    if(!fieldView || !fieldValues)return undefined;
    const objects=fieldView.excluded.length ? fieldView.excluded : (fieldView.geometry?.cables || []).map(cable=>({x:cable.x,z:cable.z,r:cable.shape.radiusM}));
    return fieldView.kind==='fem' && !fullFieldDomain ? focusField(fieldView.points,fieldView.triangles,fieldValues,objects) : {points:fieldView.points,triangles:fieldView.triangles,values:fieldValues};
  },[fieldView,fieldValues,fullFieldDomain]);
  const savedInputReady = !!run && !context.loadingRuns && !context.runError && !pendingRun && run.integrity === 'verified';
  const hasInspector = module !== "report" && !(snapshotInput && !savedInputReady);
  const useInputPageLayout = studyMode === "input" && hasInspector;
  const showResizableInspector = hasInspector && !useInputPageLayout;
  const explorerRef = usePanelRef();
  const inspectorRef = usePanelRef();
  const panelLayout = useDefaultLayout({
    id: showResizableInspector ? "cablesim:study-workspace:3pane" : "cablesim:study-workspace:2pane",
    panelIds: showResizableInspector ? ["explorer", "workspace", "inspector"] : ["explorer", "workspace"],
    storage: safeLayoutStorage,
  });
  const [explorerCollapsed, setExplorerCollapsed] = useState(() => panelLayout.defaultLayout?.explorer === 0);
  const [inspectorCollapsed, setInspectorCollapsed] = useState(() => panelLayout.defaultLayout?.inspector === 0);
  const [inputInspectorCollapsed, setInputInspectorCollapsed] = useState(false);
  const effectiveInspectorCollapsed = useInputPageLayout ? inputInspectorCollapsed : inspectorCollapsed;
  useLayoutEffect(() => {
    if (panelLayout.defaultLayout?.explorer !== undefined) return;
    const panel = explorerRef.current;
    if (panel && !panel.isCollapsed() && panel.getSize().inPixels < 240) panel.resize(240);
  }, [explorerRef, panelLayout.defaultLayout]);
  useEffect(() => {
    if (useInputPageLayout) {
      if (search.inspector === "method" || search.inspector === "agent" || inspectorSelection) {
        setInputInspectorCollapsed(false);
      }
      return;
    }
    const panel = inspectorRef.current;
    if (hasInspector && (inputModule || search.inspector === "method" || search.inspector === "agent" || inspectorSelection) && panel?.isCollapsed()) {
      panel.expand();
      setInspectorCollapsed(panel.isCollapsed());
    }
  }, [hasInspector, useInputPageLayout, inputModule, search.inspector, inspectorSelection, inspectorRef]);
  useEffect(() => {
    if (!pendingInspectorFocus) return;
    if (
      module !== pendingInspectorFocus.targetModule ||
      tab !== pendingInspectorFocus.targetTab
    ) {
      return;
    }
    if (pendingInspectorFocus.expand) {
      if (!hasInspector) return;
      if (useInputPageLayout) {
        if (inputInspectorCollapsed) {
          setInputInspectorCollapsed(false);
          return;
        }
      } else {
        const panel = inspectorRef.current;
        if (!panel) return;
        if (panel.isCollapsed()) {
          panel.expand();
          const stillCollapsed = panel.isCollapsed();
          setInspectorCollapsed(stillCollapsed);
          if (!stillCollapsed && inspectorCollapsed) {
            return;
          }
        } else if (inspectorCollapsed) {
          setInspectorCollapsed(false);
          return;
        }
      }
    }
    const { field, scrollId } = pendingInspectorFocus;
    setPendingInspectorFocus(null);
    if (field) {
      focusCleanupRef.current?.();
      focusCleanupRef.current = focusPreflightField(
        field,
        context.domain || workspace.domain,
      );
    } else if (scrollId && typeof document !== "undefined") {
      document.getElementById(scrollId)?.scrollIntoView?.({ block: "nearest" });
    }
  }, [
    pendingInspectorFocus,
    module,
    tab,
    hasInspector,
    useInputPageLayout,
    inputInspectorCollapsed,
    inspectorCollapsed,
    search.inspector,
    search.view,
    context.domain,
    workspace.domain,
    inspectorRef,
  ]);
  const candidateInput = snapshotInput && sectionTable && selectionContext;
  const sectionCaseInput = useQuery({
    queryKey: ['drawing-saved-input', text(run?.id), fieldCase],
    enabled: candidateInput && savedInputReady && !!fieldCase && !selectionError,
    retry: false,
    queryFn: ({ signal }) => hydrateCaseInputs(caseRun(run!, fieldCase), signal),
  });
  const sectionInputRun: Record<string, unknown> | undefined = sectionCaseInput.data;
  const sectionCase = (Array.isArray(optionalRecord(sectionInputRun?.snapshot).cases)
    ? optionalRecord(sectionInputRun?.snapshot).cases as unknown[] : []).map(optionalRecord)
    .find(item => item.case_id === fieldCase);
  const sectionDocument = optionalRecord(sectionCase?.input);
  const sectionInputError = sectionCaseInput.error || (candidateInput && sectionInputRun && (
    sectionInputRun.integrity !== 'verified' || sectionInputRun.id !== run?.id
    || sectionInputRun.workspace !== run?.workspace || sectionInputRun.study !== run?.study
    || sectionInputRun.input_digest !== run?.input_digest
    || sectionDocument.schema_version !== 'cablesim.domain/1'
  ) ? Error('所选候选的保存输入身份、摘要或敷设数据无法核对。') : undefined);
  const inputDocument = (
    snapshotInput ? (savedInputReady ? candidateInput
      ? !sectionInputError && sectionDocument.schema_version === 'cablesim.domain/1' ? sectionDocument : undefined
      : savedCaseResolution.domain : undefined) : context.domain
  ) as DomainDocument | undefined;
  const inputProps = {
    tab,
    document: inputDocument,
    historical: snapshotInput,
    onSelect: (value: InputSelection) => {
      setInputSelection({ scope: selectionScope, value });
    },
  };
  const provenance = optionalRecord(
    optionalRecord(
      study.definition.input_source === "study"
        ? study.definition.method_input
        : workspace.domain,
    ).provenance,
  );
  const demo = Object.values(provenance).some(
    (value) => optionalRecord(value).kind === "demo",
  );
  // 工作窗口：模型画布与右侧检查器共同使用已按工况核验的保存输入；未通过核验或加载失败时绝不回退基础模型
  const studyInput = optionalRecord((draft?.definition || study.definition).method_input);
  const useSavedCanvasInput = viewingOldInput || savedAmpacityDrawing;
  const canvasDocument = (
    snapshotInput
      ? inputDocument
      : useSavedCanvasInput
        ? savedCaseResolution.domain
        : study.definition.input_source === 'study'
          ? (studyInput.schema_version === 'cablesim.domain/1' ? context.domain : undefined)
          : context.domain
  ) as DomainDocument | undefined;
  // S4: the complete simulation contract belongs in the work area when
  // editing its method, rather than inside the narrow properties column.
  const workspaceMethod = search.inspector === 'method' && ['thermal-field','transient','sheath-losses','electrothermal'].includes(module);
  const historicalModelWaiting =
    useSavedCanvasInput &&
    (savedCaseResolution.status === "loading" ||
      savedCaseResolution.status === "unavailable");
  const showCanvas = module !== "report" && !workspaceMethod && (!!canvasDocument || historicalModelWaiting) && (canvasExpanded || studyMode === "input") && !selectionError;
  // A maximized result starts without a hidden lazy canvas. Once the engineer
  // opens it, keep the existing canvas mounted across maximize/restore so its
  // local drawing state and the provider's unsaved inputs remain intact.
  const mountCanvas=showCanvas && (studyMode === "input" || !dockMax || canvasMounted);
  useEffect(()=>{if(showCanvas && !dockMax)setCanvasMounted(true);},[showCanvas,dockMax]);
  const independentInput = study.definition.input_source === 'study';
  const canvasReadOnly = useSavedCanvasInput || savedCandidateDrawing;
  const conductorLimits = (canvasDocument?.cable_types || []).map((cable) => numeric(optionalRecord(optionalRecord(cable.rating).max_conductor_temperature).normal)).filter((value): value is number => value !== null);
  const conductorLimit = conductorLimits.length ? Math.min(...conductorLimits) - 273.15 : undefined;
  const hasSavedAmpacityField = module === 'ampacity' && savedFieldCases.some(
    (item) => optionalRecord(item.artifacts)['x-cablesim.temperature-field'],
  );
  const defaultCanvasView = studyMode === "result" && (fieldView || needsFieldProjection || hasSavedAmpacityField)
    ? "field"
    : "section";
  const requestedCanvasView = search.view || defaultCanvasView;
  // A saved URL may request a field absent from this candidate/run. Keep its
  // saved geometry visible; never replace the complete canvas with a notice.
  const missingTemperatureField = !fieldView && !needsFieldProjection;
  const canvasView = requestedCanvasView === 'field' && missingTemperatureField && module !== 'ampacity' ? 'section' : requestedCanvasView;
  const drawingCase = fieldCase;
  const needsDrawingInput = ['three', 'section'].includes(canvasView) || savedCandidateDrawing && canvasView === 'cable';
  const drawingInput = useQuery({queryKey:['drawing-saved-input',text(run?.id),drawingCase],
    enabled:!!run && !pendingRun && !savedAmpacityDrawing && (savedCandidateDrawing || mountCanvas && needsDrawingInput)
      && (!context.dirty || savedCandidateDrawing) && (!selectionContext || !!fieldCase),
    queryFn:({signal}) => hydrateCaseInputs(caseRun(run!, drawingCase), signal)});
  const loadedDrawingRun = savedAmpacityDrawing ? savedCaseResolution.effectiveRun : preview.result?.view || drawingInput.data || run;
  const drawingRun = selectionContext ? fieldCase && loadedDrawingRun ? caseRun(loadedDrawingRun, fieldCase) : undefined : loadedDrawingRun;
  const savedDrawingCase = (Array.isArray(optionalRecord(drawingRun?.snapshot).cases) ? optionalRecord(drawingRun?.snapshot).cases as unknown[] : []).map(optionalRecord).find(row => row.case_id === drawingCase);
  const drawingDocument = useSavedCanvasInput
    ? canvasDocument
    : optionalRecord(savedDrawingCase?.input).schema_version === 'cablesim.domain/1'
      ? savedDrawingCase!.input as DomainDocument
      : savedCandidateDrawing
        ? undefined
        : canvasDocument;
  // 运行后把导体温度直接标在截面电缆上：选型取当前选中或推荐的候选工况
  const annotations = shownRun && !pendingRun && (!selectionContext || !!fieldCase) ? conductorAnnotations(shownRun, fieldCase) : undefined;
  const shownDefinition = viewingOldInput ? optionalRecord(optionalRecord(run?.snapshot).definition) as StudyDefinition : draft?.definition || study.definition;
  const methodPin = optionalRecord(moduleConfiguration(shownDefinition, module)?.method || shownDefinition.method);
  const pluginEntry = (catalog.data || []).map(optionalRecord).find((row) => text(optionalRecord(row.method).plugin_id) === text(methodPin.plugin_id));
  const capabilityEntry = (Array.isArray(pluginEntry?.capabilities) ? pluginEntry!.capabilities : []).map(optionalRecord).find((cap) => text(cap.id) === text(methodPin.capability));
  const domainEdits = context.domainDraft ? countInputChanges(context.domainDraft.base, context.domainDraft.document, Object.keys(context.domainDraft.fields)) : 0;
  const draftDefinition = context.draft?.definition || study.definition;
  const parameterPaths = Object.values(context.draft?.parameterFields || {}).map(field =>
    (draftDefinition.modules?.[field.module] ? `/modules/${field.module}` : '')
    + (field.crosscheck === undefined ? '/parameters' : `/crosschecks/${field.crosscheck}/parameters`) + field.path);
  const studyEdits = context.draft ? countInputChanges(context.draft.base.definition, draftDefinition, parameterPaths)
    + (context.draft.title !== context.draft.base.title ? 1 : 0) : 0;
  const edits = context.dirty ? Math.max(1, domainEdits + studyEdits + Object.keys(context.moduleInputs).length) : 0;
  // 单一运行身份来源：顶栏、命令栏、结果区、报告按钮、重算按钮、Agent 侧栏统一读取 activeRun。
  const overallRun = optionalRecord(study.raw.latest_run);
  const methodPresentationNotice = useMethodPresentationNotice(study, run ?? (overallRun.id ? overallRun : undefined));
  const presentation = studyPresentation(study, run, edits, context.runError, context.loadingRuns && !run);
  const selectedPresentation = presentation;
  const topbarStatusLabel = activeRun.viewingHistorical && !edits && presentation.code === 'current'
    ? STATUS_WORDS.historical
    : presentation.label;
  const topbarStatusMark = activeRun.viewingHistorical && !edits ? 'historical' : presentation.mark;
  const recalculateTarget = { wid: study.workspace, sid, module: (search.run || module === 'report' ? text(optionalRecord(run?.snapshot).module) : configuredModule) || undefined };
  const onRecalculated = (next: Record<string, unknown>) => { const resultModule = text(optionalRecord(next.snapshot).module) || calculatedModule; return navigate({ params: { sid, module: resultModule, tab: studyEntryTab(resultModule) }, search: { ...currentSearch(), run: text(next.id), case: undefined, delivery: '', generate: false } }); };
  const recalculate = presentation.code === 'outdated' ? <StudyRecalculate value={presentation.staleValue} target={recalculateTarget} disabledReason={context.dirty ? '请先保存修改' : undefined} onComplete={onRecalculated} /> : undefined;
  const methodInfo = {
    name: text(pluginEntry?.name) || displayName(text(methodPin.plugin_id)),
    version: text(methodPin.version),
    hpc: text(optionalRecord(pluginEntry?.execution_policy).backend) === "slurm",
    kind: study.task,
    run: topbarStatusLabel,
  };
  // 快速试算：插件声明 preview 且在本机运行的能力，单次计算的研究查看当前输入时开放（选型、扫描的答案跨候选或样本，不用单工况试算代替）
  async function geometryPreview(document: DomainDocument) {
    if (context.dirty) throw Error('请先保存当前修改，再进行几何试算。');
    geometryRequest.current?.abort();
    const controller = new AbortController(); geometryRequest.current = controller;
    const timer = window.setTimeout(() => controller.abort(), 9000);
    try {
      const parameters = optionalRecord(savedDrawingCase?.parameters);
      const response = await fetch(`/api/workspaces/${encodeURIComponent(study.workspace)}/studies/${encodeURIComponent(sid)}/preview`, {
        method:'POST',headers:{'Content-Type':'application/json'},signal:controller.signal,
        body:JSON.stringify({expected_revision:workspace.revision,expected_study_revision:study.revision,domain:document,
          ...(configuredModule ? {module:configuredModule} : {}), ...(Object.keys(parameters).length ? {parameters} : {})}),
      });
      const body=await response.json();
      if(!response.ok) throw Error(text(optionalRecord(optionalRecord(body).detail).message) || text(optionalRecord(body).detail) || `试算失败（${response.status}）`);
      return optionalRecord(body);
    } catch(error) { if(controller.signal.aborted) throw Error('几何试算已取消或超过 9 秒，草稿保留，可重试。'); throw error; }
    finally { window.clearTimeout(timer); }
  }
  // Collapse duplicate suffixes for display only, never in the saved draft.
  const title = (draft?.title || study.title).replace(/( · 自动收敛){2,}$/u, ' · 自动收敛');
  const projectName = text(optionalRecord(workspace.domain || workspace.scenario).name);
  function currentSearch() {
    return { ...search, workspace: study.workspace };
  }
  function selectCandidate(row: SelectionRow) {
    void navigate({ search: { ...currentSearch(), run: text(run?.id), case: row.id }, replace: true });
  }
  function selectCase(nextCaseId: string) {
    void navigate({ search: { ...currentSearch(), case: nextCaseId }, replace: true });
  }
  // The old generic run links landed type calculations in ampacity/batch.
  // Preserve explicit reports, evidence tabs, model and method deep links.
  const legacyRunEntry = (module === 'ampacity' && tab === 'results' || module === 'batch' && tab === 'space')
    && !hasSavedViewIntent(search);
  const savedEntry = legacyRunEntry ? savedRunEntry(context, search,
    () => void navigate({search:{...currentSearch(),theme:theme === 'light' ? 'dark' : 'light'},replace:true})) : null;
  if (savedEntry) return savedEntry;
  // 方法类页签（方法参数、问询条件、扫描设置）属于“改输入”，放在右侧属性区；底部只留结果类页签
  const methodTab = definition.tabs.find((item) => item.id === "parameters" || item.id === "settings")?.id;
  const dockTabs = definition.tabs.filter((item) => item.id !== methodTab);
  // Keep old deep links, but open the current inspector rather than rendering
  // a second method form in the result dock.
  if (methodTab && tab === methodTab) return <Redirect to="/studies/$sid/$module/$tab" params={{ sid, module, tab: dockTabs[0].id }} search={{ ...currentSearch(), inspector: 'method' }} replace />;
  // The latest run from another module must not make a missing current-module
  // configuration read-only. An explicitly selected historical run stays so.
  const methodHistorical = viewingOldInput && (!!moduleConfiguration(study.definition,module) || !!search.run);
  const methodPanel = !methodTab ? undefined
    : workspaceMethod ? <FieldDescription>方法参数在工作区填写；修改进入草稿，确认后保存。</FieldDescription>
    : module === "sweep" ? <StudySweep run={run} tab="settings" readOnly={methodHistorical} onSelect={inputProps.onSelect} />
      : <StudyMethodForm module={module} historical={methodHistorical}
          savedRun={methodHistorical ? run : undefined}
          definition={methodHistorical ? ((optionalRecord(run?.snapshot).study_definition || optionalRecord(run?.snapshot).definition) as StudyDefinition) : undefined} />;
  // 答案条：先回答这次计算的结论（选型推荐 / 允许电流与最热导体），切换底部页签时保持可见
  const analyses = enabled.filter(key => !moduleBehavior.input.has(key) && key !== 'report' && (key !== 'thermal-field' || calculatedModule === key))
    .map(key => ({value:key,group:'分析模块',label:key === calculatedModule ? (capabilityEntry?.analysis==='ampacity_correction' ? text(capabilityEntry.title) : taskName(study.definition, study.task)) : moduleDefinitions[key]?.label || (key === 'method-compare' ? '方法对比' : key)}));
  const latestRun = optionalRecord(study.raw.latest_run);
  const latestRunId = text(latestRun.id);
  const latestRunModule = activeRun.studyLatestModule;
  const otherModuleLabel = moduleDefinitions[latestRunModule]?.label ||
    analyses.find(item => item.value === latestRunModule)?.label ||
    (latestRunModule === 'method-compare' ? '方法对比' : latestRunModule);
  const moduleEmptyState = !pendingRun && !run && latestRunId && latestRunModule && latestRunModule !== module
    ? <EmptyState
        title="载流量尚未运行"
        description={`本研究最近一次运行在「${otherModuleLabel}」，结果在该模块查看。`}
        action={<Button onClick={() => void navigate({ params: { sid, module: latestRunModule, tab: studyEntryTab(latestRunModule) }, search: { ...currentSearch(), run: latestRunId, case: undefined, compare: '', delivery: '', generate: false } })}>查看该运行</Button>}
      />
    : undefined;
  const answer = pendingRun || !run ? null
    : savedMethod.capability === 'iec-thermal-field' && module !== 'report' ? <FemConclusionBar run={run} />
    : module === "selection" && view && !selectionError ? <StudySelection theme={theme} run={run} selectedId={selectedRow?.id} onSelect={selectCandidate} dirty={context.dirty} part="conclusion" />
    : module === 'ampacity' ? (
      <StudyResults
        run={run}
        caseId={activeRun.caseId}
        onCaseChange={selectCase}
        chosenCircuit={activeResultCircuit}
        onCircuitChange={handleResultCircuitChange}
        onSelect={inputProps.onSelect}
        part="conclusion"
      />
    )
    : moduleBehavior.resultConclusion.has(module) ? <SavedRunConclusion run={run} />
        : null;
  // 命令栏：只放“做什么”——保存、运行、交付；最右侧给出当前状态
  const runnable = moduleBehavior.runnable.has(module) ||
    (module === "method-compare" && (!!study.definition.modules?.["method-compare"] || calculatedModule === "method-compare") && !search.compare);
  const currentAnalysis = module === 'report' || moduleBehavior.input.has(module) ? calculatedModule : module;
  const inputCalculationModule = snapshotInput && savedInputReady
    ? text(optionalRecord(run!.snapshot).module) || rootModule(optionalRecord(optionalRecord(run!.snapshot).definition) as StudyDefinition)
    : calculatedModule;
  const reportReason = !run ? '先运行研究，取得保存结果' : context.dirty ? '先保存修改并重新运行' : activeRun.isHistorical ? '旧结果保持为历史，请先重算' : !['succeeded','partial'].includes(text(run.status)) ? '等待运行成功后生成' : undefined;
  const matchedDelivery = (workspaceDeliveries.data || []).find((book) =>
    Boolean(activeRun.runId) &&
    Array.isArray(optionalRecord(book).sources) &&
    (optionalRecord(book).sources as unknown[]).some(
      (src) => text(optionalRecord(src).run_id) === activeRun.runId,
    ),
  );
  const matchedDeliveryId = text(optionalRecord(matchedDelivery).id);
  const dirtyScopes = new Set<string>();
  if (context.domainDraft?.scope) dirtyScopes.add(context.domainDraft.scope);
  if (context.draft?.definition || Object.keys(context.draft?.parameterFields || {}).length || Object.keys(context.moduleInputs).length)
    dirtyScopes.add("calculation");
  for (const fieldPath of Object.keys(context.domainDraft?.fields || {})) {
    if (fieldPath.startsWith("/cable_types")) dirtyScopes.add("cable");
    else if (fieldPath.startsWith("/load_cases") || fieldPath.startsWith("/criteria")) dirtyScopes.add("conditions");
    else dirtyScopes.add("section");
  }
  const unsavedFieldLabels = [...new Set([
    ...Object.values(context.domainDraft?.fields || {}).map(field => field.spec.label),
    ...Object.values(context.draft?.parameterFields || {}).map(field => text(optionalRecord(field).label) || text(optionalRecord(field).path).split("/").at(-1)),
    ...Object.keys(context.moduleInputs).map(() => "方法输入"),
    ...(context.draft?.title && context.draft.title !== study.title ? ["研究名称"] : []),
  ].filter(Boolean))];
  const effectiveCaseId = activeRun.caseId;
  const effectiveCaseLabel = selectedRow?.name || (run && effectiveCaseId ? savedCaseLabel(run, effectiveCaseId) : "");
  const historicalSnapshotSummary = activeRun.isHistorical
    ? extractRunSnapshotSummary(
        run,
        activeRun.sequence,
        effectiveCaseId,
        (catalog.data || []).map(optionalRecord),
        {
          hydratedRun: historicalCaseInput.data,
          inputLoading: historicalCaseInputEnabled && historicalCaseInput.isPending,
          inputError: Boolean(historicalCaseInput.error),
          caseLabel: effectiveCaseLabel || undefined,
        },
      )
    : null;
  const runInputSummary = module === "batch"
    ? createBatchSnapshotSummary(batchSnapshotQuery.data, run, activeRun.sequence, batchSnapshotQuery.isPending, Boolean(batchSnapshotQuery.error))
    : studyMode === "result" && run
      ? extractRunSnapshotSummary(run, activeRun.sequence, effectiveCaseId, (catalog.data || []).map(optionalRecord), {
        hydratedRun: historicalCaseInput.data,
        inputLoading: historicalCaseInputEnabled && historicalCaseInput.isPending,
        inputError: Boolean(historicalCaseInput.error),
        caseLabel: effectiveCaseLabel || undefined,
      })
      : undefined;
  const activeModuleLabel =
    analyses.find((item) => item.value === currentAnalysis)?.label ||
    definition?.label ||
    study.task;
  const agentContext = formatAgentActiveContext({
    studyTitle: title,
    moduleLabel: activeModuleLabel,
    activeRun: {
      runId: activeRun.runId,
      sequence: activeRun.sequence,
      caseId: effectiveCaseId,
      isHistorical: activeRun.isHistorical,
    },
    caseLabel: effectiveCaseLabel,
  });
  const studyReference = optionalRecord(workspace.study_cable_reference);
  const firstCable = context.domain?.cable_types?.[0];
  const agentModelLabel = text(studyReference.name) ||
    (context.domain && firstCable ? entityLabel(context.domain, firstCable.id) : "—");
  const agentActiveMeta = {
    studyTitle: title,
    modelLabel: agentModelLabel,
    module: activeRun.module,
    moduleLabel: activeModuleLabel,
    runId: activeRun.runId,
    sequence: activeRun.sequence,
    caseId: effectiveCaseId,
    caseLabel: effectiveCaseLabel,
    isHistorical: activeRun.isHistorical,
  };
  const flowSteps = deriveStudyFlowSteps({
    preflightData: preflightSnapshot || localPreflight.data,
    preflightLoading: localPreflight.isPending && !hasCurrentVerifiedRun && !run,
    parameterSchema: optionalRecord(activeContract.data?.parameter_schema),
    currentParameters: optionalRecord(activeConfigForCheck?.parameters),
    hasConfiguration: !!activeConfigForCheck,
    calculationModule: activeModuleForCheck,
    domain: context.domain,
    dirty: context.dirty,
    dirtyScopes,
    run,
    isHistorical: activeRun.isHistorical,
    isStaleRun: activeRun.isStaleRun,
    pendingRun,
    hasCurrentDelivery: !!matchedDeliveryId,
    currentModule: module,
    currentView: canvasView,
    currentInspector: search.inspector || "input",
  });

  function expandInspector() {
    if (useInputPageLayout) {
      setInputInspectorCollapsed(false);
      return;
    }
    const panel = inspectorRef.current;
    if (hasInspector && panel?.isCollapsed()) {
      panel.expand();
      setInspectorCollapsed(panel.isCollapsed());
    }
  }
  function returnToLatestRun() {
    void navigate({
      params: {
        sid,
        module: inputModule ? calculatedModule : module,
        tab: inputModule ? studyEntryTab(calculatedModule) : tab,
      },
      search: { ...currentSearch(), run: "", case: undefined, delivery: "" },
    });
  }
  function handleMissingField(field: string, sourceCalculationModule?: string) {
    const fallbackCalc =
      module === "report" ||
      inputModule ||
      (module === "method-compare" && !study.definition.modules?.["method-compare"])
        ? calculatedModule
        : module;
    const targetCalc =
      sourceCalculationModule && sourceCalculationModule !== "report" && !moduleBehavior.input.has(sourceCalculationModule)
        ? sourceCalculationModule
        : activeModuleForCheck || fallbackCalc;
    const { module: destination, tab: nextTab } = missingInputDestination(
      field,
      targetCalc,
      inputModule ? module : undefined,
    );
    const isParam =
      field.startsWith("/parameters") ||
      field.startsWith("/modules/") ||
      field.startsWith("/crosschecks/") ||
      destination === targetCalc;
    const targetModule =
      destination === "cable" || destination === "conditions"
        ? targetCalc
        : destination;
    const resolvedTab =
      targetModule !== destination ||
      nextTab === "parameters" ||
      nextTab === "settings"
        ? studyEntryTab(targetModule)
        : nextTab;
    const targetWorkspaceMethod =
      isParam &&
      ["thermal-field", "transient", "sheath-losses", "electrothermal"].includes(
        targetModule,
      );
    const shouldExpandInspector =
      destination !== "section" && !targetWorkspaceMethod;
    setCanvasExpanded(true);
    setDockMax(false);
    setPendingInspectorFocus({
      field,
      expand: shouldExpandInspector,
      targetModule,
      targetTab: resolvedTab,
    });
    void navigate({
      params: { sid, module: targetModule, tab: resolvedTab },
      search: {
        ...currentSearch(),
        run: "",
        case: undefined,
        delivery: "",
        ...(destination === "cable"
          ? { view: "cable" as const }
          : destination === "section"
            ? { view: "section" as const }
            : {}),
        inspector: isParam ? "method" : "input",
      },
    });
  }
  function handleSelectFlowStep(step: StudyFlowStep) {
    if (step.firstMissingPath && ["cable", "section", "conditions"].includes(step.id)) {
      setCanvasExpanded(true);
      setDockMax(false);
      const targetModule = step.id as "cable" | "section" | "conditions";
      const targetTab = targetModule === "conditions" ? "inputs" : targetModule === "section" ? "coordinates" : "section";
      setPendingInspectorFocus({
        field: step.firstMissingPath,
        expand: true,
        targetModule,
        targetTab,
      });
      void navigate({
        params: { sid, module: targetModule, tab: targetTab },
        search: {
          ...currentSearch(),
          run: "",
          case: undefined,
          delivery: "",
          view: targetModule === "cable" ? "cable" : "section",
          inspector: "input",
        },
      });
      return;
    }
    if (step.firstMissingPath) {
      handleMissingField(step.firstMissingPath, step.firstMissingModule);
      return;
    }
    if (step.id === "cable") {
      setCanvasExpanded(true);
      setDockMax(false);
      const firstCable = context.domain?.cable_types?.[0]?.id;
      setPendingInspectorFocus({
        field: firstCable ? `/cable_types/${firstCable}/rating/u0` : "",
        expand: true,
        targetModule: "cable",
        targetTab: "section",
      });
      void navigate({
        params: { sid, module: "cable", tab: "section" },
        search: { ...currentSearch(), run: "", case: undefined, delivery: "", view: "cable", inspector: "input" },
      });
      return;
    }
    if (step.id === "section") {
      setCanvasExpanded(true);
      setDockMax(false);
      void navigate({
        params: { sid, module: "section", tab: "coordinates" },
        search: { ...currentSearch(), run: "", case: undefined, delivery: "", view: "section", inspector: "input" },
      });
      return;
    }
    if (step.id === "conditions") {
      const firstLoad = context.domain?.load_cases?.[0];
      const firstCircuit = firstLoad ? Object.keys(firstLoad.currents || {})[0] : "";
      setPendingInspectorFocus({
        field:
          firstLoad && firstCircuit
            ? `/load_cases/${firstLoad.id}/currents/${firstCircuit}`
            : "",
        scrollId:
          firstLoad && firstCircuit ? undefined : "inspector-conditions",
        expand: true,
        targetModule: "conditions",
        targetTab: "inputs",
      });
      void navigate({
        params: { sid, module: "conditions", tab: "inputs" },
        search: { ...currentSearch(), run: "", case: undefined, delivery: "", inspector: "input" },
      });
      return;
    }
    if (step.id === "calculation") {
      const targetTab = studyEntryTab(currentAnalysis);
      if (!run) {
        setPendingInspectorFocus({
          field: "",
          expand: true,
          targetModule: currentAnalysis,
          targetTab,
        });
        void navigate({
          params: { sid, module: currentAnalysis, tab: targetTab },
          search: { ...currentSearch(), inspector: methodPanel ? "method" : "input" },
        });
      } else {
        void navigate({
          params: { sid, module: currentAnalysis, tab: targetTab },
          search: currentSearch(),
        });
      }
      return;
    }
    if (step.id === "delivery") {
      void navigate({
        params: { sid, module: "report", tab: matchedDeliveryId ? "preview" : "content" },
        search: {
          ...currentSearch(),
          run: activeRun.runId,
          delivery: matchedDeliveryId || search.delivery || "",
          generate: false,
        },
      });
    }
  }
  function handleAskAgent(payload: StudyMetricExplainInput) {
    expandInspector();
    setAgentExplain({
      id: `${payload.runId}:${payload.caseId}:${payload.metricName}:${Date.now()}`,
      sequence: activeRun.sequence,
      isHistorical: activeRun.isHistorical,
      ...payload,
    });
    void navigate({
      search: { ...currentSearch(), inspector: "agent" },
      replace: true,
    });
  }

  const startGuideEmptyState =
    module === "ampacity"
      ? (moduleEmptyState ?? (
          <StudyStartGuide
            title="尚无载流量运行"
            guideEnabled={guideEnabled}
            steps={flowSteps}
            onInspectSection={() => handleSelectFlowStep(flowSteps[1])}
            onInspectConditions={() => handleSelectFlowStep(flowSteps[2])}
            onInspectMethod={() => {
              expandInspector();
              void navigate({
                search: { ...currentSearch(), inspector: "method" },
                replace: true,
              });
            }}
            onDismissGuide={() => {
              setGuideEnabled(false);
              const current = preferences();
              savePreferences({ ...current, studyGuide: false });
            }}
          />
        ))
      : undefined;

  const showPostRunNextSteps =
    !pendingRun &&
    !!run &&
    run.integrity === "verified" &&
    ["succeeded", "partial"].includes(text(run.status)) &&
    !inputModule &&
    !["report", "method-compare"].includes(module) &&
    !workspaceMethod;

  const inspectorNode = !hasInspector ? undefined : (
    <WorkbenchInspector
      relationPanel={<RelationPanel kind="study" id={sid} />}
      view={search.inspector === "agent" ? "agent" : methodPanel && search.inspector === "method" ? "method" : "input"}
      agentPanel={
        <AgentPanel
          workspaceId={study.workspace}
          studyId={sid}
          context={agentContext.contextLabel}
          activeRun={agentActiveMeta}
          activeSummary={agentContext.summary}
          explainRequest={agentExplain}
          onClearExplain={() => setAgentExplain(null)}
        />
      }
      onView={(value) => navigate({ search: { ...currentSearch(), inspector: value }, replace: true })}
      methodPanel={methodPanel}
      document={inputModule ? inputDocument : canvasDocument}
      inputWorkspace={inputModule ? { module, tab } : undefined}
      runInputSummary={studyMode === "result" && (run || module === "batch") ? runInputSummary ?? null : undefined}
      runInputSummaryTitle={module === "batch" ? "批量配置与基准快照" : undefined}
      runInputSummaryActionLabel={module === "batch" ? "修改批量配置" : undefined}
      onModifyInputs={() => {
        expandInspector();
        if (module === "batch") {
          void navigate({
            params: { sid, module: "batch", tab: "space" },
            search: { ...currentSearch(), run: "", case: undefined, dataset: "", inspector: "method" },
          });
          return;
        }
        void navigate({
          params: { sid, module: "conditions", tab: "inputs" },
          search: { ...currentSearch(), run: "", case: undefined, delivery: "", inspector: "input" },
        });
      }}
      historical={viewingOldInput}
      inputStatus={viewingOldInput ? savedCaseResolution.status : "ready"}
      onRetryInput={
        viewingOldInput && historicalCaseInputEnabled
          ? () => void historicalCaseInput.refetch()
          : undefined
      }
      selection={inspectorSelection}
      candidate={module === "selection" && selectedRow ? { title: selectedRow.name, groups: selectedProperties(selectedRow) } : undefined}
      method={methodInfo}
      demo={demo}
      activeRun={run}
    />
  );
  const commandActions: CommandAction[] = [
    {id:'save',label:context.dirty?'保存修改':'已保存',icon:'action/save',role:'save',variant:'outline',loading:context.saving,disabledReason:!context.dirty?'工程修改已保存':undefined,onSelect:()=>void context.save()},
    {id:'undo',label:'撤销',icon:'action/undo',priority:70,variant:'ghost',disabledReason:!context.canUndo?'没有可撤销的修改':context.saving?'正在保存':undefined,onSelect:()=>void context.undo()},
    {id:'redo',label:'重做',icon:'action/redo',priority:40,variant:'ghost',disabledReason:!context.canRedo?'没有可重做的修改':context.saving?'正在保存':undefined,onSelect:()=>void context.redo()},
    ...(module==='selection' && canvasDocument ? [{id:'canvas',label:canvasExpanded?'收起布置图':'查看布置图',priority:20,variant:'ghost' as const,onSelect:()=>{
      if (canvasExpanded) {
        setCanvasExpanded(false);
        if (search.view) void navigate({search:{...currentSearch(),view:undefined},replace:true});
      } else {
        setCanvasExpanded(true);
        setDockMax(false);
      }
    }}] : []),
    ...(sectionTable ? [{id:'calculation',label:`返回${moduleDefinitions[inputCalculationModule]?.label || '计算结果'}`,role:'primary' as const,
      disabledReason:snapshotInput && !savedInputReady ? '先读取并核对指定运行的保存输入' : !moduleDefinitions[inputCalculationModule] ? '该保存运行的计算模块尚未支持显示' : undefined,
      onSelect:()=>void navigate({params:{sid,module:inputCalculationModule,tab:studyEntryTab(inputCalculationModule)},search:currentSearch()})}] : []),
    ...(module !== 'report' ? [{id:'report',label:'生成计算书',icon:'result/report',priority:80,variant:'ghost' as const,disabledReason:reportReason,onSelect:()=>void navigate({ params: { sid, module: 'report', tab: 'preview' }, search: { ...currentSearch(), run: text(run?.id), delivery: '', generate: true } })}] : []),
  ];
  const commandBar = <CommandBar label="工程命令" actions={commandActions} status={topbarStatusLabel} leading={<>
        {analyses.length > 1 && <Select label="分析" value={analyses.some(item => item.value === currentAnalysis) ? currentAnalysis : calculatedModule} options={analyses}
          onChange={value => navigate({params:{sid,module:value,tab:value === 'sweep' && !study.definition.modules?.sweep ? 'settings' : value === 'method-compare' && !study.definition.modules?.['method-compare'] ? 'inputs' : studyEntryTab(value)},search:{...currentSearch(),run:'',case:undefined,delivery:'',inspector:value === 'sweep' ? 'method' : 'input'}})} />}
        <PreviewControls preview={preview} />
        {runnable && !snapshotInput && <StudyRunControl
                        key={sid + module}
                        module={inputModule ? calculatedModule : module}
                        currentInput={inputModule ? module : undefined}
                        autoPreflight={search.preflight}
                        onPreflightData={setPreflightSnapshot}
                        onPreflightConsumed={() =>
                          navigate({
                            search: { ...currentSearch(), preflight: false },
                            replace: true,
                          })
                        }
                        onMissing={handleMissingField}
                        onResult={(id, outputModule) =>
                          navigate({
                            params: {
                              sid,
                              module: outputModule,
                              tab: moduleDefinitions[outputModule].tabs[0].id,
                            },
                            search: { ...currentSearch(), run: id, case: undefined, delivery: "" },
                          })
                        }
                      />}
    </>} />;
  return (
    <>
      <Tabs
        value={tab}
        onValueChange={(value) =>
          navigate({
            params: { sid, module, tab: value },
            search: currentSearch(),
          })
        }
      >
        <Suspense fallback={<LoadingState title="正在读取研究模块" />}><AppShell
          title={projectName && title.startsWith(projectName.split(" · ")[0] + " · ") ? title.slice(projectName.split(" · ")[0].length + 3) : title}
          path={projectName}
          status={
            <>
              <StatusMark
                kind={topbarStatusMark}
                label={(demo ? '演示 · ' : '') + topbarStatusLabel}
                detail={
                  <div className="status-actions">
                    <span title={presentation.releaseDetails}>{context.dirty ? `未保存：${unsavedFieldLabels.join("、") || "研究输入"}` : activeRun.isHistorical ? '查看历史结果，可回到最新或在结果区按当前方法重算。' : presentation.reason}</span>
                    {context.draft?.title && context.draft.title !== study.title && <Button
                      variant="ghost"
                      size="compact"
                      onClick={() => setEdit(true)}
                    >
                      修改研究名称
                    </Button>}
                  </div>
                }
              />
              {activeRun.viewingHistorical && (
                <span className="topbar-history-banner" role="status">
                  <span className="status-dot is-running" aria-hidden="true" />
                  <span>{activeRun.historicalBannerLabel}</span>
                  <Button variant="ghost" size="compact" onClick={returnToLatestRun}>
                    回到最新
                  </Button>
                </span>
              )}
              {activeRun.studyLatestInOtherModule && otherModuleLabel && (
                <span className="topbar-study-latest" role="status">
                  研究最近运行：{otherModuleLabel}
                </span>
              )}
            </>
          }
          actions={
            <>
              <Button
                variant="ghost"
                size="compact"
                aria-expanded={!explorerCollapsed}
                aria-controls="explorer"
                aria-label={explorerCollapsed ? "展开工程树" : "收起工程树"}
                onClick={() => {
                  const panel = explorerRef.current;
                  if (!panel) return;
                  if (panel.isCollapsed()) {
                    panel.expand();
                  } else {
                    panel.collapse();
                  }
                  setExplorerCollapsed(panel.isCollapsed());
                }}
              >
                工程树
              </Button>
              {hasInspector && (
                <Button
                  variant="ghost"
                  size="compact"
                  aria-expanded={!effectiveInspectorCollapsed}
                  aria-controls="inspector"
                  aria-label={effectiveInspectorCollapsed ? "展开检查器" : "收起检查器"}
                  onClick={() => {
                    if (useInputPageLayout) {
                      setInputInspectorCollapsed((value) => !value);
                      return;
                    }
                    const panel = inspectorRef.current;
                    if (!panel) return;
                    if (panel.isCollapsed()) {
                      panel.expand();
                    } else {
                      panel.collapse();
                    }
                    setInspectorCollapsed(panel.isCollapsed());
                  }}
                >
                  检查器
                </Button>
              )}
            </>
          }
          command={
            <>
              {commandBar}
              <StudyFlowBar
                steps={flowSteps}
                mode={studyMode}
                reportDisabledReason={reportReason}
                onModeChange={(nextMode) => {
                  if (nextMode === studyMode) return;
                  if (nextMode === "report") {
                    void navigate({
                      params: { sid, module: "report", tab: "preview" },
                      search: { ...currentSearch(), run: activeRun.runId, delivery: "", generate: true },
                    });
                    return;
                  }
                  if (nextMode === "input") {
                    if (!moduleBehavior.input.has(module) && module !== "report") {
                      lastResultSelection.current = {
                        studyId: sid,
                        selection: {
                          module,
                          run: search.run,
                          case: search.case || "",
                          view: search.view,
                        },
                      };
                    }
                    setCanvasExpanded(true);
                    setDockMax(false);
                    setInputInspectorCollapsed(false);
                    expandInspector();
                    void navigate({
                      params: { sid, module: "section", tab: "coordinates" },
                      search: { ...currentSearch(), run: "", case: undefined, delivery: "", view: "section", inspector: "input" },
                    });
                  } else {
                    const restored = restoreStudyResultSelection(
                      lastResultSelection.current?.studyId === sid
                        ? lastResultSelection.current.selection
                        : null,
                      { calculatedModule, resultModules, runs },
                    );
                    lastResultSelection.current = { studyId: sid, selection: restored };
                    void navigate({
                      params: { sid, module: restored.module, tab: studyEntryTab(restored.module) },
                      search: {
                        ...currentSearch(),
                        run: restored.run,
                        case: restored.case || undefined,
                        view: restored.view,
                        delivery: "",
                        generate: false,
                      },
                    });
                  }
                }}
                onSelectStep={handleSelectFlowStep}
                onFocusMissing={handleMissingField}
              />
            </>
          }
          onGlobalNavigate={(label) =>
            label === "首页"
              ? navigate({ to: "/", search: { theme } })
              : label === "研究"
                ? navigate({ to: "/studies", search: { theme } })
                : context.notice(`${label}即将迁移`)
          }
          onUnavailable={context.notice}
          theme={theme}
          onTheme={() =>
            navigate({
              search: {
                ...search,
                theme: theme === "light" ? "dark" : "light",
              },
              replace: true,
            })
          }
          customBody={
            <ResizablePanelGroup
              key={showResizableInspector ? "3pane" : "2pane"}
              id={showResizableInspector ? "study-workspace-3pane" : "study-workspace-2pane"}
              orientation="horizontal"
              className="workbench-frame study-resizable-frame"
              defaultLayout={panelLayout.defaultLayout}
              onLayoutChange={(layout) => {
                if (typeof layout.explorer === "number") {
                  setExplorerCollapsed(explorerRef.current ? explorerRef.current.isCollapsed() : layout.explorer === 0);
                }
                if (typeof layout.inspector === "number") {
                  setInspectorCollapsed(inspectorRef.current ? inspectorRef.current.isCollapsed() : layout.inspector === 0);
                }
              }}
              onLayoutChanged={(layout, meta) => {
                panelLayout.onLayoutChanged(layout, meta);
                if (typeof layout.explorer === "number") {
                  setExplorerCollapsed(explorerRef.current ? explorerRef.current.isCollapsed() : layout.explorer === 0);
                }
                if (typeof layout.inspector === "number") {
                  setInspectorCollapsed(inspectorRef.current ? inspectorRef.current.isCollapsed() : layout.inspector === 0);
                }
              }}
            >
              <ResizablePanel
                panelRef={explorerRef}
                id="explorer"
                defaultSize="17%"
                minSize={176}
                maxSize={340}
                collapsible
                collapsedSize={0}
                inert={explorerCollapsed || undefined}
                onResize={(size) => setExplorerCollapsed(explorerRef.current ? explorerRef.current.isCollapsed() : size.inPixels < 4)}
              >
                <ProjectExplorer workspaceId={study.workspace} projectName={projectName} document={savedCandidateDrawing ? drawingDocument : canvasDocument} modelLabel={savedCandidateDrawing ? '保存候选模型（只读）' : viewingOldInput ? '历史运行模型' : independentInput ? '本研究模型（独立输入）' : '工程模型'} activeStudy={sid} activeRow={study} activeState={presentation} activeModelSearch={selectionContext && run && fieldCase ? { run: text(run.id), case: fieldCase } : undefined} view={showCanvas ? canvasView : ""} theme={theme} onCreate={() => setCreating(true)} />
              </ResizablePanel>
              <ResizableHandle id="study-explorer-handle" aria-label="调整工程树宽度" />
              <ResizablePanel
                id="workspace"
                defaultSize={showResizableInspector ? "59%" : "83%"}
                minSize={useInputPageLayout ? 360 : 720}
              >
                <main className="main-content">
          {useInputPageLayout ? (
            <div className={`workbench study-workbench ${showCanvas ? "" : "workbench-no-canvas"}`} data-analysis={module} data-mode={studyMode} data-canvas={showCanvas && canvasMax ? 'max' : undefined}>
              <InputPageLayout
                className="study-input-layout"
                canvasLabel="模型"
                inspectorLabel="研究参数检查器"
                inspectorId="inspector"
                inspectorCollapsed={inputInspectorCollapsed}
                canvas={mountCanvas ? (
                  <section className="workbench-canvas study-input-canvas" aria-label="模型">
                    <div className="workbench-views study-canvas-toolbar" role="toolbar" aria-label="视图与绘图工具">
                      <div className="study-view-switch" role="group" data-slot="toggle-group" aria-label="模型视图">
                      {([["field", "calc/thermal-field", missingTemperatureField ? "温度场 · 无数据" : fieldView?.kind === "iec" ? "土壤温度场" : "温度场"], ...modelViews.map(item => [item.id, item.icon, item.label]), ["three", "result/field", "三维"]] as ["field" | "section" | "cable" | "three", string, string][]).map(([value, icon, label]) => (
                        <Button key={value} type="button" size="compact" variant="ghost" aria-label={label} title={label} disabled={value === 'field' && missingTemperatureField} aria-pressed={canvasView === value} onClick={() => navigate({ search: { ...currentSearch(), view: value }, replace: true })}>
                          <Icon name={icon} /><span className="study-view-label">{label}</span>
                        </Button>
                      ))}
                      </div>
                      <Button size="compact" variant="ghost" className="study-model-size" aria-pressed={canvasMax} onClick={() => setCanvasMax(value => !value)}>{canvasMax ? '还原模型布局' : '放大模型'}</Button>
                      <div data-drawing-toolbar-slot />
                      {canvasView==='field' && fieldView?.kind==='fem' && <Button size="compact" variant="ghost" onClick={()=>setFullFieldDomain(value=>!value)}>{fullFieldDomain ? '对准电缆区域' : '适配全域'}</Button>}
                    </div>
                    {canvasView === 'three' && !!run?.id && !!reportImage?.runId && reportImage.runId === run.id && <div className="study-report-image-status"><StatusMark kind="saved" label="三维图已选入计算书" /></div>}
                    {canvasView === "field" && fieldView ? (
                      <div className="study-field-slot" data-run-id={text((needsFieldProjection ? fieldRun : shownRun)?.id)} data-case-id={text(fieldView.case.case_id)} data-field-digest={text(optionalRecord(fieldView.case.artifact_digests)['x-cablesim.temperature-field'])}><FieldView
                        label={fieldView.kind === "iec" ? `土壤温度场（IEC 解析） · ${fieldLoadLabel(fieldView.case)}` : "温度场"}
                        key={`${activeRunKey}:${fullFieldDomain ? 'full-domain' : 'cable-region'}`}
                        points={focusedField!.points}
                        triangles={focusedField!.triangles}
                        values={focusedField!.values}
                        samplePoint={optionalRecord(fieldView.field.convergence).display_decimated === true ? async point => {
                          const value = await hpcJson(`/workspaces/${text(run?.workspace)}/fields/${text(run?.id)}/sample?case_id=${encodeURIComponent(text(fieldView.case.case_id))}`, {
                            method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify([point])});
                          const kelvin = numeric((Array.isArray(value.temperature_k) ? value.temperature_k : [])[0]);
                          if (kelvin === null) throw Error('该取样点没有有效温度，请选择计算域内的位置。');
                          return kelvin - 273.15;
                        } : undefined}
                        maskObjects={fieldView.kind === "iec"}
                        circles={fieldView.excluded.length
                          ? fieldView.excluded.map((region) => ({ x: region.x, z: region.z, r: region.r, label: canvasDocument ? entityLabel(canvasDocument, region.label) : region.label }))
                          : (fieldView.geometry?.cables || []).map((cable) => ({ x: cable.x, z: cable.z, r: cable.shape.radiusM, label: cable.label }))}
                        groundZ={fieldView.geometry ? 0 : undefined}
                        hotspot={{ point: fieldView.hotspot.point, value: fieldView.hotspot.temperature - 273.15, label: fieldView.kind === "iec" ? "土壤最高" : "最高" }}
                        limit={conductorLimit === undefined || fieldView.kind === "iec" ? undefined : { value: conductorLimit, label: `${conductorLimit.toFixed(0)} 限值` }}
                      />
                      {fieldView.kind === "iec" && <FieldDescription className="field-basis" title={`${fieldLoadLabel(fieldView.case)}的保存温度场；允许电流是温限下的能力。查看额定温升，请按允许电流另行运行。${fieldView.limitations.join("；")}`}>{fieldLoadLabel(fieldView.case)} · 额定温升需按允许电流另行运行</FieldDescription>}
                      </div>
                    ) : canvasView === 'field' && needsFieldProjection && fieldProjection.isPending ? <LoadingState title="正在读取保存场图" />
                      : canvasView === 'field' && fieldProjection.error ? <ErrorState title="场图读取失败" description={message(fieldProjection.error)} action={<Button onClick={() => void fieldProjection.refetch()}>重新读取</Button>} />
                      : canvasView === 'field' ? <InlineEmpty title="该工况没有温度场" />
                      : useSavedCanvasInput && savedCaseResolution.status === "loading" ? <LoadingState title="正在读取该工况保存输入" />
                      : useSavedCanvasInput && savedCaseResolution.status === "unavailable" ? <ErrorState title="该工况输入未取得" description="保存工况输入缺失或未通过摘要核验，不能显示基础模型作为替代。" action={historicalCaseInputEnabled ? <Button onClick={() => void historicalCaseInput.refetch()}>重新读取</Button> : undefined} />
                      : needsDrawingInput && drawingInput.isFetching && !drawingInput.data ? <LoadingState title="正在读取保存工况的模型输入" />
                      : needsDrawingInput && drawingInput.error ? <ErrorState description={message(drawingInput.error)} action={<Button onClick={() => void drawingInput.refetch()}>重新读取</Button>} />
                      : savedCandidateDrawing && !drawingDocument ? <ErrorState title="保存候选模型不可用" description="所选工况没有可核对的模型输入，不能显示当前工程作为替代。" action={<Button onClick={() => void drawingInput.refetch()}>重新读取</Button>} /> : (
                      <StudyDrawing document={savedCandidateDrawing ? drawingDocument! : canvasView === 'cable' || context.dirty ? canvasDocument! : drawingDocument!} historical={viewingOldInput} readOnly={canvasReadOnly} kind={canvasView === "cable" ? "cable" : canvasView === "three" ? "scene" : "section"} run={drawingRun} fieldCase={drawingCase} onSelect={inputProps.onSelect} annotations={annotations}
                        preview={capabilityEntry?.preview === true && !methodInfo.hpc && !canvasReadOnly && !independentInput ? geometryPreview : undefined}
                        onPropose={canvasReadOnly || independentInput ? undefined : changes => { if(context.dirty) throw Error('请先保存当前修改，再审核几何方案。'); setGeometryProposal({changes,revision:Number(workspace.revision),studyRevision:study.revision}); }} onExport={async image => {
                        if (!run || context.dirty || image.metadata.field?.provisional || image.metadata.field?.runId !== run.id) throw Error('请从所选保存运行的三维结果导出，试算图不能进入计算书。');
                        setReportImage({runId: text(run.id), image});
                        downloadBlob(image.blob, '三维视图.png');
                      }} />
                    )}
                  </section>
                ) : (
                  <InlineEmpty title="当前输入视图没有可预览模型" />
                )}
                inspector={inspectorNode}
                trialBar={
                  <StudyCanvasPreview
                    preview={preview}
                    saved={run?.headlines || (overallRun.id === run?.id ? overallRun.headlines : undefined)}
                    caseId={activeRun.caseId}
                    dirty={context.dirty}
                    currentSaved={!!run && ["succeeded", "partial"].includes(text(run.status)) && !context.dirty && !activeRun.isHistorical && !activeRun.isStaleRun && run.integrity === "verified"}
                    onViewResults={() => void navigate({ params: { sid, module: calculatedModule, tab: studyEntryTab(calculatedModule) }, search: { ...currentSearch(), run: preview.result ? "" : activeRun.runId, case: undefined, delivery: "" } })}
                    onPreflight={() => void navigate({ params: { sid, module: calculatedModule, tab: studyEntryTab(calculatedModule) }, search: { ...currentSearch(), run: "", case: undefined, delivery: "", preflight: true } })}
                  />
                }
              />
            </div>
          ) : (
          <div className={`workbench study-workbench ${showCanvas ? "" : "workbench-no-canvas"} ${answer || preview.result || preview.error ? "has-answer" : ""}`} data-analysis={module} data-mode={studyMode} data-dock={studyMode === "result" && dockMax ? "max" : undefined} data-canvas={showCanvas && canvasMax ? 'max' : undefined}>
          {studyMode === "result" && (answer || preview.result || preview.error) && <section className="answer-bar" aria-label="结论">{answer}<PreviewStrip preview={preview} saved={run?.headlines || (overallRun.id === run?.id ? overallRun.headlines : undefined)} /></section>}
          {mountCanvas && (
            <section className="workbench-canvas" aria-label="模型">
              <div className="workbench-views study-canvas-toolbar" role="toolbar" aria-label="视图与绘图工具">
                <div className="study-view-switch" role="group" data-slot="toggle-group" aria-label="模型视图">
                {([["field", "calc/thermal-field", missingTemperatureField ? "温度场 · 无数据" : fieldView?.kind === "iec" ? "土壤温度场" : "温度场"], ...modelViews.map(item => [item.id, item.icon, item.label]), ["three", "result/field", "三维"]] as ["field" | "section" | "cable" | "three", string, string][]).map(([value, icon, label]) => (
                  <Button key={value} type="button" size="compact" variant="ghost" aria-label={label} title={label} disabled={value === 'field' && missingTemperatureField} aria-pressed={canvasView === value} onClick={() => navigate({ search: { ...currentSearch(), view: value }, replace: true })}>
                    <Icon name={icon} /><span className="study-view-label">{label}</span>
                  </Button>
                ))}
                </div>
                <Button size="compact" variant="ghost" className="study-model-size" aria-pressed={canvasMax} onClick={() => setCanvasMax(value => !value)}>{canvasMax ? '还原模型布局' : '放大模型'}</Button>
                <div data-drawing-toolbar-slot />
                {canvasView==='field' && fieldView?.kind==='fem' && <Button size="compact" variant="ghost" onClick={()=>setFullFieldDomain(value=>!value)}>{fullFieldDomain ? '对准电缆区域' : '适配全域'}</Button>}
              </div>
              {canvasView === 'three' && !!run?.id && !!reportImage?.runId && reportImage.runId === run.id && <div className="study-report-image-status"><StatusMark kind="saved" label="三维图已选入计算书" /></div>}
              {canvasView === "field" && fieldView ? (
                <div className="study-field-slot" data-run-id={text((needsFieldProjection ? fieldRun : shownRun)?.id)} data-case-id={text(fieldView.case.case_id)} data-field-digest={text(optionalRecord(fieldView.case.artifact_digests)['x-cablesim.temperature-field'])}><FieldView
                  label={fieldView.kind === "iec" ? `土壤温度场（IEC 解析） · ${fieldLoadLabel(fieldView.case)}` : "温度场"}
                  key={`${activeRunKey}:${fullFieldDomain ? 'full-domain' : 'cable-region'}`}
                  points={focusedField!.points}
                  triangles={focusedField!.triangles}
                  values={focusedField!.values}
                  samplePoint={optionalRecord(fieldView.field.convergence).display_decimated === true ? async point => {
                    const value = await hpcJson(`/workspaces/${text(run?.workspace)}/fields/${text(run?.id)}/sample?case_id=${encodeURIComponent(text(fieldView.case.case_id))}`, {
                      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify([point])});
                    const kelvin = numeric((Array.isArray(value.temperature_k) ? value.temperature_k : [])[0]);
                    if (kelvin === null) throw Error('该取样点没有有效温度，请选择计算域内的位置。');
                    return kelvin - 273.15;
                  } : undefined}
                  maskObjects={fieldView.kind === "iec"}
                  circles={fieldView.excluded.length
                    ? fieldView.excluded.map((region) => ({ x: region.x, z: region.z, r: region.r, label: canvasDocument ? entityLabel(canvasDocument, region.label) : region.label }))
                    : (fieldView.geometry?.cables || []).map((cable) => ({ x: cable.x, z: cable.z, r: cable.shape.radiusM, label: cable.label }))}
                  groundZ={fieldView.geometry ? 0 : undefined}
                  hotspot={{ point: fieldView.hotspot.point, value: fieldView.hotspot.temperature - 273.15, label: fieldView.kind === "iec" ? "土壤最高" : "最高" }}
                  // IEC 解析场只有土壤区域，导体温限画在色标上没有意义
                  limit={conductorLimit === undefined || fieldView.kind === "iec" ? undefined : { value: conductorLimit, label: `${conductorLimit.toFixed(0)} 限值` }}
                />
                {fieldView.kind === "iec" && <FieldDescription className="field-basis" title={`${fieldLoadLabel(fieldView.case)}的保存温度场；允许电流是温限下的能力。查看额定温升，请按允许电流另行运行。${fieldView.limitations.join("；")}`}>{fieldLoadLabel(fieldView.case)} · 额定温升需按允许电流另行运行</FieldDescription>}
                </div>
              ) : canvasView === 'field' && needsFieldProjection && fieldProjection.isPending ? <LoadingState title="正在读取保存场图" />
                : canvasView === 'field' && fieldProjection.error ? <ErrorState title="场图读取失败" description={message(fieldProjection.error)} action={<Button onClick={() => void fieldProjection.refetch()}>重新读取</Button>} />
                : canvasView === 'field' ? <InlineEmpty title="该工况没有温度场" />
                : useSavedCanvasInput && savedCaseResolution.status === "loading" ? <LoadingState title="正在读取该工况保存输入" />
                : useSavedCanvasInput && savedCaseResolution.status === "unavailable" ? <ErrorState title="该工况输入未取得" description="保存工况输入缺失或未通过摘要核验，不能显示基础模型作为替代。" action={historicalCaseInputEnabled ? <Button onClick={() => void historicalCaseInput.refetch()}>重新读取</Button> : undefined} />
                : needsDrawingInput && drawingInput.isFetching && !drawingInput.data ? <LoadingState title="正在读取保存工况的模型输入" />
                : needsDrawingInput && drawingInput.error ? <ErrorState description={message(drawingInput.error)} action={<Button onClick={() => void drawingInput.refetch()}>重新读取</Button>} />
                : savedCandidateDrawing && !drawingDocument ? <ErrorState title="保存候选模型不可用" description="所选工况没有可核对的模型输入，不能显示当前工程作为替代。" action={<Button onClick={() => void drawingInput.refetch()}>重新读取</Button>} /> : (
                <StudyDrawing document={savedCandidateDrawing ? drawingDocument! : canvasView === 'cable' || context.dirty ? canvasDocument! : drawingDocument!} historical={viewingOldInput} readOnly={canvasReadOnly} kind={canvasView === "cable" ? "cable" : canvasView === "three" ? "scene" : "section"} run={drawingRun} fieldCase={drawingCase} onSelect={inputProps.onSelect} annotations={annotations}
                  preview={capabilityEntry?.preview === true && !methodInfo.hpc && !canvasReadOnly && !independentInput ? geometryPreview : undefined}
                  onPropose={canvasReadOnly || independentInput ? undefined : changes => { if(context.dirty) throw Error('请先保存当前修改，再审核几何方案。'); setGeometryProposal({changes,revision:Number(workspace.revision),studyRevision:study.revision}); }} onExport={async image => {
                  if (!run || context.dirty || image.metadata.field?.provisional || image.metadata.field?.runId !== run.id) throw Error('请从所选保存运行的三维结果导出，试算图不能进入计算书。');
                  setReportImage({runId: text(run.id), image});
                  downloadBlob(image.blob, '三维视图.png');
                }} />
              )}
            </section>
          )}
          {showCanvas && <WorkbenchSplitter kind="study" />}
          <section className="workbench-dock" aria-label="计算结果">
            <div className="workbench-dock-bar">
              <TabsList aria-label={`${definition.label}页签`}>
                {dockTabs.map((item) => (
                  <TabsTrigger key={item.id} value={item.id}>
                    {item.label}
                  </TabsTrigger>
                ))}
              </TabsList>
              <span className="spacer" />
              <Button size="compact" variant="ghost" onClick={() => setRecords(true)}><Icon name="action/history" />运行记录</Button>
              {showCanvas && <IconButton variant="ghost" icon={dockMax ? "action/chevron-down" : "action/chevron-up"} label={dockMax ? "还原结果面板" : "放大结果面板"} onClick={() => setDockMax(!dockMax)} />}
            </div>
          <TabsContent value={tab} className="workbench-dock-body">
          {methodPresentationNotice && <InformationNotice title="方法说明已更新" description={methodPresentationNotice.description} onDismiss={methodPresentationNotice.dismiss} />}
          {(selectedPresentation.historical || activeRun.isHistorical || context.dirty) && run && (
            <div className="study-history-line" role="status">
              <span title={selectedPresentation.releaseDetails}>
                {context.dirty
                  ? '已显示保存结果；修改尚未保存'
                  : selectedPresentation.historical
                    ? selectedPresentation.reason
                    : `${activeRun.historicalBannerLabel} · 输入与结果已固定封存`}
              </span>
              {recalculate}
            </div>
          )}
          {activeRun.isHistorical && historicalSnapshotSummary && (
            <RunSnapshotSummaryCard
              summary={historicalSnapshotSummary}
              onReturnToLatest={activeRun.canReturnToLatest ? returnToLatestRun : undefined}
            />
          )}
          {!!context.saveError && (
            <ErrorState
              title="保存失败，编辑保留"
              description={message(context.saveError)}
            />
          )}
          {selectionError ? <ErrorState title="保存候选无法核对" description={message(selectionError)}
            action={<Button onClick={() => void navigate({ params: { sid, module: 'selection', tab: 'results' }, search: { ...currentSearch(), case: undefined } })}>返回候选结果</Button>} />
          : workspaceMethod ? <div className="study-method-workspace" aria-label="有限元方法参数">
            <h3 className="study-parameters-heading">本次计算参数</h3>
            <FieldDescription>先核对网格、计算域、材料来源和热边界；数值求解选项在“高级参数”。</FieldDescription>
            <StudyMethodForm module={module} historical={methodHistorical} savedRun={methodHistorical ? run : undefined}
              definition={methodHistorical ? ((optionalRecord(run?.snapshot).study_definition || optionalRecord(run?.snapshot).definition) as StudyDefinition) : undefined} />
          </div> : inputModule && !snapshotInput ? (
            module === "cable" ? (
              <CableInputs {...inputProps} />
            ) : module === "conditions" ? (
              <ConditionsInputs {...inputProps} />
            ) : (
              <SectionInputs {...inputProps} />
            )
          ) : context.loadingRuns ? (
            <LoadingState title="正在读取运行记录" />
          ) : context.runError ? (
            <ErrorState
              description={message(context.runError)}
              action={<Button onClick={context.refresh}>重新读取</Button>}
            />
          ) : search.run && !run ? (
            <ErrorState description="指定运行不存在或不属于此研究。" />
          ) : pendingRun && tab !== "parameters" ? (
            <LoadingState title="运行尚未完成" />
          ) : candidateInput ? (
            !selectedRow ? <InlineEmpty title="该运行没有推荐候选，请返回结果选择要查看的型号。" />
            : sectionInputError ? <ErrorState title="候选输入读取失败" description={message(sectionInputError)}
              action={<Button onClick={() => void sectionCaseInput.refetch()}>重新读取</Button>} />
            : !sectionCaseInput.data ? <LoadingState title="正在读取候选的保存输入" />
            : <div className="study-saved-candidate-input" data-run-id={text(run?.id)} data-case-id={fieldCase}
                data-input-digest={text(optionalRecord(sectionCase?.input_ref).sha256) || undefined}>
                <FieldDescription>保存候选 · {selectedRow.name}</FieldDescription>
                <SectionInputs {...inputProps} />
              </div>
          ) : inputModule ? (
            run?.integrity !== "verified" ? (
              <ErrorState description="固定运行输入未通过完整性校验" />
            ) : snapshotInput && savedCaseResolution.status === "loading" ? (
              <LoadingState title="正在读取该工况保存输入" />
            ) : snapshotInput && savedCaseResolution.status === "unavailable" ? (
              <ErrorState
                title="该工况输入未取得"
                description="保存工况输入缺失或未通过摘要核验，不能显示基础模型作为替代。"
                action={
                  historicalCaseInputEnabled ? (
                    <Button onClick={() => void historicalCaseInput.refetch()}>
                      重新读取
                    </Button>
                  ) : undefined
                }
              />
            ) : module === "cable" ? (
              <CableInputs {...inputProps} />
            ) : module === "conditions" ? (
              <ConditionsInputs {...inputProps} />
            ) : (
              <SectionInputs {...inputProps} />
            )
          ) : [
              "ampacity",
              "thermal-field",
              "transient",
              "sheath-losses",
              "electrothermal",
            ].includes(module) && tab === "parameters" ? (
            <StudyMethodForm
              module={module}
              historical={!!search.run}
              definition={
                search.run
                  ? ((optionalRecord(run?.snapshot).study_definition ||
                      optionalRecord(run?.snapshot)
                        .definition) as StudyDefinition)
                  : undefined
              }
            />
          ) : ["selection", "ampacity", "sweep"].includes(module) && tab === "validation" ? (
            <StudyValidation run={run} />
          ) : ["selection", "ampacity"].includes(module) && tab === "detail" ? (
            <StudyHeatDetail
              key={`${run?.id || "none"}-${activeRun.caseId}`}
              run={run}
              cases={(view?.rows || []).map((row) => ({ id: row.id, label: row.name }))}
              initialCase={activeRun.caseId}
              onCaseChange={selectCase}
            />
          ) : !run && ["transient", "sheath-losses"].includes(module) && !moduleConfiguration(study.definition, module) ? (
            <SimulationSetup module={module} />
          ) : module === "transient" && tab === "history" ? (
            <StudyNativeArtifact run={run} kind="history" />
          ) : module === "sheath-losses" && tab === "losses" ? (
            <StudyNativeArtifact run={run} kind="losses" />
          ) : module === 'thermal-field' && run && tab === 'results' ? (
            <FemSavedComparison run={run} />
          ) : ["thermal-field", "electrothermal", "transient"].includes(module) && !run ? (
            <SimulationSetup module={module} />
          ) : ["thermal-field", "electrothermal", "transient"].includes(
              module,
            ) && tab !== "results" ? (
            <StudyTemperature
              run={run}
              caseId={activeRun.caseId}
              tab={tab}
              onSelect={inputProps.onSelect}
            />
          ) : [
              "ampacity",
              "transient",
              "sheath-losses",
              "electrothermal",
            ].includes(module) ? (
            <StudyResults
              run={run}
              module={module}
              caseId={activeRun.caseId}
              onCaseChange={selectCase}
              chosenCircuit={activeResultCircuit}
              onCircuitChange={handleResultCircuitChange}
              onSelect={inputProps.onSelect}
              onAskAgent={handleAskAgent}
              part="details"
              emptyState={startGuideEmptyState}
            />
          ) : module === "selection" && tab === "results" ? (
            selectionError ? (
              <ErrorState
                title="选型结果不可用"
                description={message(selectionError)}
              />
            ) : run ? (
              <StudySelection
                theme={theme}
                run={run}
                selectedId={selectedRow?.id}
                onSelect={selectCandidate}
                dirty={context.dirty}
                part="details"
              />
            ) : (
              <InlineEmpty title="尚未运行，预检后比较候选。" />
            )
          ) : module === "selection" && tab === "settings" ? (
            <StudyMethodForm module="selection" historical={!!search.run} />
          ) : module === "hybrid" ? (
            <StudyHybrid key={study.id} run={run} tab={tab} />
          ) : module === "sweep" ? (
            <StudySweep run={run} tab={tab} readOnly={!!search.run} onSelect={inputProps.onSelect} />
          ) : module === "batch" ? (
            <StudyBatch tab={tab} readOnly={!!search.run} datasetId={search.dataset || ""} onDataset={id => navigate({ params: { sid, module: "batch", tab: "results" }, search: { ...currentSearch(), dataset: id, run: "", case: undefined } })} onSelect={inputProps.onSelect} />
          ) : module === "method-compare" ? (
            (study.definition.modules?.["method-compare"]?.method.capability || (calculatedModule === "method-compare" ? study.definition.method.capability : "")) === "physics-comparison" ? <StudyPhysicsComparison run={run} tab={tab} readOnly={!!search.run} /> : <StudyCompare run={run} tab={tab} readOnly={!!search.run} selectedRuns={search.compare || ""} onAskAgent={handleAskAgent} onComparison={compare => navigate({ params: { sid, module: "method-compare", tab: "inputs" }, search: { ...currentSearch(), compare, run: "", case: undefined } })} />
          ) : module === "simulation" ? (
            <StudySimulation run={run} tab={tab} readOnly={!!search.run} />
          ) : module === "report" ? (
            <StudyReport
              wid={study.workspace}
              sid={sid}
              run={run}
              did={search.delivery}
              tab={tab}
              dirty={context.dirty}
              calculationLabel={moduleDefinitions[calculatedModule].label}
              onReturnToCalculation={() => void navigate({
                params: { sid, module: calculatedModule, tab: studyEntryTab(calculatedModule) },
                search: { ...currentSearch(), run: '', case: undefined, delivery: '', generate: false, preflight: false },
              })}
              cadImage={reportImage && reportImage.runId === run?.id ? reportImage.image : undefined}
              runs={runs}
              autoGenerate={search.generate}
              onGenerateConsumed={() =>
                navigate({
                  search: { ...currentSearch(), generate: false },
                  replace: true,
                })
              }
              onDelivery={(id) => {
                void workspaceDeliveries.refetch();
                return navigate({ search: previous => ({ ...previous, delivery: id, generate: false }), replace: true });
              }}
            />
          ) : (
            <EmptyState
              title={`${definition.label}尚未接入`}
              description="当前模块没有可用的呈现能力。"
            />
          )}
          {showPostRunNextSteps && (
            <StudyNextSteps
              reportDisabledReason={reportReason}
              onReport={() =>
                void navigate({
                  params: { sid, module: "report", tab: "preview" },
                  search: {
                    ...currentSearch(),
                    run: activeRun.runId,
                    delivery: "",
                    generate: true,
                  },
                })
              }
              onSweep={
                enabled.includes("sweep") && module !== "sweep"
                  ? () => {
                      expandInspector();
                      void navigate({
                        params: {
                          sid,
                          module: "sweep",
                          tab: study.definition.modules?.sweep
                            ? studyEntryTab("sweep")
                            : "curve",
                        },
                        search: {
                          ...currentSearch(),
                          run: "",
                          case: undefined,
                          delivery: "",
                          inspector: "method",
                        },
                      });
                    }
                  : undefined
              }
              onCompare={
                enabled.includes("method-compare")
                  ? () =>
                      void navigate({
                        params: {
                          sid,
                          module: "method-compare",
                          tab: "inputs",
                        },
                        search: {
                          ...currentSearch(),
                          run: "",
                          case: undefined,
                          delivery: "",
                        },
                      })
                  : undefined
              }
            />
          )}
          </TabsContent>
          </section>
          </div>
          )}
                </main>
              </ResizablePanel>
              {showResizableInspector && (
                <>
                  <ResizableHandle id="study-inspector-handle" aria-label="调整检查器宽度" />
                  <ResizablePanel
                    panelRef={inspectorRef}
                    id="inspector"
                    defaultSize="24%"
                    minSize={240}
                    maxSize={440}
                    collapsible
                    collapsedSize={0}
                    inert={inspectorCollapsed || undefined}
                    onResize={(size) => setInspectorCollapsed(inspectorRef.current ? inspectorRef.current.isCollapsed() : size.inPixels < 4)}
                  >
                    {inspectorNode}
                  </ResizablePanel>
                </>
              )}
            </ResizablePanelGroup>
          }
        /></Suspense>
      </Tabs>
      <Dialog
        open={edit}
        onOpenChange={setEdit}
        title="研究名称"
        description="修改保留为该研究的草稿，Ctrl+S 保存。"
        initialFocus="form"
        actions={
          <>
            <Button
              onClick={() => {
                context.discard();
                setEdit(false);
              }}
            >
              取消修改
            </Button>
            <Button variant="primary" onClick={() => setEdit(false)}>
              保留草稿
            </Button>
          </>
        }
      >
        <Field>
          <FieldLabel htmlFor="study-rename-input">研究名称</FieldLabel>
          <Input
            id="study-rename-input"
            maxLength={120}
            value={title}
            disabled={context.saving}
            onChange={(event) => context.editTitle(event.target.value)}
          />
        </Field>
      </Dialog>
      <AddStudyDialog open={creating} onOpenChange={setCreating} theme={theme} workspaceId={study.workspace} projectName={projectName} sourceStudyId={study.id} />
      <StudyGeometryProposal proposal={geometryProposal} onClose={()=>setGeometryProposal(undefined)} />
      <RunRecordsDrawer
        workspace={study.workspace}
        studyId={sid}
        ordinals={context.runOrdinals}
        disabledReason={context.dirty ? '请先保存修改' : undefined}
        open={records}
        onOpenChange={setRecords}
        runs={runs}
        selectedId={run ? text(run.id) : undefined}
        loading={context.loadingRuns}
        error={context.runError}
        onRetry={context.refresh}
        onSelect={(id) => {
          navigate({ search: { ...currentSearch(), run: id, case: undefined, delivery: "" } });
        }}
      />
    </>
  );
}
