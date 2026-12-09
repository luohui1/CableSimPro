import { DataTable } from '@/components/ui/assistant-ui/elements/data-table';
import { Button } from '@/components/ui/button';
import { ItemContent, ItemTitle, ItemDescription } from '@/components/ui/item';
import { TargetBar } from '@/kit/workbench/chart';
import { ScanPlot } from './scan-plot';
import { downloadBlob } from './formal-export';
import { caseName, entityName, parameterField, parameterSummary, quantityValue, runStatusNames } from '@shared/fusion-presentation';

export interface DriverInputs {
  definition: {driver?: {kind: string; target_key?: string; target_unit?: string; minimum?: number; target_entity?: string;
    samples?: {label: string; changes: Record<string,number>}[]}; method: {version?: string; plugin_id: string; release_digest?: string}};
  candidate_snapshots?: {payload: {name:string; specification?: {area_m2?: number}; cable_type?: {cores: {conductor:{nominal_area:number}}[]}}}[];
}
export interface DriverOutput {
  assessment?: {case_id:string; value:number|null; margin?:number|null; status:string; rating_basis_name?:string; reason?:{message:string}}[];
  cases: {case_id:string; status:string; error?:{message?:string}; artifact_digests?:Record<string,string>; results?:{
    key:string; entity?:string; case?:string; status:string; value?:number; unit?:string; reason?:{message?:string}}[]}[];
}
const verdicts: Record<string,string> = {satisfied:'满足',not_satisfied:'不满足',not_applicable:'不适用',failed:'失败'};

export function DriverResult({snapshot,output,recommended,runId,inputDigest,outputDigest}: {
  snapshot: DriverInputs; output: DriverOutput; recommended?: string; runId:string; inputDigest:string; outputDigest:string;
}) {
  const {driver,method} = snapshot.definition;
  if (driver?.kind === 'selection' && driver.target_key === 'ampacity' && driver.target_unit === 'A' && driver.minimum && snapshot.candidate_snapshots?.length) {
    const target = driver.minimum;
    const rows = (output.assessment ?? []).map(a=>{
      const match = /^case-(\d+)$/.exec(a.case_id);
      const candidate = match && snapshot.candidate_snapshots?.[Number(match[1])]?.payload;
      const area = candidate?.cable_type?.cores[0]?.conductor.nominal_area ?? candidate?.specification?.area_m2;
      return {id:a.case_id,name:candidate?.name || caseName(a.case_id),area:typeof area === 'number' ? Number((area*1e6).toPrecision(12)) : null,
        capacity:a.value,margin:a.margin,verdict:verdicts[a.status] || a.status,reason:a.reason?.message,basis:a.rating_basis_name};
    });
    const satisfying = rows.filter(r=>r.verdict === verdicts.satisfied && Number.isFinite(r.area));
    const smallest = Math.min(...satisfying.map(r=>r.area!));
    const choice = satisfying.find(r=>r.id === recommended && r.area === smallest) ?? satisfying.find(r=>r.area === smallest);
    const partial = rows.length < snapshot.candidate_snapshots.length || rows.some(row=>
      row.area === null || row.area < smallest && ![verdicts.satisfied,verdicts.not_satisfied].includes(row.verdict));
    return <ItemContent><ItemTitle>{choice ? (partial ? '已核算候选中的最小满足截面 · ' : '最小满足截面 · ')+choice.name : '候选截面核算'}</ItemTitle>
      <ItemDescription>目标 {target} A</ItemDescription>
      {choice && <TargetBar value={choice.capacity} target={target} max={Math.max(target,...rows.map(r=>r.capacity ?? 0))} tone="chosen" />}
      <DataTable locale="zh-CN" rowKey="id" columns={[{key:'name',label:'型号'},{key:'area',label:'截面 mm²'},{key:'capacity',label:'允许电流 A',nowrap:true},{key:'margin',label:'余量 A',nowrap:true},{key:'basis',label:'口径'},{key:'verdict',label:'判定',format:{kind:'badge',tones:{满足:'success',不满足:'danger',失败:'danger'}}},{key:'reason',label:'原因'}]}
        rows={rows.map(row=>({...row,capacity:quantityValue(row.capacity,'A'),margin:quantityValue(row.margin,'A')}))} /></ItemContent>;
  }
  if (!driver || !['sweep','batch'].includes(driver.kind)) return null;
  const batch = driver.kind === 'batch';
  const samples = batch ? output.cases.map((c,i) => ({label:c.case_id, changes:{'工况序号':i+1}})) : driver.samples;
  if (!samples?.length) return null;
  const entities = [...new Set(output.cases.flatMap(c=>(c.results ?? []).filter(q=>q.key === 'ampacity' && q.unit === 'A' && q.entity).map(q=>q.entity!)))];
  const rows = samples.flatMap((sample,i)=>{
    const c = batch ? output.cases[i] : output.cases.find(k=>k.case_id === 'case-'+i);
    const axes = Object.entries(sample.changes);
    return (entities.length ? entities : ['']).map(entity=>{
      const capacity = (condition:string) => {
        const q = c?.results?.filter(v=>v.key === 'ampacity' && v.unit === 'A' && v.entity === entity && v.case === condition);
        return c?.status === 'succeeded' && q?.length === 1 && q[0].status === 'available' && Number.isFinite(q[0].value) ? q[0].value! : null;
      };
      return {case_id:c?.case_id ?? 'case-'+i,label:sample.label,axis:axes.length === 1 ? axes[0][0] : '',x:axes.length === 1 ? axes[0][1] : null,entity,
        common:capacity('rating-simultaneous'), individual:capacity('rating'),status:c?.status ?? '未运行',reason:c?.error?.message ?? '',
        changes:batch ? JSON.stringify(snapshot.definition.driver && (snapshot.definition.driver as {cases?: unknown[]}).cases?.[i] || {}) : JSON.stringify(sample.changes),artifacts:JSON.stringify(c?.artifact_digests ?? {})};
    });
  });
  const exportCsv = () => {
    const header = ['运行ID','输入SHA256','输出SHA256','方法','版本','方法封签','工况','回路','扫描输入(SI)','共同能力(A)','条件上限(A)','状态','原因','工件SHA256'];
    const values = rows.map(row=>[runId,inputDigest,outputDigest,method.plugin_id,method.version,method.release_digest,row.case_id,row.entity,row.changes,row.common,row.individual,row.status,row.reason,row.artifacts]);
    const csv = [header,...values].map(row=>row.map(v=>'"'+String(v ?? '').replaceAll('"','""')+'"').join(',')).join('\r\n');
    downloadBlob(new Blob(['\uFEFF'+csv],{type:'text/csv;charset=utf-8'}),'扫描-'+runId+'.csv');
  };
  const trace = rows.filter(row=>row.entity === (entities.includes(driver.target_entity ?? '') ? driver.target_entity : entities[0]));
  const plot = trace.length && trace.every(row=>row.axis && row.axis === trace[0].axis && Number.isFinite(row.x));
  const field = parameterField(trace[0]?.axis || '');
  const axis = field.label + (field.unit ? ' (' + field.unit + ')' : '');
  const table = rows.map(row => ({...row,
    label:row.x !== null && !batch ? parameterSummary(row.axis,row.x) : caseName(row.case_id,row.label),
    entity:entityName(row.entity), status:runStatusNames[row.status] ?? '状态待核对',
    common:quantityValue(row.common,'A'), individual:quantityValue(row.individual,'A'),
  }));
  return <ItemContent><ItemTitle>{batch ? '批量工况' : '双口径参数扫描'}</ItemTitle>
    {Boolean(plot) && <ScanPlot rows={trace.map(row=>({...row,x:row.x!+(field.offset ?? 0)}))} axis={axis} entity={entityName(trace[0].entity)} />}
    <DataTable locale="zh-CN" columns={[{key:'label',label:'采样点'},{key:'entity',label:'回路'},{key:'common',label:'共同能力 A',nowrap:true},{key:'individual',label:'条件上限 A',nowrap:true},{key:'status',label:'状态',format:{kind:'badge',tones:{已完成:'success',失败:'danger',部分完成:'warning'}}},{key:'reason',label:'原因'}]} rows={table} />
    <Button variant="outline" onClick={exportCsv}>下载溯源 CSV</Button></ItemContent>;
}
