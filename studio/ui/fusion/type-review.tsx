import { useState } from 'react';
import { useAui } from '@assistant-ui/react';
import { useQuery } from '@tanstack/react-query';
import { cableShape } from '@shared/geometry';
import type { CableType, Material, DomainDocument } from '@shared/types';
import { CableGlyph } from '@/canvas/cable-glyph';
import { Button } from '@/components/ui/button';
import { ItemContent, ItemDescription, ItemTitle } from '@/components/ui/item';
import { DataTable } from '@/components/ui/assistant-ui/elements/data-table';
import { DocumentReference } from '@/components/ui/assistant-ui/elements/document-reference';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Disclosure } from '@/kit/disclosure';
import { FormalExport, hostResponse } from './formal-export';
import { hostContextStore } from './open';

interface Drawing { cable: CableType; materials: Material[] }
function shape(input: Drawing) {
  try { return cableShape(input.cable,input.materials); } catch { return undefined; }
}
function DrawingView({drawing,ring,label,radius}: {drawing:Drawing;ring?:string;label:string;radius?:number}) {
  const model = shape(drawing);
  if (!model || !(model.radius > 0)) return <ItemDescription>{label} · 截面缺少可绘制结构</ItemDescription>;
  return <svg className="mx-auto h-32 max-w-full" viewBox="0 0 140 140" role="img" aria-label={label}>
    <CableGlyph shape={model} x={70} y={70} scale={64/(radius || model.radius)} selectedRing={ring} /></svg>;
}

type ImpactRow = {id:string;channel:string;label:string;before?:number|string;after?:number|string;delta?:number;unit?:string;reason?:string};
interface ImpactSource {method:{plugin_id:string;version:string}; request_digest:string}
const channels: Record<string,string> = {geometry:'结构用料',electrical:'电气',short_circuit:'短路',standards:'国标'};
export function TypeImpact({id}: {id:string}) {
  const result = useQuery({queryKey:['type-impact',id],enabled:false,retry:false,queryFn:async()=>{
    const response = await hostResponse('/api/agent/proposals/'+encodeURIComponent(id)+'/type-impact',{});
    return response.json() as Promise<{documents: Drawing[]; rows: ImpactRow[]; revision:number; sources:Record<string,ImpactSource>}>;
  }});
  const scaleRadius = result.data && Math.max(...result.data.documents.map(d=>shape(d)?.radius ?? 0));
  return <ItemContent><Button variant="outline" disabled={result.isFetching} onClick={()=>void result.refetch()}>
    {result.isFetching ? '正在计算两个结构…' : '试算五通道改动差值'}</Button>
    {result.error && <ItemDescription role="alert">{result.error.message}</ItemDescription>}
    {result.data && <><ItemTitle>保存结构与提案 · 修订 {result.data.revision} · 未保存试算</ItemTitle>
      <div className="grid grid-cols-2">{result.data.documents.map((drawing,i)=><DrawingView key={i} drawing={drawing} radius={scaleRadius} label={i ? '拟修改结构' : '原结构'} />)}</div>
      {Object.entries(channels).map(([key,title])=><Disclosure key={key} title={title} defaultOpen={key==='geometry'}>
        {result.data!.sources[key] && <ItemDescription className="break-all">{result.data!.sources[key].method.plugin_id} · {result.data!.sources[key].method.version} · 输入 SHA256 {result.data!.sources[key].request_digest}</ItemDescription>}
        <DataTable locale="zh-CN" rowKey="id" rows={result.data!.rows.filter(row=>row.channel === key).map(row=>{
          const millimetres=row.id==='outer_diameter' && row.unit==='m';
          const display=(v:ImpactRow['before'])=>typeof v==='number' ? Number((v*(millimetres ? 1000 : 1)).toPrecision(8)) : v;
          return {...row,unit:millimetres ? 'mm' : row.unit,before:display(row.before),after:display(row.after),delta:display(row.delta)};
        })} columns={[
          {key:'label',label:'指标'},{key:'before',label:'原结构'},{key:'after',label:'拟修改'},{key:'delta',label:'差值'},
          {key:'unit',label:'单位'},{key:'reason',label:'依据或缺项'}]} /></Disclosure>)}</>}
  </ItemContent>;
}

interface Check {
  id:string; title:string; target?:{scope:string;core_id?:string;role?:string}; verdict:string; limit?:number;
  actual?:number; unit?:string; comparison?:string; standard?:string; clause?:string; pdf_page?:number; reason?:string;
}
const verdict:Record<string,string> = {passed:'满足',failed:'不满足',uncovered:'未覆盖',missing:'待补数据'};
export function StandardRings({document,checks,workspace,canRepair}: {document:DomainDocument;checks:Check[];workspace:string;canRepair:boolean}) {
  const aui = useAui(), [active,setActive] = useState('');
  const row = checks.find(r=>r.id === active) ?? checks.find(r=>r.verdict === 'failed') ?? checks[0];
  if (!row || !document.cable_types?.[0]) return null;
  const target = row.target, ring = target?.role && (target.core_id || (target.scope === 'common' && 'common'));
  const context = hostContextStore.getState();
  const repair = canRepair && context.workspaceId === workspace && context.objectKind === 'type' && row.verdict === 'failed' && row.unit === 'mm'
    && row.comparison === '>=' && Number.isFinite(row.limit) && row.id.includes('.thickness:') && ring;
  const prompt = '核对当前型号的保存国标条款 '+row.standard+' '+row.clause+'（'+row.id+'）。以 type_read 核实稳定字段和当前修订，仅对 '+row.title+' 提出改至 '+row.limit+' mm 的结构提案，等待我审阅。';
  return <Disclosure title={'国标逐层核对 · '+checks.length+' 项'}><ItemContent className="gap-2 p-3">
    <Select value={row.id} onValueChange={v=>setActive(v ?? '')}>
      <SelectTrigger aria-label="选择核对条款"><SelectValue>{row.title}</SelectValue></SelectTrigger>
      <SelectContent>{checks.map(r=><SelectItem key={r.id} value={r.id}>{r.title} · {verdict[r.verdict] ?? r.verdict}</SelectItem>)}</SelectContent>
    </Select>
    <DrawingView drawing={{cable:document.cable_types[0],materials:document.materials}} ring={ring ? ring+'/'+target!.role : undefined} label={row.title} />
    <ItemTitle>{verdict[row.verdict] ?? row.verdict} · {row.title}</ItemTitle>
    <ItemDescription>{row.actual != null ? '核对值 '+row.actual+' '+(row.unit ?? '')+' · ' : ''}{row.limit != null && '要求 '+row.comparison+' '+row.limit+' '+(row.unit ?? '')}</ItemDescription>
    {row.reason && <ItemDescription>{row.reason}</ItemDescription>}
    {row.standard && (row.pdf_page ? <DocumentReference title={[row.standard,row.clause].filter(Boolean).join(' · ')} activePage={row.pdf_page} anchors={[]} /> : <ItemDescription>{row.standard} {row.clause}</ItemDescription>)}
    {repair && <Button variant="outline" onClick={()=>aui.thread().append(prompt)}>提出厚度修补方案</Button>}
  </ItemContent></Disclosure>;
}

export function TypeReview({workspace, initialOpen = false}: {workspace:string; initialOpen?:boolean}) {
  const [opened,setOpened] = useState(initialOpen), [message,setMessage] = useState(''), [busy,setBusy] = useState(false);
  const [requestId,setRequestId] = useState<string>();
  const query = useQuery({queryKey:['type-standard-review',workspace],enabled:opened,queryFn:async()=>{
    const path = encodeURIComponent(workspace);
    const spec = await (await hostResponse('/api/types/'+path+'/specification?audience=internal&view=detail')).json();
    const input = await (await hostResponse('/api/workspaces/'+path+'/domain')).json();
    if (input.revision !== spec.payload.revision) throw Error('读取期间型号修订已变化，请重新读取。');
    const current = spec.payload.sources.some((s:{channel:string;workspace_revision:number;freshness:string})=>s.channel==='standards' && s.workspace_revision === input.revision && s.freshness==='current');
    return {revision:input.revision as number,document:input.document as DomainDocument,
      checks:current ? spec.payload.results.standards?.artifact?.rows as Check[] ?? [] : []};
  }});
  async function generate() {
    if (!query.data) return;
    const id = requestId || crypto.randomUUID(); setRequestId(id); setBusy(true); setMessage('');
    try {
      const data = await (await hostResponse('/api/types/'+encodeURIComponent(workspace)+'/specification/generate',{
        expected_revision:query.data.revision,request_id:id,audience:'internal',scope_acknowledged:true},true)).json();
      setMessage(data.status==='generated' ? '规格书依据已生成 · '+data.digest : data.message || data.status);
      setRequestId(undefined); await query.refetch();
    } catch(e) {setMessage(e instanceof Error ? e.message : String(e));}
    finally {setBusy(false);}
  }
  return <ItemContent><Button variant="outline" onClick={()=>{setOpened(true); if (opened) void query.refetch();}}>读取型号与国标核对</Button>
    {query.isFetching && <ItemDescription>正在读取保存证据…</ItemDescription>}
    {query.error && <ItemDescription role="alert">{query.error.message}</ItemDescription>}
    {query.data && <>{initialOpen && query.data.document.cable_types?.[0] && <DrawingView drawing={{cable:query.data.document.cable_types[0],materials:query.data.document.materials}} label={query.data.document.cable_types[0].label || '型号结构断面'} />}{query.data.checks.length ? <StandardRings document={query.data.document} workspace={workspace} checks={query.data.checks} canRepair />
      : <ItemDescription>本修订尚无已保存的国标核对结果。</ItemDescription>}
      <Button variant="outline" disabled={busy} onClick={()=>void generate()}>{busy ? '正在生成…' : '确认适用范围并生成本修订规格书依据'}</Button></>}
    {message && <ItemDescription role="status">{message}</ItemDescription>}
    <FormalExport kind="specification" workspace={workspace} /></ItemContent>;
}
