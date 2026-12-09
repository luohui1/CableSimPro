import { savedMethodVersion } from './method-version.ts';

export type Activity =
  | { kind: 'plan'; goals: { id: string; label: string; satisfied: boolean }[] }
  | { kind: 'jobs'; jobs: { job_id: string; job_status: string; completed_levels: number }[] }
  | { kind: 'document'; title: string; page: number; quote?: string }
  | { kind: 'sheet'; title: string; rows: { label: string; value: string }[] }
  | { kind: 'preview'; rows: { label: string; value: string }[] }
  | { kind: 'comparison'; names: string[]; quantities: ComparedQuantity[]; conditions?: {name: string; input: string; parameters: string; method: string}[]; crosschecks?: ComparedQuantity[]; interpretation: string };

export interface ComparedQuantity { name?: string; label: string; unit: string; baseline: number; value: number; difference: number }

export function comparedActivity(comparison: Record<string,any>, requested:string[]): Extract<Activity,{kind:'comparison'}> | undefined {
  const sources = comparison.sources, diffs = comparison.differences;
  if (!Array.isArray(sources) || sources.length !== requested.length ||
      !sources.every((s,i)=>s.run_id === requested[i] && savedMethodVersion(s.snapshot?.definition?.method)) ||
      !Array.isArray(diffs) || diffs.length !== sources.length-1 ||
      !diffs.every((d,i)=>d.baseline_run_id === requested[0] && d.run_id === requested[i+1])) return;
  const names = sources.map(s=>[s.snapshot.definition.title,s.created && new Date(s.created).toLocaleString('zh-CN')].filter(Boolean).join(' · '));
  const quantities = (list:any[]|undefined,name:string) => (list ?? []).filter(q=>q.unit &&
    [q.baseline,q.value,q.difference].every(Number.isFinite)).map(q=>({name,label:[q.title || q.key,q.case_id,q.entity,q.condition,q.method?.plugin_id].filter(Boolean).join(' · '),
    unit:q.unit,baseline:q.baseline,value:q.value,difference:q.difference}));
  const same = (v:boolean)=>v ? '相同' : '不同';
  return {kind:'comparison',names,interpretation:comparison.interpretation ?? '',
    quantities:diffs.flatMap((d,i)=>quantities(d.quantities,names[i+1])),
    conditions:diffs.map((d,i)=>({name:names[i+1],input:same(d.same_input),parameters:same(d.same_parameters),method:same(d.same_method)})),
    crosschecks:sources.flatMap((s,i)=>quantities(s.crosscheck,names[i]))};
}

export function activityFor(name: string, data: Record<string, any>): Activity | undefined {
  if (name === 'fem_comparison_read' && Array.isArray(data.comparisons)) {
    const rows = (data.limitations ?? []).map((value: string) => ({ label: '适用限制', value }));
    for (const comparison of data.comparisons) {
      if (comparison.reason || comparison.conclusion) rows.push({ label: comparison.case_id || '工况', value: comparison.reason || comparison.conclusion });
      const converged = comparison.status === 'converged' || data.convergence?.status === 'converged';
      if (!converged || !savedMethodVersion(data.method)) continue;
      for (const item of comparison.results ?? []) if (Number.isFinite(item.value) && item.unit)
        rows.push({ label: [comparison.case_id, item.method, item.entity, item.condition, item.key].filter(Boolean).join(' · '), value: item.value + ' ' + item.unit });
    }
    return { kind: 'sheet', title: '有限元复核记录', rows };
  }
  if (name === 'rating_model_list' && Array.isArray(data.items)) return { kind: 'sheet', title:'可选型号版本',
    rows:data.items.map(item => ({ label:item.name, value:[item.version,item.content_sha256].filter(Boolean).join(' · ') })) };
  if (name === 'study_input_check' && typeof data.ready === 'boolean') return { kind:'sheet',title:'研究输入预检',
    rows:[{label:'预检状态',value:data.ready && !data.partial ? '通过' : '有缺项'}, ...(data.lock_digest ? [{label:'预检摘要',value:data.lock_digest}] : [])] };
  if (name === 'resource_read' && data.resource?.kind === 'document_page' && Number.isInteger(data.resource.page)) {
    const value = data.page?.value;
    const quote = typeof value?.text === 'string' ? value.text : data.page?.view === '/text' && typeof value === 'string' ? value : undefined;
    return { kind:'document', title:value?.title || data.resource.id, page:data.resource.page, quote };
  }
  if (name === 'task_plan' && Array.isArray(data.goals)) return { kind: 'plan', goals: data.goals.map(g => ({ id: g.id, label: g.description, satisfied: g.status === 'satisfied' })) };
  if (name === 'hpc_job_list' && Array.isArray(data.jobs)) return { kind: 'jobs', jobs: data.jobs };
  if (data.receipt?.kind === 'hpc_job') return { kind: 'jobs', jobs: [data.receipt] };
  const preview = name === 'study_preview' && data.preview === true ? data : data.receipt?.kind === 'preview' ? data.receipt : undefined;
  if (preview?.persisted === false && preview.status === 'succeeded')
    return { kind: 'preview', rows: (preview.headlines ?? []).filter((h: any) => Number.isFinite(h.display_value) && typeof h.display_unit === 'string' && h.display_unit).map((h: any) => ({
      label: [h.title || h.key, h.condition, h.entity].filter(Boolean).join(' · '), value: (['A','°C','K'].includes(h.display_unit) ? h.display_value.toFixed(1) : h.display_value) + ' ' + h.display_unit })) };
}
