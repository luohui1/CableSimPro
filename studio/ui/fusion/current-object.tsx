import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { SpecSheet, type SpecRow } from '@/components/ui/assistant-ui/elements/spec-sheet';
import { ErrorState } from '@/components/ui/assistant-ui/elements/error-state';
import { savedMethodVersion } from '../../fusion/method-version';
import { type HostActiveContext } from './open';

import { TEMPERATURE_FIELD, type TemperatureField, type DomainDocument } from '@shared/types';
import { modelFromField } from '@/canvas/field-model';
import { MetricGroup, Metric } from '@/kit/metric';
import { Progress } from '@/components/ui/progress';
import { caseName, conditionName, engineeringRow, entityName, quantityName, quantityText, quantityValue } from '@shared/fusion-presentation';
import { Activity, Flame, Thermometer, Zap } from 'lucide-react';
import { DataTable } from '@/components/ui/assistant-ui/elements/data-table';
import { Disclosure } from '@/kit/disclosure';
import { CardContent } from '@/components/ui/card';
import { ItemDescription } from '@/components/ui/item';
import { Badge } from '@/components/ui/badge';
import { WhatIf, type Preview } from './what-if';
import { DriverResult, type DriverInputs, type DriverOutput } from './driver-result';
import { FormalExport } from './formal-export';
import { SavedRatingTable } from './rating-table';
import { ComparePicker } from './run-comparison';
import { savedRatingTable } from '../../fusion/rating-table';
import { SavedSection, savedScene, type SavedTrace } from './saved-section';

interface Headline { source?: { artifact_type: string; sha256: string; witness_sha256: string }; key: string; title?: string; label?: string; condition?: string; entity?: string; case_id: string; display_value?: number; display_unit?: string }
interface Run {
  id: string; workspace: string; study: string; sequence: number; status: string; integrity: string;
  artifact_status?: Record<string, Record<string, { status: string }>>;
  convergence?: { status: string };
  input_digest: string; output_digest: string;
  saved_case_labels?: Record<string, { label: string; entities: Record<string, string> }>;
  snapshot: DriverInputs & { workspace_revision: number; study_revision: number; module?: string; cases?: { case_id: string; parameters?: Record<string,unknown>; input_ref?: { sha256: string } }[]; definition: { title: string; input_source: string; method: { version?: string; plugin_id: string; capability?: string } } };
  output?: Omit<DriverOutput, 'cases'> & { cases: (DriverOutput['cases'][number] & {label?: string; artifacts?: Record<string, unknown>})[] };
}
async function read<T>(path: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(path, { signal });
  if (!response.ok) throw new Error('保存记录读取失败（' + response.status + '）');
  return response.json();
}

export async function currentRun(context: HostActiveContext, signal: AbortSignal) {
  const { workspaceId: workspace, caseId } = context;
  if (!workspace) return null;
  const workspacePath = '/api/workspaces/' + encodeURIComponent(workspace);
  let study = context.studyId;
  let runId = context.runId;
  if (!study) {
    type Study = { id: string; workspace: string; latest_run?: { id: string; created: string } };
    const candidates = await read<Study[]>(workspacePath + '/studies?view=summary', signal);
    const latest = candidates.filter(item => item.workspace === workspace && item.latest_run && (!runId || item.latest_run.id === runId))
      .sort((a, b) => b.latest_run!.created.localeCompare(a.latest_run!.created))[0];
    if (!latest) return null;
    study = latest.id;
    runId = latest.latest_run!.id;
  }
  const path = workspacePath + '/studies/' + encodeURIComponent(study) + '/runs';
  type Summary = { id: string; study: string; workspace: string; sequence: number; integrity: string;
    method?: { version?: string; plugin_id: string }; snapshot: { module?: string }; headlines?: Headline[] };
  let summary: Summary | undefined;
  let ordinal = 0, count = 0;
  let cursor: number | null = 0;
  do {
    const page: { items: Summary[]; next_cursor: number | null } = await read(path + '?view=summary&limit=100&after=' + cursor, signal);
    for (const item of page.items) {
      if (item.workspace !== workspace || item.study !== study) continue;
      count++;
      if (context.module && item.snapshot.module !== context.module) continue;
      if (runId ? item.id === runId : !summary || item.sequence > summary.sequence) { summary = item; ordinal = count; }
    }
    if (runId && summary) break;
    if (page.next_cursor !== null && !(page.next_cursor > cursor)) throw new Error('运行列表分页标识无效。');
    cursor = page.next_cursor;
  } while (cursor !== null);
  if (!summary) return null;
  runId = summary.id;
  const run = await read<Run>(path + '/' + encodeURIComponent(runId), signal);
  if (run.id !== runId || run.workspace !== workspace || run.study !== study) throw new Error('保存记录与所选对象不一致。');
  const rows: SpecRow[] = [];
  const method = run.snapshot.definition.method;
  const version = savedMethodVersion(method);
  const cases = run.output?.cases ?? [];
  const selected = caseId ? cases.find(c => c.case_id === caseId) : cases.length === 1 ? cases[0] : undefined;
  let document: DomainDocument | undefined;
  const traceKey = 'x-cablesim.iec60287-trace';
  const witnessKey = 'x-cablesim.headline-witness';
  const headlines = summary.integrity === 'verified' && summary.method?.plugin_id === method.plugin_id
    && savedMethodVersion(summary.method) === version ? summary.headlines ?? [] : [];
  const verified = selected && (run.artifact_status?.[selected.case_id]?.[traceKey]?.status === 'verified'
    || (run.artifact_status?.[selected.case_id]?.[witnessKey]?.status === 'verified'
      && headlines.some(h => h.case_id === selected.case_id && h.source?.artifact_type === traceKey
        && Boolean(h.source.sha256 && h.source.witness_sha256)
        && h.source.sha256 === selected.artifact_digests?.[traceKey]
        && h.source.witness_sha256 === selected.artifact_digests?.[witnessKey])));
  const trace = verified ? selected?.artifacts?.[traceKey] as SavedTrace | undefined : undefined;
  const usable = method.plugin_id !== 'cablesim.simulation' || run.convergence?.status === 'converged';
  if (selected && version && run.integrity === 'verified') {
    const frozen = await read<{run_id: string; case_id: string; input_digest: string; run_input_digest: string; integrity: string; input: DomainDocument}>(
      path + '/' + encodeURIComponent(runId) + '/cases/' + encodeURIComponent(selected.case_id) + '/input', signal);
    const expected = run.snapshot.cases?.find(c => c.case_id === selected.case_id)?.input_ref?.sha256;
    if (!expected || frozen.input_digest !== expected || frozen.run_input_digest !== run.input_digest || frozen.integrity !== 'verified'
      || frozen.run_id !== runId || frozen.case_id !== selected.case_id) throw new Error('截面输入与保存运行的摘要或工况不一致。');
    document = frozen.input;
  }
  if (usable && version && run.integrity === 'verified' && run.status === 'succeeded' && selected?.status === 'succeeded') {
    const entity = (id?: string) => {
      const circuit = document?.circuits?.find(c => c.cables.some(cable => cable.id === id));
      const phase = circuit?.cables.find(c => c.id === id)?.phase;
      return phase ? [entityName('circuit/'+circuit?.id,circuit?.label), phase + ' 相'].filter(Boolean).join(' · ') : entityName(id,run.saved_case_labels?.[selected.case_id]?.entities[id || '']);
    };
    for (const h of headlines ?? []) if (h.case_id === selected.case_id && Number.isFinite(h.display_value) && h.display_unit)
      rows.push({ label: [quantityName(h.key,h.title || h.label), entity(h.entity), conditionName(h.condition)].filter(Boolean).join(' · '), value: h.display_value + ' ' + h.display_unit, emphasis: h.key === 'ampacity' });
    for (const q of selected.results ?? []) if ((q.key === 'temperature_margin' && q.unit === 'K' || q.key === 'losses.total' && q.unit === 'W/m') && q.status === 'available' && Number.isFinite(q.value))
      rows.push({ label: [quantityName(q.key), entity(q.entity), conditionName(q.case)].filter(Boolean).join(' · '), value: quantityText(q.value,q.unit) });
    for (const goal of trace?.goal_checks ?? []) if (goal.key === 'conductor_temperature' && goal.unit === 'K' && Number.isFinite(goal.margin))
      rows.push({ label: ['温度余量', entity(goal.entity), conditionName(goal.condition)].filter(Boolean).join(' · '), value: goal.margin + ' K' });
  }
  const scene = document && savedScene(document, usable && run.status === 'succeeded' && selected?.status === 'succeeded' ? trace : undefined);
  const artifact = selected?.artifacts?.[TEMPERATURE_FIELD] as TemperatureField | undefined;
  const field = scene && selected && artifact && usable && run.artifact_status?.[selected.case_id]?.[TEMPERATURE_FIELD]?.status === 'verified'
    ? modelFromField(artifact, scene.ambient, scene.cables.flatMap(c=>c.state ?? [])) : null;
  const rating = rows.length ? headlines.find(h => h.case_id === selected?.case_id && h.key === 'ampacity' && h.display_unit === 'A') : undefined;
  const phaseRows = scene?.cables.flatMap(cable => cable.state ? [{
    phase: `${cable.state.phase} 相`, name: cable.name, temperature: quantityValue(cable.state.conductor_c,'°C'), margin: quantityValue(cable.state.margin_k,'K'),
    loss: quantityValue(cable.state.losses_w_m.total,'W/m'), t1: quantityValue(cable.state.thermal_k_m_w.t1),
    t3: quantityValue(cable.state.thermal_k_m_w.t3), t4: quantityValue(cable.state.thermal_k_m_w.t4_soil),
  }] : []) ?? [];
  const common = usable && version && run.integrity === 'verified' && selected?.status === 'succeeded'
    ? selected.results?.filter(q => q.key === 'ampacity' && q.case === 'rating-simultaneous' && q.unit === 'A'
      && q.status === 'available' && Number.isFinite(q.value)) : undefined;
  const caseCurrent = common?.length === 1 ? common[0].value : undefined;
  const verdict = {current: rating?.display_value ?? caseCurrent, basis: rating ? (rating.condition === 'rating-simultaneous' ? '全回路共同能力' : rating.condition === 'rating' ? '单回路能力' : rating.title) : caseCurrent !== undefined ? '全回路共同能力' : undefined};
  return { run, ordinal, rows, phaseRows, verdict, version, runId, selected, scene, document, field, fieldReason:trace?.soil_view?.reason, headlines };
}

export function useCurrentRun(context: HostActiveContext) {
  return useQuery({ queryKey: ['agent-object', context.workspaceId, context.studyId, context.runId, context.caseId, context.module],
    enabled: Boolean(context.workspaceId), queryFn: ({ signal }) => currentRun(context, signal) });
}

type Saved = NonNullable<Awaited<ReturnType<typeof currentRun>>>;

function delta(value: number, unit: string) {
  return (value > 0 ? '+' : '') + quantityText(value,unit);
}

function RunResults({saved}: {saved: NonNullable<Awaited<ReturnType<typeof currentRun>>>}) {
  const {run} = saved;
  const isTable = run.snapshot.definition.driver?.kind === 'batch' && (run.snapshot.definition.driver as {cases?:{metadata?:{kind?:string}}[]}).cases?.some(c=>c.metadata?.kind === 'type-rating-table');
  const table = useQuery({queryKey:['agent-rating-table',run.workspace,run.id],enabled:Boolean(isTable && run.integrity==='verified'),queryFn:({signal})=>
    savedRatingTable({read:async <T,>(path:string)=>read<T>(path,signal)}, {kind:'rating_table',workspace_id:run.workspace,study_id:run.study,run_id:run.id,
      title:run.snapshot.definition.title,method:run.snapshot.definition.method,integrity:run.integrity,input_digest:run.input_digest,output_digest:run.output_digest},signal)});
  if (run.integrity !== 'verified' || !saved.version || !run.output) return null;
  return <>{!isTable && <DriverResult snapshot={run.snapshot} output={run.output} runId={run.id} inputDigest={run.input_digest}
    outputDigest={run.output_digest} recommended={saved.headlines.find(h=>h.key === 'ampacity')?.case_id} />}
    {table.data?.card.kind === 'saved_rating_table' && <SavedRatingTable card={table.data.card} />}
    {isTable && (table.error || table.data?.card.kind === 'open') && <ErrorState title="载流量矩阵读取失败" detail={table.error?.message || table.data?.notes.join(' · ') || '保存记录缺少完整工况。'} retrying={table.isFetching} onRetry={()=>void table.refetch()} />}
  </>;
}

function RunResult({saved, expanded, interactive, selectCase}: {saved: Saved; expanded: boolean; interactive: boolean; selectCase: (id: string) => void}) {
  const {run, document, selected, verdict} = saved;
  const [preview, setPreview] = useState<Preview>();
  const scene = preview ? preview.scene : saved.scene;
  const hottest = scene?.cables.filter(cable => cable.state).reduce<typeof scene.cables[number] | undefined>(
    (best, cable) => !best || cable.state!.conductor_c > best.state!.conductor_c ? cable : best, undefined);
  const state = hottest?.state;
  const cases = run.output?.cases ?? [];
  const supportsPreview = document && selected && document.sections?.[0]?.kind === 'ground'
    && run.snapshot.definition.method.plugin_id === 'cablesim.iec60287' && run.snapshot.definition.method.capability === 'steady-rating';
  const current = preview ? preview.current : verdict.current;
  const savedPeak = saved.scene?.cables.reduce<number | undefined>((peak,cable) =>
    cable.state ? Math.max(peak ?? -Infinity,cable.state.conductor_c) : peak,undefined);
  const currentDelta = preview && current !== undefined && verdict.current !== undefined ? current - verdict.current : undefined;
  const temperatureDelta = preview && state && savedPeak !== undefined ? state.conductor_c - savedPeak : undefined;
  const temperaturePercent = state && state.limit_c > 0 ? 100 * state.conductor_c / state.limit_c : undefined;
  const temperatureTone = temperaturePercent !== undefined && temperaturePercent > 100 ? 'error'
    : temperaturePercent !== undefined && temperaturePercent > 75 ? 'attention' : 'success';
  return <CardContent aria-label="保存运行结果" className="min-w-0 space-y-3 p-2">
    <Badge variant={preview ? 'trial' : 'current'}><span aria-hidden className="size-1.5 rounded-full bg-current" />{preview ? '试算未保存' : '保存运行 #' + saved.ordinal}</Badge>
    {cases.length > 1 && <Select value={selected?.case_id ?? null} onValueChange={id => id && selectCase(id)}>
      <SelectTrigger aria-label="展示保存工况"><SelectValue placeholder="选择工况">{selected && caseName(selected.case_id,selected.label)}</SelectValue></SelectTrigger>
      <SelectContent>{cases.map(kase => <SelectItem key={kase.case_id} value={kase.case_id}>{caseName(kase.case_id,kase.label)}</SelectItem>)}</SelectContent>
    </Select>}
    {selected && (Number.isFinite(current) || state) && <MetricGroup className="grid grid-cols-2 gap-3 rounded-lg border-0 p-0 sm:grid-cols-4">
      {Number.isFinite(current) && <Metric className="rounded-lg border border-line border-t-2 border-t-primary bg-primary-soft/40 p-2" size="sm"
        label={<><Zap className="inline size-3.5 text-primary" /> 允许电流</>} value={quantityValue(current,'A')} unit="A"
        detail={currentDelta === undefined ? verdict.basis : <Badge variant={currentDelta < 0 ? 'warning' : 'current'}>{delta(currentDelta,'A')}{verdict.current ? ` (${currentDelta > 0 ? '+' : ''}${(100*currentDelta/verdict.current).toFixed(1)}%)` : ''}</Badge>} />}
      {state && <><Metric className="rounded-lg border border-line bg-card p-2" size="sm" tone={temperatureTone}
        label={<><Thermometer className="inline size-3.5" /> 最高导体温度</>} value={quantityValue(state.conductor_c,'°C')} unit="°C"
        detail={<>{temperatureDelta !== undefined && <Badge variant="trial">{delta(temperatureDelta,'°C')}</Badge>}
          {temperatureTone !== 'success' && <Badge variant={temperatureTone === 'error' ? 'failed' : 'warning'}>{temperatureTone === 'error' ? '已超温限' : '余量偏紧'}</Badge>}
          {temperaturePercent !== undefined && <Progress className="w-full" value={Math.max(0,Math.min(100,temperaturePercent))} aria-label={`导体温限 ${quantityText(state.limit_c,'°C')}`}
            indicatorClassName={temperatureTone === 'error' ? 'bg-destructive' : temperatureTone === 'attention' ? 'bg-temperature-warning' : 'bg-chart-4'} />}</>} />
      <Metric className="rounded-lg border border-line bg-card p-2" size="sm" label={<><Activity className="inline size-3.5 text-chart-3" /> 温度余量</>} value={quantityValue(state.margin_k,'K')} unit="K" />
      <Metric className="rounded-lg border border-line bg-card p-2" size="sm" label={<><Flame className="inline size-3.5 text-chart-2" /> 限制相损耗</>} value={quantityValue(state.losses_w_m.total,'W/m')} unit="W/m" /></>}
    </MetricGroup>}
    {(interactive || expanded) && supportsPreview && <WhatIf document={document} workspace={run.workspace} study={run.study} module={run.snapshot.module}
      studyTitle={run.snapshot.definition.title} baseline={saved.ordinal} onPreviewChange={setPreview} workspaceRevision={run.snapshot.workspace_revision} studyRevision={run.snapshot.study_revision}
      inputSource={run.snapshot.definition.input_source} parameters={run.snapshot.cases?.find(c => c.case_id === selected.case_id)?.parameters} />}
    {scene && (!interactive || expanded) && <SavedSection scene={scene} field={preview ? preview.field : saved.field} fieldReason={preview ? preview.fieldReason : saved.fieldReason}
      preview={Boolean(preview)} className={expanded ? 'h-96' : 'h-52'} />}
    <RunResults saved={saved} />
    {expanded && <>
      {saved.phaseRows.length > 0 && <Disclosure title="分相温度与热阻"><DataTable locale="zh-CN" rows={saved.phaseRows} columns={[
        {key:'phase',label:'相别',format:{kind:'badge',tones:{'A 相':'phaseA','B 相':'phaseB','C 相':'phaseC'}}},
        {key:'temperature',label:'导体 °C',nowrap:true}, {key:'margin',label:'余量 K',nowrap:true}, {key:'loss',label:'损耗 W/m',nowrap:true},
        {key:'t1',label:'T1 K·m/W',nowrap:true}, {key:'t3',label:'T3 K·m/W',nowrap:true}, {key:'t4',label:'T4 K·m/W',nowrap:true}]} /></Disclosure>}
      <Disclosure title="保存量值与来源"><SpecSheet title={run.snapshot.definition.title} rows={saved.rows.map(engineeringRow)} visibleCount={saved.rows.length} /></Disclosure>
      <ComparePicker workspace={run.workspace} run={run.id} />
      {run.integrity === 'verified' && run.output_digest && <Disclosure title="计算书"><FormalExport kind="calculation" workspace={run.workspace} pin={{run_id:run.id,input_digest:run.input_digest,output_digest:run.output_digest}} /></Disclosure>}
    </>}
  </CardContent>;
}

export function CurrentObject({context, expanded = false, interactive = false}: {context: HostActiveContext; expanded?: boolean; interactive?: boolean}) {
  const [chosen, selectCase] = useState<string>();
  const query = useCurrentRun({...context, caseId: chosen || context.caseId});
  if (query.isError) return <ErrorState title="读取保存运行失败" detail={query.error.message} retrying={query.isFetching} onRetry={() => void query.refetch()} />;
  if (!query.data) return <ItemDescription>{query.isPending ? '正在读取保存工况…' : '未找到对应的保存工况。'}</ItemDescription>;
  return <RunResult key={query.data.runId + '/' + query.data.selected?.case_id} saved={query.data} expanded={expanded} interactive={interactive} selectCase={selectCase} />;
}
