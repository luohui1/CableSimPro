import { useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { message, numeric, optionalRecord, text } from '@/api/client';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Field, FieldError, FieldLabel } from '@/components/ui/field';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';
import { Select } from '@/components/ui/select';
import { DataTable } from '@/components/data-table';
import { EmptyState, ErrorState, LoadingState } from '@/components/states';
import { ConvergenceChart } from './convergence-chart';
import { convergenceJobOperationRequest, matchConvergenceJobs } from './convergence-jobs';
import { hpcJson, hpcStatus, savedRunLabel } from './run-label';
import './field.css';

const records = (value: unknown) => Array.isArray(value) ? value.map(optionalRecord) : [];

// 作业身份匹配是纯逻辑，单独放在 convergence-jobs.ts，这里只做转出以保持既有导入路径。
export {
  convergenceJobOwnRunIds,
  convergenceJobInheritedRunIds,
  convergenceJobRunIds,
  matchConvergenceJobs,
  matchConvergenceJobForRun,
  convergenceJobOperationRequest,
} from './convergence-jobs';
export type { ConvergenceJobMatch } from './convergence-jobs';

export function AdaptiveConvergence({ run }: { run: Record<string, unknown> }) {
  const [open, setOpen] = useState(false), [budget, setBudget] = useState('100');
  const [retainDomains, setRetainDomains] = useState('2');
  const [error, setError] = useState(''), [busy, setBusy] = useState(false), lock = useRef(false), request = useRef({ scope: '', id: '' });
  const wid = text(run.workspace), sid = text(run.study);
  const history = useQuery({ queryKey: ['adaptive-convergence', wid, sid], enabled: !!wid && !!sid, staleTime: 3000,
    queryFn: ({ signal }) => hpcJson(`/convergence?workspace=${encodeURIComponent(wid)}&study=${encodeURIComponent(sid)}`, { signal }),
    refetchInterval: query => records(query.state.data?.items).some(row => ['queued', 'running'].includes(text(row.status))) ? 3000 : false, retry: false });
  const historyItems = records(history.data?.items);
  const [choice, setChoice] = useState<{ runId: string; jobId: string }>();
  const runId = text(run.id);
  const chosenJobId = choice?.runId === runId ? choice.jobId : '';
  // 父作业与续作会同时关联同一运行：命中不唯一时先显示作业身份，由人选定后再操作。
  const match = matchConvergenceJobs(historyItems, runId);
  const item = match.ambiguous ? match.candidates.find(row => text(row.id) === chosenJobId) : match.job;
  const jobLock = match.ambiguous && !item ? '多个收敛作业都关联到所选运行；停止与恢复已锁定，请先选定作业身份。' : '';
  const pendingRating = item?.status === 'completed' && optionalRecord(item.verdict).status === 'converged' && !item.rating_run_id;
  const continuation = item && (pendingRating || ['cancelled', 'blocked', 'budget_exhausted', 'failed'].includes(text(item.status)))
    ? records(item.rows).filter(row => row.kind === 'mesh').at(-1) : undefined;
  const active = item && ['queued', 'running'].includes(text(item.status));
  const verdict = optionalRecord(item?.verdict);
  const domains = records(item?.rows).filter(row => row.kind === 'domain');
  const savedTolerance = numeric(verdict.tolerance_k) ?? .1;
  const verifiedDomains = verdict.mesh_passed ? domains.map((row, index) => ({ row, levels: index + 1 })).filter(({ levels }) => levels >= 2 && domains.slice(levels - 2, levels).every(row => numeric(row.change_k) !== null && Number(row.change_k) < savedTolerance)) : [];
  const selectedDomainLevels = verifiedDomains.some(value => value.levels === Number(retainDomains)) ? Number(retainDomains) : verifiedDomains[0]?.levels;
  const execution = optionalRecord(item?.current_execution), pending = optionalRecord(item?.pending);
  const queued = execution.state === 'queued' || (Array.isArray(execution.slurm_states) && execution.slurm_states.includes('PENDING'));
  const collectionFailed = item?.status === 'failed' && execution.state === 'collecting' && Array.isArray(execution.slurm_states) && execution.slurm_states.length > 0 && execution.slurm_states.every(state => state === 'COMPLETED');
  const savedProof = optionalRecord(run.convergence), tolerance = Math.min(.1, numeric(savedProof.tolerance_k) ?? .1);
  const sourceTitle = text(optionalRecord(optionalRecord(run.snapshot).definition).title) || '保存研究';
  // 候选作业的身份：名称、状态、创建时间与作业 ID，并标明是哪一类命中。
  const jobOption = (row: Record<string, unknown>) => {
    const jobId = text(row.id);
    const created = text(row.created);
    return { value: jobId, group: '收敛作业身份',
      label: `${text(row.title).replace(/ · 自动收敛$/, '') || sourceTitle} · ${hpcStatus(text(row.status))}${created ? ' · ' + created : ''}`,
      description: `作业 ${jobId} · ${match.executed.includes(row) ? '本作业执行或锚定此运行' : '续作继承此运行'}` };
  };
  const parameters = optionalRecord(optionalRecord(item?.definition).parameters ?? optionalRecord(optionalRecord(run.snapshot).definition).parameters);
  const savedCase = records(optionalRecord(run.output).cases)[0];
  const savedBoundary = optionalRecord(optionalRecord(optionalRecord(savedCase?.artifacts)['x-cablesim.simulation-bundle']).result).outer_boundary;
  const boundaryKind = optionalRecord(savedBoundary).kind || records(item?.rows ?? savedProof.rows).at(-1)?.outer_boundary || parameters.outer_boundary;
  const boundary = boundaryKind === 'kennelly_image' ? 'Kennelly 镜像远场' : '环境定温截断';
  const validation = optionalRecord(item?.validation_history);
  const selectedBounds = optionalRecord(optionalRecord(item?.domain_parameters).domain_options).bounds_m;
  const selectedDepth = Array.isArray(selectedBounds) ? Number(selectedBounds[3]) - Number(selectedBounds[1]) : null;
  const displayRows = records(validation.rows).length ? [...records(validation.rows), ...records(item?.rows).filter(row => row.kind === 'rating')] : records(item?.rows ?? savedProof.rows);
  const rows: (Record<string, unknown> & { id: string })[] = displayRows.map((row, index) => {
    const attempt = [...records(item?.history_attempts), ...records(item?.attempts)].find(attempt => attempt.run_id === row.run_id), execution = optionalRecord(attempt?.execution ?? (row.run_id === item?.source_run_id ? item?.source_execution : undefined));
    const start = Date.parse(text(execution.started)), end = Date.parse(text(execution.finished));
    return { sequence: run.sequence, created: run.created, run_id: run.id, ...row, id: String(index),
      core_hours: numeric(attempt?.actual_cpu_seconds ?? execution.actual_cpu_seconds) === null ? null : Number(attempt?.actual_cpu_seconds ?? execution.actual_cpu_seconds) / 3600,
      wall_seconds: Number.isFinite(start) && Number.isFinite(end) ? (end-start)/1000 : null };
  });
  async function perform(action: 'start' | 'cancel' | 'resume') {
    if (lock.current) return;
    if (action === 'start' && (!Number.isFinite(Number(budget)) || Number(budget) <= 0 || Number(budget) > 2000)) { setError('累计核时预算须大于 0 且不超过 2000。'); return; }
    lock.current = true; setBusy(true); setError('');
    try {
      if (action === 'start') {
        const sourceRun = continuation?.run_id ?? run.id, sourceStudy = continuation ? text(item?.study) : sid;
        const retained = continuation ? selectedDomainLevels : null;
        const scope = `${wid}:${sourceStudy}:${text(sourceRun)}:${continuation ? text(item?.id) : ''}:${retained}`;
        if (request.current.scope !== scope) request.current = { scope, id: crypto.randomUUID() };
        await hpcJson(`/workspaces/${encodeURIComponent(wid)}/studies/${encodeURIComponent(sourceStudy)}/convergence`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ request_id: request.current.id, source_run_id: sourceRun, max_core_hours: Number(budget), tolerance_k: tolerance, max_steps: 12, budget_confirmed: true, max_nodes: 4000000, upgrade_method: true, calculate_final_rating: true,
            ...(continuation ? { continue_from: item?.id } : {}), ...(retained ? { retain_domain_levels: retained } : {}) }) });
      } else {
        const request = convergenceJobOperationRequest(item, action);
        if (!request) return;
        await hpcJson(request.path, { method: 'POST' });
      }
      setOpen(false); await history.refetch();
    } catch (failure) { setError(message(failure)); }
    finally { lock.current = false; setBusy(false); }
  }
  return <section className="input-section fem-convergence" aria-label="自动加密与扩域">
    <div className="hpc-actions"><h3>自动加密与扩域</h3>{!item && !jobLock && <Button disabled={busy || history.isPending || !!history.error} onClick={() => setOpen(true)}>设置收敛预算</Button>}
      {(active || item?.status === 'interrupted' || !!jobLock) && <Button variant="ghost" disabled={busy || !!jobLock || !!item?.cancel_requested} title={jobLock || undefined} onClick={() => void perform('cancel')}>{item?.cancel_requested ? '取消待确认' : '停止后续级别'}</Button>}
      {(item?.status === 'interrupted' || collectionFailed || !!jobLock) && <Button disabled={busy || !!jobLock} title={jobLock || undefined} onClick={() => void perform('resume')}>{collectionFailed ? '回收原作业结果' : '恢复原作业'}</Button>}
      {continuation && <Button disabled={busy} onClick={() => setOpen(true)}>{pendingRating ? '完成载流量封存' : '用当前版本继续'}</Button>}
      {history.error && <Button variant="ghost" onClick={() => void history.refetch()}>重试</Button>}
    </div>
    {(history.error || error) && !open && <ErrorState description={error || message(history.error)} />}
    {history.isPending ? <LoadingState title="读取逐级收敛记录" /> : jobLock ? <Alert variant="warning"><AlertDescription>{jobLock}</AlertDescription></Alert> : !item && !history.error ? rows.length ? <Alert variant="warning"><AlertDescription>无关联收敛记录（未匹配到当前运行的收敛作业；已隐藏停止与恢复操作）。保存核验{savedProof.status === 'converged' ? '已达到门槛' : '尚未收敛'} · 门槛 {tolerance} K。</AlertDescription></Alert> : <EmptyState title="无关联收敛记录" description={historyItems.length > 0 ? '当前研究存在其他运行的收敛作业，但未关联到所选运行；已隐藏停止与恢复操作。' : '当前运行尚未关联自动收敛作业。网格尺寸逐级减半，计算域宽度与深度逐级加倍；保留原门槛。'} /> : item && <>
      <dl className="field-scope"><div><dt>状态</dt><dd>{hpcStatus(item.status)} · {verdict.status === 'converged' ? '达到门槛' : '尚未收敛'}</dd></div>
        <div><dt>门槛</dt><dd>网格与扩域各连续两级变化均小于 {numeric(verdict.tolerance_k) ?? .1} K</dd></div>
        <div><dt>边界</dt><dd>{boundary} · 地表等温</dd></div>
        {records(validation.rows).length > 0 && <div><dt>最终计算域</dt><dd>深 {selectedDepth ?? '—'} m · 后续扩域验证保留为历史</dd></div>}
        {active && <div><dt>当前级别</dt><dd>第 {rows.length+1} 级 · {pending.kind === 'domain' ? '扩域' : pending.kind === 'rating' ? '最终载流量' : '网格'} · {queued ? `排队位置 ${numeric(execution.queue_position) ?? '调度器未提供'}` : hpcStatus(text(execution.state) || text(item.status))}</dd></div>}
        <div><dt>核时</dt><dd>{(numeric(item.live_core_hours) ?? numeric(item.actual_core_hours))?.toFixed(5)} / {numeric(optionalRecord(item.request).max_core_hours)} 核时</dd></div>
        <div><dt>后续一级预算</dt><dd>预检与求解上限 {numeric(item.per_step_upper_core_hours)?.toFixed(3)} 核时</dd></div>
      </dl>
      {verdict.status !== 'converged' && <Alert variant="warning"><AlertDescription>尚未收敛：{verdict.mesh_passed ? '扩域' : verdict.domain_passed ? '网格' : '网格与扩域'}未达到连续两级门槛{item.reason ? `；${text(item.reason)}` : '。'}</AlertDescription></Alert>}
      {item.status === 'failed' && verdict.status === 'converged' && <Alert variant="destructive"><AlertDescription>温度收敛已达标；最终允许电流运行失败：{text(item.reason)}</AlertDescription></Alert>}
      {records(item.attempts).filter(row => row.status === 'preflight_failed').map((row, index) => <p key={index}>{row.kind === 'mesh' ? '网格加密' : '计算域扩展'}：{records(row.errors).map(error => error.path === '/parameters/mesh/max_nodes' ? text(error.message).split('；')[0] + '；请增大起始网格尺寸并重新验证，保留原场阶次与收敛门槛。' : text(error.message)).join('；')}</p>)}
    </>}
    {match.ambiguous && <Select label="收敛作业身份" value={text(item?.id)} onChange={jobId => setChoice({ runId, jobId })} options={match.candidates.map(jobOption)} />}
    {rows.length > 0 && <>
      <ConvergenceChart label="逐级网格热点温差" unit="K" threshold={tolerance} values={rows.filter(row => row.kind === 'mesh').map(row => numeric(row.change_k))} />
      <ConvergenceChart label="逐级扩域热点温差" unit="K" threshold={tolerance} values={rows.filter(row => row.kind === 'domain' && row.mesh_size_m === rows.filter(item => item.kind === 'mesh').at(-1)?.mesh_size_m).map(row => numeric(row.change_k))} />
      <DataTable label="自动收敛保存记录" columns={[
        { id: 'kind', label: '级别', render: row => row.kind === 'mesh' ? '网格加密' : row.kind === 'rating' ? '最终允许电流' : '计算域扩展' },
        { id: 'mesh', label: '网格 m', numeric: true, render: row => numeric(row.mesh_size_m)?.toFixed(5) },
        { id: 'domain', label: '域深 m', numeric: true, render: row => Array.isArray(row.bounds_m) ? Number(row.bounds_m[3])-Number(row.bounds_m[1]) : '—' },
        { id: 'nodes', label: '自由度', numeric: true, render: row => numeric(row.nodes) },
        { id: 'temperature', label: '热点 °C', numeric: true, render: row => numeric(row.hotspot_k) === null ? '—' : (Number(row.hotspot_k) - 273.15).toFixed(3) },
        { id: 'delta', label: '变化 K', numeric: true, render: row => row.kind === 'rating' ? '—' : numeric(row.change_k)?.toFixed(4) ?? '基准' },
        { id: 'hours', label: '核时', numeric: true, render: row => numeric(row.core_hours)?.toFixed(4) ?? '原记录' },
        { id: 'wall', label: '墙钟 s', numeric: true, render: row => numeric(row.wall_seconds) ?? '原记录' },
        { id: 'run', label: '保存运行', render: row => savedRunLabel(row, text(row.study_name) || (item ? row.run_id === item.source_run_id ? text(item.title).replace(/ · 自动收敛$/, '') : text(item.title) : sourceTitle)) },
      ]} groups={[{ id: 'levels', label: '级别', rows }]} rowLabel={row => `级别 ${Number(row.id) + 1}`} showGroups={false} />
    </>}
    <Dialog open={open} onOpenChange={setOpen} title="确认收敛研究预算" description="逐级提交 dg83；达到门槛即停，资源不足或预算耗尽时保留已有结果。" initialFocus="form"
      actions={<Button variant="primary" disabled={busy} onClick={() => void perform('start')}>{busy ? '提交中…' : '确认预算并开始'}</Button>}>
      <Field className="hpc-budget">
        <FieldLabel htmlFor="convergence-budget-input">累计核时预算</FieldLabel>
        <InputGroup>
          <InputGroupInput id="convergence-budget-input" type="number" min="0.001" max="2000" step="0.1" value={budget} onChange={event => setBudget(event.target.value)} aria-invalid={!!error} aria-describedby={error ? 'convergence-budget-error' : undefined} />
          <InputGroupAddon align="inline-end">核时</InputGroupAddon>
        </InputGroup>
      </Field>
      {continuation && verifiedDomains.length > 0 && <Select label="已验证计算域" value={String(selectedDomainLevels ?? '')} onChange={setRetainDomains} options={verifiedDomains.map(({ row, levels }) => ({ value: String(levels), label: `深 ${Array.isArray(row.bounds_m) ? Number(row.bounds_m[3]) - Number(row.bounds_m[1]) : '—'} m · 两类门槛已通过`, group: '已验证计算域' }))} />}
      <p>最多 12 级；每级网格减半或域加倍；门槛保留 {tolerance} K。</p>
      <p>使用已安装方法版本，完整计算网格上限 400 万节点；原保存运行保留。</p>
      <p>逐级核验温度；达到门槛后在最终网格反求允许电流。</p>
      {error && <FieldError id="convergence-budget-error">{error}</FieldError>}
    </Dialog>
  </section>;
}
