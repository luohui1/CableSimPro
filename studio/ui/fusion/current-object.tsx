import { useQuery } from '@tanstack/react-query';
import { SpecSheet, type SpecRow } from '@/components/ui/assistant-ui/elements/spec-sheet';
import { ErrorState } from '@/components/ui/assistant-ui/elements/error-state';
import { Button } from '@/components/ui/button';
import { savedMethodVersion } from '../../fusion/method-version';
import { useOpen, type HostActiveContext } from './open';

import type { DomainDocument } from '@shared/types';
import { SavedSection, savedScene, type SavedTrace } from './saved-section';

interface Headline { source?: { artifact_type: string; sha256: string; witness_sha256: string }; key: string; title?: string; label?: string; condition?: string; entity?: string; case_id: string; display_value?: number; display_unit?: string }
interface Run {
  id: string; workspace: string; study: string; sequence: number; status: string; integrity: string;
  artifact_status?: Record<string, Record<string, { status: string }>>;
  convergence?: { status: string };
  input_digest: string;
  saved_case_labels?: Record<string, { label: string; entities: Record<string, string> }>;
  snapshot: { cases?: { case_id: string; input_ref?: { sha256: string } }[]; definition: { title: string; method: { version?: string; plugin_id: string } } };
  output?: { cases: { case_id: string; status: string; label?: string; artifacts?: Record<string, SavedTrace>; artifact_digests?: Record<string, string>; results?: { key: string; entity?: string; case?: string; status: string; value?: number; unit?: string }[] }[] };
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
  let cursor: number | null = 0;
  do {
    const page: { items: Summary[]; next_cursor: number | null } = await read(path + '?view=summary&limit=100&after=' + cursor, signal);
    for (const item of page.items) {
      if (item.workspace !== workspace || item.study !== study || (context.module && item.snapshot.module !== context.module)) continue;
      if (runId ? item.id === runId : !summary || item.sequence > summary.sequence) summary = item;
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
  const trace = verified ? selected?.artifacts?.[traceKey] : undefined;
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
    const display = (value: number, unit: string) => value.toLocaleString('zh-CN', { maximumFractionDigits: 2 }) + ' ' + unit;
    const condition = (value?: string) => ({ operating: '运行工况', rating: '单回路能力', 'rating-simultaneous': '全回路共同能力' })[value ?? ''] || value;
    const entity = (id?: string) => {
      const circuit = document?.circuits?.find(c => c.cables.some(cable => cable.id === id));
      const phase = circuit?.cables.find(c => c.id === id)?.phase;
      return phase ? [circuit?.label, phase + ' 相'].filter(Boolean).join(' · ') : run.saved_case_labels?.[selected.case_id]?.entities[id || ''] || id;
    };
    for (const h of headlines ?? []) if (h.case_id === selected.case_id && Number.isFinite(h.display_value) && h.display_unit)
      rows.push({ label: [h.title || h.label || h.key, entity(h.entity), condition(h.condition)].filter(Boolean).join(' · '), value: display(h.display_value!, h.display_unit), emphasis: h.key === 'ampacity' });
    for (const q of selected.results ?? []) if ((q.key === 'temperature_margin' && q.unit === 'K' || q.key === 'losses.total' && q.unit === 'W/m') && q.status === 'available' && Number.isFinite(q.value))
      rows.push({ label: [q.key === 'losses.total' ? '总损耗' : q.key === 'temperature_margin' ? '温度余量' : q.key, entity(q.entity), condition(q.case)].filter(Boolean).join(' · '), value: display(q.value!, q.unit!) });
    for (const goal of trace?.goal_checks ?? []) if (goal.key === 'conductor_temperature' && goal.unit === 'K' && Number.isFinite(goal.margin))
      rows.push({ label: ['温度余量', entity(goal.entity), condition(goal.condition)].filter(Boolean).join(' · '), value: display(goal.margin, 'K') });
  }
  const scene = document && savedScene(document, usable && run.status === 'succeeded' && selected?.status === 'succeeded' ? trace : undefined);
  return { run, rows, version, runId, selected, scene, document };
}

function useCurrentRun(context: HostActiveContext) {
  return useQuery({ queryKey: ['agent-object', context.workspaceId, context.studyId, context.runId, context.caseId, context.module],
    enabled: Boolean(context.workspaceId), queryFn: ({ signal }) => currentRun(context, signal) });
}

export function ResultSection({ href, caseId }: { href: string; caseId?: string }) {
  const url = new URL(href);
  const query = useCurrentRun({ workspaceId: url.searchParams.get('workspace') || undefined, studyId: decodeURIComponent(url.pathname.slice('study/'.length)), runId: url.searchParams.get('run') || undefined, caseId });
  if (query.isError) return <ErrorState title="保存截面读取失败" retrying={query.isFetching} detail={query.error.message} onRetry={() => void query.refetch()} />;
  return query.data?.scene ? <SavedSection scene={query.data.scene} /> : null;
}

export function CurrentObject({ context }: { context: HostActiveContext }) {
  const open = useOpen();
  const q = useCurrentRun(context);
  const saved = q.data;
  const domain = useQuery({ queryKey: ['agent-domain', context.workspaceId],
    enabled: Boolean(context.workspaceId && q.isSuccess && !saved),
    queryFn: ({ signal }) => read<{document: DomainDocument | null}>('/api/workspaces/' + encodeURIComponent(context.workspaceId!) + '/domain', signal) });
  const document = saved?.document || domain.data?.document;
  const scene = saved?.scene || (document && !saved && savedScene(document));
  const rows: SpecRow[] = [
    { label: '型号', value: document?.cable_types?.map(type => type.label).filter(Boolean).join('、') || context.modelLabel || '未提供' },
    { label: '敷设', value: document?.sections?.map(section => section.label || section.kind).join('、') || '未提供' },
    { label: '工况', value: context.caseLabel || saved?.selected?.label || saved?.run.saved_case_labels?.[saved.selected?.case_id || '']?.label || context.caseId || '未指定' },
  ];
  if (saved) rows.push({ label: '方法', value: saved.run.snapshot.definition.method.plugin_id + ' · ' + (saved.version || '版本未声明') }, ...saved.rows);
  return <>
    <SpecSheet className="max-w-full" title={context.objectTitle || context.studyTitle || context.label || '当前工程对象'}
      subtitle={saved ? '保存运行 #' + saved.run.sequence : q.isFetching ? '正在读取保存运行' : '尚无可展示的保存运行'} rows={rows} visibleCount={rows.length} />
    {scene && <SavedSection scene={scene} />}
    {domain.isError && <ErrorState title="读取工程输入失败" detail={domain.error.message} retrying={domain.isFetching} onRetry={() => void domain.refetch()} />}
    {q.isError && <ErrorState title="读取保存运行失败" detail={q.error.message} retrying={q.isFetching} onRetry={() => void q.refetch()} />}
    {saved && <Button variant="link" onClick={() => open('cablesim:study/' + encodeURIComponent(saved.run.study) + '?workspace=' + encodeURIComponent(context.workspaceId!) + '&run=' + encodeURIComponent(saved.runId))}>查看此保存运行</Button>}
  </>;
}
