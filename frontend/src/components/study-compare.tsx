import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearch } from '@tanstack/react-router';
import { statusLabel } from '@/lib/status-vocabulary';
import { displayName } from "@/lib/display-names";
import { savedCaseLabel, savedEntityLabel, savedRunLabel } from './study-run-label';
import { frozenInputDifferences, comparisonCellText } from './run-records-comparison';
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { compareRuns } from "@/api/comparison";
import { inputContractQuery, capabilityInputContracts, exactContract } from "@/api/input-contracts";
import {
  record,
  array,
  optionalRecord,
  numeric,
  text,
  message,
  ApiError,
  api,
  responseData,
} from "@/api/client";
import {
  moduleConfiguration,
  withConfiguration,
  parameterChange,
  configurationOnly,
  rootModule,
} from "@/lib/study-config";
import { useStudy } from "./study-provider";
import { DataTable } from "./data-table";
import { EngineeringGrid, type EngineeringColumn } from "./engineering-grid";
import { QueryState } from "./query-state";
import { Toolbar } from "./toolbar";
import { EngineeringValue } from "./engineering-value";
import { EmptyState } from "./states";
import { Alert, AlertDescription } from "./ui/alert";
import { Badge } from "./ui/badge";
import { Checkbox } from "./ui/checkbox";
import { FieldDescription, FieldGroup } from "./ui/field";
import { Disclosure } from "./ui/disclosure";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "./ui/card";
import { StudyErrorState as ErrorState } from './study-error-state';
import { StudyMethodForm } from "./study-method-form";
import { MethodParameterFields } from "./method-parameter-fields";
import { contractDefaults } from "./contract-fields";
import { Select } from "./ui/select";
import { Button } from "./ui/button";
import { StatusMark } from "./status-mark";
import { Icon } from "./icon";
import { engineeringQuantity } from "@/lib/format";
import { downloadCsv, downloadJson } from "@/lib/download";
import type { CatalogRow } from "@/api/catalogs";
import { studyRuns, type StudyDefinition } from "@/api/research";
import { methodCardsQuery } from '@/lib/study-queries';
import type { StudyMetricExplainInput } from "./study-results";
export function StudyCompare({
  run,
  tab,
  selectedRuns,
  onComparison,
  onAskAgent,
  readOnly,
}: {
  run?: Record<string, unknown>;
  tab: string;
  selectedRuns: string;
  onComparison: (ids: string) => void;
  onAskAgent?: (payload: StudyMetricExplainInput) => void;
  readOnly: boolean;
}) {
  const queries = useQueryClient(), context = useStudy(),
    definition = (
      readOnly && run
        ? optionalRecord(run.snapshot).study_definition ||
          optionalRecord(run.snapshot).definition
        : context.draft?.definition || context.study.definition
    ) as StudyDefinition,
    config = moduleConfiguration(definition, "method-compare");
  const catalog=useQuery(methodCardsQuery());
  const methodLabel=(pin:Record<string,unknown>,snapshot?:unknown)=>{
    const saved=optionalRecord(snapshot), id=text(pin.plugin_id), fixed=Object.values(optionalRecord(saved.method_manifests || saved.method_cards)).map(optionalRecord).find(item=>item.id===id);
    const name=text(fixed?.name)||text(catalog.data?.find(item=>optionalRecord(item.method).plugin_id===id)?.name);
    const fallback=displayName(id);return name||(fallback===id?'保存的计算方法':fallback);
  };
  const [chosen, setChosen] = useState<string[]>(
      selectedRuns ? selectedRuns.split(",") : [],
    ),
    [method, setMethod] = useState(""),
    [error, setError] = useState("");
  const [physics, setPhysics] = useState("thermal");
  const [selectedDiffId, setSelectedDiffId] = useState("");
  const [exporting, setExporting] = useState(false), [exportError, setExportError] = useState('');
  const exportPending = useRef(false);
  const search = useSearch({strict:false});
  const ids = [...new Set(selectedRuns.split(",").filter(Boolean))];
  useEffect(() => setChosen([...new Set(selectedRuns.split(',').filter(Boolean))]), [selectedRuns]);
  // Load lightweight summaries only when this comparison module is open. The
  // normal workbench continues to fetch just its selected/latest saved result.
  const runList = useQuery({
    queryKey: ['study-compare-runs', context.study.workspace, context.study.id, text(optionalRecord(context.study.raw.latest_run).id)],
    queryFn: ({signal}) => studyRuns(context.study.workspace, context.study.id, signal, 'summary'),
    staleTime: 0,
    retry: false,
  });
  const availableRuns = (runList.data || []).filter(row => ['succeeded','partial'].includes(text(row.status)) && row.integrity === 'verified');
  const chosenMissing = chosen.some(id => !availableRuns.some(row => row.id === id));
  const comparison = useQuery({
    queryKey: ["run-comparison", context.study.workspace, selectedRuns],
    queryFn: ({signal}) => compareRuns(context.study.workspace, ids, signal),
    enabled: ids.length >= 2 && ids.length <= 5,
    retry: false,
  });
  const compareReason = comparison.isFetching ? '正在读取并核对保存运行'
    : runList.isPending ? '正在读取可比较运行'
    : runList.error ? '请先重新读取可比较运行'
    : chosenMissing ? '所选运行不再可用，请重新选择'
    : chosen.length < 2 ? '先选择一个基准运行，再选择至少一个对照运行'
    : chosen.length > 5 ? '每次最多比较五个运行' : undefined;
  const startResearch = <Button asChild size="compact"><Link to="/studies/$sid/$module/$tab"
    params={{sid:context.study.id,module:'ampacity',tab:'results'}}
    search={{workspace:context.study.workspace,theme:search.theme === 'dark' ? 'dark' : 'light',run:'',delivery:''}}>返回载流量研究</Link></Button>;
  const view = useMemo(() => {
    try {
      if (ids.length) return { data: comparison.data, error: undefined };
      if (!run) return { data: undefined, error: undefined };
      if (run.integrity !== "verified")
        throw new ApiError(409, "对比运行记录校验未通过，不显示数值");
      const output = record(run.output, "对比输出"),
        snapshot = record(run.snapshot, "对比快照");
      if (
        optionalRecord(snapshot.definition).driver &&
        optionalRecord(optionalRecord(snapshot.definition).driver).kind !==
          "crosscheck"
      )
        return { data: undefined, error: undefined };
      return {
        data: {
          sources: [{ run_id: run.id, snapshot }],
          differences: [
            { ...record(output.crosscheck, "插件对照差异"), same_input: true },
          ],
          executions: output.executions,
        } as Record<string, unknown>,
        error: undefined,
      };
    } catch (error) {
      return { data: undefined, error };
    }
  }, [run, comparison.data, selectedRuns]);
  const methods = (catalog.data || []).flatMap(entry => array(entry.capabilities).map(optionalRecord).flatMap(cap =>
    (array(cap.study_tasks).includes('rating') || cap.analysis === 'crosscheck') && text(cap.id) === (config?.method.capability || definition.method.capability)
      ? [{method:{...optionalRecord(entry.method),capability:text(cap.id)} as StudyDefinition['method']}] : []));
  const key = (value: {
    plugin_id: string;
    capability: string;
    version: string;
    release_digest: string;
  }) =>
    [
      value.plugin_id,
      value.capability,
      value.version,
      value.release_digest,
    ].join(":");
  const selectedMethod=methods.find(value=>key(value.method)===method)?.method;
  const contracts=useQuery({...inputContractQuery(selectedMethod || config?.method || definition.method),enabled:!!selectedMethod && !readOnly});
  async function configure() {
    try {
      if (readOnly) throw Error("固定运行只读，请返回当前研究。");
      const selected = methods.find((value) => key(value.method) === method);
      if (!selected) throw Error("请选择有正式输入契约的对照方法。");
      const contract=exactContract(await capabilityInputContracts(selected.method),selected.method);
      const baseline = configurationOnly(
        config || moduleConfiguration(definition, "ampacity") || definition,
      );
      if (key(selected.method) === key(baseline.method))
        throw Error("对照方法与基准方法相同，请选择另一方法版本。");
      const next = {
        ...baseline,
        title: "同输入方法对比",
        driver: {
          ...baseline.driver,
          kind: "crosscheck" as const,
          cases: [],
          samples: [],
          candidate_ids: [],
          selected_case_ids: null,
        },
        crosschecks: [{ method: selected.method, parameters: contractDefaults(contract.parameter_schema) }],
        input_sources: {...baseline.input_sources, '/crosschecks/0/parameters': {
          kind: 'derived' as const, reference: `采用 ${methodLabel(selected.method)} ${selected.method.version} 契约声明的默认参数，工程师需核对适用范围`, reviewed: false,
        }},
        candidate_completions: {},
        verification: null,
      };
      const { modules: _modules, ...root } = definition;
      void _modules;
      context.editDefinition({
        ...root,
        modules: { ...definition.modules, "method-compare": next },
      });
      setError("");
    } catch (error) {
      setError(message(error));
    }
  }
  async function configurePhysics() {
    try {
      const entry=(catalog.data || []).find(value=>array(value.capabilities).some(cap=>optionalRecord(cap).id==='physics-comparison'));
      if (!entry) throw Error("尚未安装物理对比方法，请联系管理员。");
      const pin={...optionalRecord(entry.method),capability:'physics-comparison'} as StudyDefinition['method'];
      const contract=exactContract(await capabilityInputContracts(pin),pin);
      const saved = moduleConfiguration(definition, "ampacity") || definition;
      const iec =
        saved.method.plugin_id === "cablesim.iec60287"
          ? saved.parameters
          : optionalRecord(saved.parameters).iec;
      if (!iec || !Object.keys(optionalRecord(iec)).length)
        throw Error("请先保存IEC方法参数，再采用物理对比。");
      const domain = optionalRecord(context.workspace.domain);
      const circuit = optionalRecord(
        (Array.isArray(domain.circuits) ? domain.circuits : [])[0],
      );
      if (!text(circuit.id)) throw Error("请先保存目标回路和负荷工况。");
      const parameters = {
        iec,
        physics,
        source:
          "工程师采用研究对比默认网格及有限等温边界；远场收敛未评估，需核对输入。",
        bounds_m: [-15, -15, 15, 0],
        controls: {
          operation: "ampacity",
          rated_circuit:
            text(optionalRecord(saved.parameters).rated_circuit) ||
            text(circuit.id),
          mesh_size_m: 0.0006,
          far_mesh_size_m: 0.18,
          mesh_transition_m: 1,
          fine_mesh_band_m: 0.0015,
          max_nodes: 140000,
          tolerance_k: 1e-5,
          max_iterations: 100,
          relaxation: 0.8,
          current_upper_a: 2000,
          current_tolerance_a: 0.002,
        },
        dataset: {
          mesh_scales: [1.5, 1, 0.75],
          temperature_tolerance_k: 0.1,
          ampacity_tolerance_a: 0.5,
        },
        ...(physics === "electromagnetic_thermal"
          ? {
              electromagnetic_mesh: {
                size_m: 0.0005,
                far_size_m: 0.3,
                transition_m: 2,
                field_order: 1,
                minimum_circle_segments: 128,
                max_nodes: 120000,
              },
            }
          : {}),
      };
      context.editDefinition({
        ...definition,
        modules: {
          ...definition.modules,
          "method-compare": {
            ...configurationOnly(saved),
            title: "标准与物理场对比",
            method: contract.method,
            parameters,
            input_source: "domain",
            driver: {
              ...saved.driver,
              kind: "single",
              cases: [],
              samples: [],
              candidate_ids: [],
              selected_case_ids: null,
            },
            crosschecks: [],
          },
        },
      });
      setError("");
    } catch (problem) {
      setError(message(problem));
    }
  }
  const sources: CatalogRow[] = (
    Array.isArray(view.data?.sources) ? view.data.sources : []
  )
    .map(optionalRecord)
    .map((value, index) => ({
      ...value,
      id: text(value.run_id) || String(index),
    }));
  const diffs = (
    Array.isArray(view.data?.differences) ? view.data.differences : []
  ).map(optionalRecord);
  const sourceFor = (id: unknown) => sources.find(source => source.run_id === id);
  const inputDifferences = diffs.flatMap((difference, index) => {
    const baseline = sourceFor(difference.baseline_run_id), other = sourceFor(difference.run_id);
    if (!baseline || !other) return [];
    return frozenInputDifferences(optionalRecord(baseline.snapshot), optionalRecord(other.snapshot))
      .map(row => ({...row, id:index + row.id, comparison:savedRunLabel(other)}));
  });
  const rows: CatalogRow[] = diffs.flatMap((difference, index) =>
    (Array.isArray(difference.quantities) ? difference.quantities : [])
      .map(optionalRecord)
      .map((row, at) => ({ ...row,
        baselineRun: difference.baseline_run_id || (!ids.length ? run?.id : undefined),
        comparisonRun: difference.run_id || (!ids.length ? run?.id : undefined),
        id: index + "/" + at })),
  );
  type MatrixRow = { id: string; label: string; scope: string; key: string; unit: string; values: Map<string, number | null>; differences: Map<string, number | null> };
  const matrix = new Map<string, MatrixRow>();
  for (const row of rows) {
    const key = text(row.key);
    if (!['ampacity', 'conductor_temperature', 'losses.total'].includes(key)) continue;
    const caseId = text(row.case_id), unit = text(row.unit), entity = text(row.entity);
    const id = JSON.stringify([caseId, key, unit, entity, row.condition]);
    const source = sourceFor(row.baselineRun) || run || {};
    const caseSource = Array.isArray(optionalRecord(source.output).cases)
      ? source : { ...source, output: optionalRecord(source.snapshot) };
    const item = matrix.get(id) || {
      id, key, unit, label: text(row.title) || displayName(key),
      scope: [caseId && savedCaseLabel(caseSource, caseId),
        savedEntityLabel(source, caseId, entity),
        displayName(text(row.condition))].filter(Boolean).join(' · '),
      values: new Map<string, number | null>(),
      differences: new Map<string, number | null>(),
    };
    item.values.set(text(row.baselineRun), numeric(row.baseline));
    item.values.set(text(row.comparisonRun), numeric(row.value));
    item.differences.set(text(row.comparisonRun), numeric(row.difference));
    matrix.set(id, item);
  }
  async function exportComparison() {
    if (exportPending.current) return;
    exportPending.current = true; setExporting(true); setExportError('');
    try {
      // Comparisons retain full fixed inputs but do not return run digests.
      // Read the authenticated details only for an explicit export, sharing the
      // workbench cache instead of hashing a browser projection of saved JSON.
      const runIds = [...new Set(rows.flatMap(row => [text(row.baselineRun), text(row.comparisonRun)]))];
      const savedRuns = new Map(await Promise.all(runIds.map(async rid => {
        const source = sourceFor(rid), snapshot = optionalRecord(source?.snapshot);
        const wid = text(snapshot.workspace_id), sid = text(snapshot.study_id);
        if (!rid || wid !== context.study.workspace || !sid)
          throw Error('比较结果缺少准确的运行归属，请重新选择保存运行。');
        const saved = await queries.fetchQuery({
          queryKey: ['saved-run', wid, sid, rid, 'detail'], staleTime: 30000, retry: false,
          queryFn: async ({signal}) => record(await responseData(api.GET('/api/workspaces/{wid}/studies/{sid}/runs/{rid}', {
            params: {path: {wid, sid, rid}, query: {view: 'detail'}},
            signal: AbortSignal.any([signal, AbortSignal.timeout(60000)]),
          })), '保存运行'),
        });
        if (saved.id !== rid || saved.workspace !== wid || saved.study !== sid || saved.integrity !== 'verified'
          || !['succeeded', 'partial'].includes(text(saved.status))
          || !/^[0-9a-f]{64}$/.test(text(saved.input_digest)) || !/^[0-9a-f]{64}$/.test(text(saved.output_digest))
          || !Number.isInteger(saved.sequence) || Number(saved.sequence) < 1)
          throw Error('保存运行的身份、完整性或摘要不可用，不能导出比较结果。');
        return [rid, saved] as const;
      })));
      const trace = (rid: unknown, row: CatalogRow, comparison: boolean) => {
        const saved = savedRuns.get(text(rid));
        if (!saved) throw Error('比较结果未找到对应保存运行，请重新读取。');
        const caseId = text(row.case_id);
        const savedCase = array(optionalRecord(saved.output).cases).map(optionalRecord).find(item => item.case_id === caseId);
        if (caseId && !savedCase) throw Error('比较结果的工况不属于对应保存运行，不能导出。');
        // A single crosscheck run has two methods in the same immutable run.
        // Ordinary saved-run comparisons use the actual matched output case.
        const method = optionalRecord(savedCase?.method || (comparison && row.method)
          || optionalRecord(optionalRecord(saved.snapshot).definition).method);
        const pin = {plugin_id: text(method.plugin_id), capability: text(method.capability),
          version: text(method.version), release_digest: text(method.release_digest)};
        if (!pin.plugin_id || !pin.capability || !pin.version || !/^[0-9a-f]{64}$/.test(pin.release_digest))
          throw Error('保存运行缺少准确的方法版本，请核对固定记录后再导出。');
        return {workspace_id: saved.workspace, study_id: saved.study, run_id: saved.id, sequence: saved.sequence,
          input_digest: saved.input_digest, output_digest: saved.output_digest, method: pin};
      };
      downloadCsv([
        ['物理量', '对象', '输出条件', '基准 / SI', '对照 / SI', '差值 / SI', '单位', '来源'],
        ...rows.map(row => [
          text(row.title) || displayName(text(row.key)),
          savedEntityLabel(sourceFor(row.comparisonRun) || run || {}, text(row.case_id), text(row.entity)),
          displayName(text(row.condition)), row.baseline, row.value, row.difference, row.unit,
          JSON.stringify({
            quantity: {case_id: text(row.case_id) || null, key: text(row.key), entity: text(row.entity),
              condition: text(row.condition), unit: row.unit},
            baseline: trace(row.baselineRun, row, false), comparison: trace(row.comparisonRun, row, true),
          }),
        ]),
      ], 'method-comparison.csv');
    } catch (problem) { setExportError(message(problem)); }
    finally { exportPending.current = false; setExporting(false); }
  }
  if (view.error)
    return (
      <ErrorState title="方法对比不可用" description={message(view.error)} />
    );
  return (
    <FieldGroup
      className="input-module study-compare-module"
      data-module-state={
        ids.length && comparison.isPending
          ? "loading"
          : error || comparison.error
            ? "error"
            : !view.data
              ? "empty"
              : readOnly || run?.freshness === "historical"
                ? "historical"
                : "success"
      }
    >
      <FieldGroup className="gap-3" aria-label="对比方式">
        <Disclosure key={selectedRuns || 'choose'} title="比较已有运行" defaultOpen={!selectedRuns} meta={chosen.length + ' 个运行'}>
          <Toolbar>
            <Button
              size="compact"
              variant={config || rootModule(definition) === 'method-compare' ? 'outline' : 'primary'}
              disabled={!!compareReason}
              title={compareReason}
              onClick={() => chosen.join(',') === selectedRuns ? void comparison.refetch() : onComparison(chosen.join(','))}
            >
              比较所选运行
            </Button>
          </Toolbar>
          <FieldDescription>已选 {chosen.length} 个运行。先选基准，再选一至四个对照；历史运行保留原输入和结果。</FieldDescription>
          <QueryState query={runList} empty={false} loading="正在读取可比较运行">
          {availableRuns.length ? <DataTable
            label="可比较运行"
            density="standard"
            rowLabel={(row) => text(row.created)}
            showGroups={false}
            groups={[
              {
                id: "runs",
                label: "运行",
                rows: availableRuns.map((row) => ({ ...row, id: text(row.id) }) as CatalogRow),
              },
            ]}
            columns={[
              {
                id: "selected",
                label: "选择",
                render: (row) => (
                  <Checkbox
                    aria-label={"比较 " + savedRunLabel(row)}
                    checked={chosen.includes(row.id)}
                    disabled={!chosen.includes(row.id) && chosen.length >= 5}
                    title={!chosen.includes(row.id) && chosen.length >= 5 ? '每次最多五个运行，请先取消一个选择' : undefined}
                    onCheckedChange={(checked) =>
                      setChosen((previous) =>
                        checked === true
                          ? [...previous, row.id]
                          : previous.filter((id) => id !== row.id),
                      )
                    }
                  />
                ),
              },
              {
                id: "created",
                label: "保存运行",
                wrap: true,
                render: (row) => <>{savedRunLabel(row)}{chosen.includes(row.id) && <> <Badge variant={chosen[0] === row.id ? 'secondary' : 'outline'}>{chosen[0] === row.id ? '基准' : '对照'}</Badge></>}</>,
              },
              {
                id: "method",
                label: "方法",
                wrap: true,
                render: (row) =>
                  methodLabel(
                    optionalRecord(
                      row.method || optionalRecord(optionalRecord(row.snapshot).definition)
                        .method,
                    ),row.snapshot),
              },
              {
                id: "status",
                label: "状态",
                render: (row) => (
                  <StatusMark
                    kind={row.freshness === "historical" ? "historical" : row.freshness === "current" ? "saved" : "partial"}
                    label={row.freshness === 'historical' || row.freshness === 'current' ? statusLabel(row.freshness, '当前性未核验') : '当前性未核验'}
                  />
                ),
              },
            ]}
          /> : <EmptyState title="尚无通过完整性核验的成功运行" description="至少需要两次成功运行：先计算一次，修改条件后再计算一次。" action={startResearch} />}
          </QueryState>
        </Disclosure>
        {!readOnly && tab === "inputs" && (
          <Disclosure title="运行方法校核">
            <FieldDescription>选择同一输入的对照方法或物理场模型。</FieldDescription>
            <Toolbar>
              <h3>同输入方法</h3>
              <Select
                label="对照方法版本"
                value={method}
                onChange={setMethod}
                options={methods.map((value) => ({
                  value: key(value.method),
                  disabled: key(value.method) === key(config?.method || definition.method),
                  group: "已安装方法版本",
                  label:
                    methodLabel(value.method) +
                    " · " +
                    value.method.version + (key(value.method) === key(config?.method || definition.method) ? '（当前基准版本）' : ''),
                }))}
              />
              <Button
                size="compact"
                variant="outline"
                disabled={!method || contracts.isPending || !!contracts.error}
                title={!method ? '请选择与基准不同的方法版本' : contracts.isPending ? '正在读取方法参数定义' : contracts.error ? '方法参数定义读取失败，请重新选择或重试' : undefined}
                onClick={configure}
              >
                采用对照方法
              </Button>
            </Toolbar>
            {contracts.error && (
              <ErrorState
                title="方法契约读取失败"
                description={message(contracts.error)}
              />
            )}
            <Toolbar>
              <h3>标准与物理场</h3>
              <Select
                label="对比物理"
                value={physics}
                onChange={setPhysics}
                options={[
                  { value: "thermal", label: "热传导／分层土壤", group: "物理场模型" },
                  { value: "electromagnetic_thermal", label: "GetDP电磁热耦合", group: "物理场模型" },
                ]}
              />
              <Button
                size="compact"
                variant="outline"
                disabled={
                  catalog.isPending || !!catalog.error || context.saving
                }
                title={catalog.isPending ? '正在读取计算方法' : catalog.error ? '请先重新读取计算方法' : context.saving ? '正在保存修改' : undefined}
                onClick={configurePhysics}
              >
                采用物理对比
              </Button>
            </Toolbar>
          </Disclosure>
        )}
      </FieldGroup>
      {ids.length > 0 && (
        <QueryState query={comparison} empty={false}>
          <FieldDescription>差值以先选的保存运行为基准。</FieldDescription>
        </QueryState>
      )}
      {tab === "inputs" ? (
        <>
          <section className="input-section">
            <h2>输入与方法差异</h2>
            {ids.length >= 2 && comparison.data ? <>
              {diffs.map((diff, index) => <FieldDescription key={index}>
                {savedRunLabel(sourceFor(diff.run_id) || {}, '对照运行')}：
                {([['same_input','输入'],['same_parameters','方法参数'],['same_method','方法版本']] as const)
                  .map(([key,label]) => label + (diff[key] === true ? '相同' : diff[key] === false ? '不同' : '未提供')).join('；')}
              </FieldDescription>)}
              {inputDifferences.length ? <DataTable label="对比输入差异" rowLabel={row => row.name} showGroups={false}
                groups={[{id:'saved-inputs',label:'固定输入（SI）',rows:inputDifferences}]}
                columns={[
                  {id:'name',label:'改动条件 / 对象',wrap:true,render:row => row.name},
                  {id:'before',label:'基准值 / SI',wrap:true,render:row => comparisonCellText(row.a)},
                  {id:'after',label:'对照值 / SI',wrap:true,render:row => comparisonCellText(row.b)},
                  ...(diffs.length > 1 ? [{id:'comparison',label:'对照运行',wrap:true,render:(row:typeof inputDifferences[number]) => row.comparison}] : []),
                ]} /> : <Alert variant="info"><AlertDescription>数值、边界与方法参数没有变化。若上方标为不同，请在“证据”中核对保存的来源和发行记录。</AlertDescription></Alert>}
            </> : diffs.length ? (
              <DataTable
                label="对比输入差异"
                rowLabel={(row) => row.label}
                showGroups={false}
                groups={[
                  {
                    id: "inputs",
                    label: "输入",
                    rows: diffs.flatMap((diff, index) =>
                      [
                        ["same_input", "输入"],
                        ["same_parameters", "方法参数"],
                        ["same_method", "方法版本"],
                      ].map(([key, label]) => ({
                        id: index + key,
                        label,
                        value:
                          diff[key] === true
                            ? "相同"
                            : diff[key] === false
                              ? "不同"
                              : "未提供",
                      })),
                    ),
                  },
                ]}
                columns={[
                  { id: "name", label: "比较维度", render: (row) => row.label },
                  {
                    id: "difference",
                    label: "结果",
                    render: (row) => row.value,
                  },
                ]}
              />
            ) : (
              <EmptyState
                title="选择运行后查看具体改动"
                description="在上表先勾选基准，再勾选对照，点击“比较所选运行”。"
                action={!availableRuns.length ? startResearch : <Button size="compact" onClick={() => document.querySelector<HTMLElement>('table[aria-label="可比较运行"] [role="checkbox"],table[aria-label="可比较运行"] input[type="checkbox"]')?.focus()}>选择基准运行</Button>}
              />
            )}
          </section>
          {config && (
            <>
              <section className="input-section">
                <h2>基准方法参数</h2>
                <StudyMethodForm
                  module="method-compare"
                  historical={readOnly}
                  definition={
                    readOnly
                      ? (optionalRecord(run?.snapshot)
                          .study_definition as StudyDefinition) ||
                        (optionalRecord(run?.snapshot)
                          .definition as StudyDefinition)
                      : undefined
                  }
                />
              </section>
              {(config.crosschecks || []).map((crosscheck, index) => (
                <section className="input-section" key={key(crosscheck.method)}>
                  <Toolbar>
                    <h2>
                      对照方法参数 ·{" "}
                      {methodLabel(crosscheck.method)}
                    </h2>
                    {!readOnly && (
                      <Button
                        size="compact"
                        onClick={async () => {
                          try {
                          const contract=exactContract(await capabilityInputContracts(crosscheck.method),crosscheck.method);
                          const next = structuredClone(config);
                          next.crosschecks![index].parameters =
                            contractDefaults(contract.parameter_schema);
                          context.editDefinition(
                            withConfiguration(
                              definition,
                              "method-compare",
                              next,
                            ),
                          );
                          } catch(problem) { setError(message(problem)); }
                        }}
                      >
                        采用契约默认参数
                      </Button>
                    )}
                  </Toolbar>
                  <MethodParameterFields
                    namespace={"method-compare-crosscheck-" + index}
                    method={crosscheck.method}
                    values={crosscheck.parameters || {}}
                    readOnly={readOnly}
                    draftFields={context.draft?.parameterFields}
                    onDraftChange={(field, key) =>
                      context.editParameterText(
                        field
                          ? {
                              ...field,
                              module: "method-compare",
                              crosscheck: index,
                            }
                          : undefined,
                        key,
                      )
                    }
                    onChange={(path, value) =>
                      context.editDefinition(
                        parameterChange(
                          definition,
                          "method-compare",
                          path,
                          value,
                          index,
                        ),
                      )
                    }
                  />
                </section>
              ))}
            </>
          )}
        </>
      ) : tab === "evidence" ? (
        sources.length ? (
          <DataTable
            label="对比方法证据"
            rowLabel={(row) => row.id}
            showGroups={false}
            groups={[{ id: "sources", label: "固定来源", rows: sources }]}
            columns={[
              {
                id: "method",
                label: "保存的方法与版本",
                wrap: true,
                render: (row) => {
                  const pin = optionalRecord(
                    optionalRecord(optionalRecord(row.snapshot).definition)
                      .method,
                  );
                  return (
                    methodLabel(pin,row.snapshot) +
                    " · " +
                    text(pin.version) +
                    " · " +
                    displayName(text(pin.capability))
                  );
                },
              },
              {
                id: "source",
                label: "运行来源",
                render: (row) => (
                  <Button
                    size="compact"
                    onClick={() => downloadJson(row, "comparison-source.json")}
                  >
                    下载运行快照
                  </Button>
                ),
              },
            ]}
          />
        ) : (
          <EmptyState title="尚无保存的对比证据" description="" />
        )
      ) : rows.length ? (
        <Card aria-label="运行对比结果"><CardHeader>
          <CardTitle>多运行核心指标矩阵</CardTitle>
          <CardDescription>{rows.length} 项同量纲结果可比较{sources.length >= 2 && ' · ' + sources.map(source =>
            methodLabel(optionalRecord(optionalRecord(optionalRecord(source.snapshot).definition).method), source.snapshot)).join(' / ')}</CardDescription>
        </CardHeader><CardContent className="grid gap-4">
          {sources.length >= 2 && matrix.size > 0 && <EngineeringGrid label="多运行核心指标矩阵"
            rows={[...matrix.values()]} rowLabel={row => row.label + ' · ' + row.scope}
            columns={[
              { id: 'quantity', label: '核心指标', pinned: 'left', minWidth: 130, render: row => row.label },
              { id: 'scope', label: '工况与对象', minWidth: 160, flex: 1, render: row => row.scope },
              ...sources.flatMap((source, index): EngineeringColumn<MatrixRow>[] => {
                const saved = availableRuns.find(run => run.id === source.id) || source;
                const runLabel = savedRunLabel(saved).split(' · ')[0];
                const valueColumn: EngineeringColumn<MatrixRow> = {
                  id: source.id, label: (index === 0 ? '基准' : '对照 ' + index) + ' · ' + runLabel,
                  numeric: true, minWidth: 150, sortValue: item => item.values.get(source.id) ?? null,
                  render: item => <EngineeringValue quantity={item.key} unit={item.unit}
                    value={item.values.get(source.id) ?? null} withUnit />,
                };
                if (index === 0) return [valueColumn];
                const suffix = sources.length > 2 ? ' · 对照 ' + index : '';
                return [valueColumn, {
                  id: source.id + '-delta', label: '差值 Δ' + suffix, numeric: true, minWidth: 90,
                  sortValue: item => item.differences.get(source.id) ?? null,
                  render: item => <EngineeringValue quantity={item.unit === 'K' ? 'temperature_difference' : item.key}
                    unit={item.unit} value={item.differences.get(source.id) ?? null} withUnit />,
                }, {
                  id: source.id + '-percent', label: 'Δ%' + suffix, numeric: true, minWidth: 120,
                  render: item => {
                    const baseline = item.values.get(sources[0].id), delta = item.differences.get(source.id);
                    if (!baseline || delta == null || ['K', '°C'].includes(item.unit)) return '—';
                    const percent = 100 * delta / Math.abs(baseline);
                    const length = Math.min(50, Math.abs(percent) / 2);
                    return <span className="matrix-relative-change"><svg viewBox="0 0 100 12" aria-hidden="true">
                      <path d="M50 0v12" stroke="var(--muted-foreground)" />
                      <rect x={percent < 0 ? 50 - length : 50} y="3" width={length} height="6"
                        fill={percent < 0 ? 'var(--chart-2)' : 'var(--chart-1)'} />
                    </svg>{percent.toLocaleString('zh-CN', { maximumFractionDigits: 1, signDisplay: 'exceptZero' })}%</span>;
                  },
                }];
              }),
            ]} />}
          <Disclosure title="逐项结果差异" meta={rows.length + ' 项'} defaultOpen={!matrix.size}>
          <Toolbar label="比较结果操作">
            {onAskAgent && rows.length > 0 && (
              <Button
                size="compact"
                variant="outline"
                onClick={() => {
                  const targetRow = rows.find((item) => text(item.id) === selectedDiffId) || rows[0];
                  if (!targetRow) return;
                  const quantityName = text(targetRow.title) || displayName(text(targetRow.key));
                  const entityName = savedEntityLabel(sourceFor(targetRow.comparisonRun) || run || {}, text(targetRow.case_id), text(targetRow.entity));
                  const diffKey = text(targetRow.unit) === "K" ? "temperature_difference" : text(targetRow.key);
                  const baseFmt = engineeringQuantity(text(targetRow.key), numeric(targetRow.baseline), text(targetRow.unit));
                  const compFmt = engineeringQuantity(text(targetRow.key), numeric(targetRow.value), text(targetRow.unit));
                  const diffFmt = engineeringQuantity(diffKey, numeric(targetRow.difference), text(targetRow.unit));
                  onAskAgent({
                    runId: text(targetRow.comparisonRun || targetRow.baselineRun || run?.id),
                    caseId: text(targetRow.case_id),
                    caseLabel: displayName(text(targetRow.condition)),
                    metricName: `${quantityName}差异（${entityName}）`,
                    valueText: `基准 ${baseFmt.text} → 对照 ${compFmt.text}（差值 ${diffFmt.text}）`,
                    unit: diffFmt.unit,
                    prompt: `请解释方法对比中「${entityName}」的「${quantityName}」差异：基准 ${baseFmt.text} ${baseFmt.unit}，对照 ${compFmt.text} ${compFmt.unit}，差值 ${diffFmt.text} ${diffFmt.unit}。请说明造成差异的输入或方法假设来源。`,
                  });
                }}
              >
                <Icon name="agent/agent" />
                解释差异
              </Button>
            )}
            <Button
              size="compact"
              loading={exporting}
              title={exporting ? '正在核对本次比较的保存运行与摘要' : undefined}
              onClick={() => void exportComparison()}
            >
              导出对比 CSV
            </Button>
          </Toolbar>
          {exportError && <ErrorState title="对比 CSV 未导出" description={exportError} />}
          <DataTable
            label="方法结果差异"
            rowLabel={(row) => text(row.key)}
            groups={[{ id: "differences", label: "结果", rows }]}
            showGroups={false}
            onSelect={(row) => setSelectedDiffId(text(row.id))}
            columns={[
              {
                id: "quantity",
                label: "物理量",
                wrap: true,
                render: (row) => text(row.title) || displayName(text(row.key)),
              },
              {
                id: "entity",
                label: "对象 / 条件",
                wrap: true,
                render: (row) =>
                  savedEntityLabel(sourceFor(row.comparisonRun) || run || {}, text(row.case_id), text(row.entity)) +
                  " · " +
                  displayName(text(row.condition)),
              },
              ...(["baseline", "value", "difference"] as const).map((key) => ({
                id: key,
                label: { baseline: "基准", value: "对照", difference: "差值" }[
                  key
                ],
                numeric: true,
                wrap: true,
                render: (row: CatalogRow) => (
                  <EngineeringValue
                    quantity={
                      key === "difference" && text(row.unit) === "K"
                        ? "temperature_difference"
                        : text(row.key)
                    }
                    value={numeric(row[key])}
                    unit={text(row.unit)}
                    withUnit
                  />
                ),
              })),
              {
                id: 'relative',
                label: '相对基准',
                numeric: true,
                render: row => {
                  const base = numeric(row.baseline), difference = numeric(row.difference);
                  if (!base || difference === null || ['K', '°C'].includes(text(row.unit))) return '—';
                  const percent = 100 * difference / Math.abs(base);
                  return (percent > 0 ? '+' : '') + percent.toLocaleString('zh-CN', { maximumFractionDigits: 2 }) + '%';
                },
              },
            ]}
          />
          <Button
            size="compact"
            onClick={() =>
              downloadJson(
                {
                  sources,
                  differences: diffs,
                  executions: view.data?.executions,
                },
                "comparison-evidence.json",
              )
            }
          >
            下载未配对量与固定记录
          </Button>
          </Disclosure>
        </CardContent></Card>
      ) : (
        <EmptyState
          title="尚无可比较的结果"
          description="选择至少两次保存运行，或核对同输入方法参数后执行。"
        />
      )}
      {error && (
        <ErrorState title="对比设置未保存" description={error} />
      )}
    </FieldGroup>
  );
}
