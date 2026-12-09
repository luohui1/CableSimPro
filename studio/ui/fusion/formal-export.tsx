import { useState } from 'react';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { ItemActions, ItemContent, ItemDescription } from '@/components/ui/item';
import { SpecSheet } from '@/components/ui/assistant-ui/elements/spec-sheet';
import { Disclosure } from '@/kit/disclosure';

export interface RunPin { run_id: string; input_digest: string; output_digest: string }
type Kind = 'rating_table' | 'calculation' | 'specification' | 'research_report';
const titles = {rating_table:'载流量表',calculation:'计算书',specification:'规格书',research_report:'研究报告'};

export async function hostResponse(path: string, body?: unknown, human = false) {
  const res = await fetch(path, body === undefined ? {} : {method:'POST',
    headers:{'Content-Type':'application/json',...(human ? {'X-CableSim-Actor':'human'} : {})},body:JSON.stringify(body)});
  if (!res.ok) {
    const detail = (await res.json().catch(()=>({}))).detail;
    throw Error(detail?.message || (typeof detail === 'string' ? detail : '请求失败（'+res.status+'）'));
  }
  return res;
}

export function downloadBlob(blob: Blob, filename: string) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob); link.download = filename; link.click();
  setTimeout(()=>URL.revokeObjectURL(link.href),1000);
}

export function FormalExport({kind,workspace,pin,runs}: {kind: Kind; workspace: string; pin?: RunPin; runs?: RunPin[]}) {
  const [metadata,setMetadata] = useState({organization:'',number:'',revision:''});
  const [preview,setPreview] = useState<{request: object; digest: string; source: string; state: string; signatures: string}>();
  const [busy,setBusy] = useState(false), [message,setMessage] = useState('');
  async function execute(format?: 'pdf'|'xlsx') {
    setBusy(true); setMessage('');
    try {
      if (format && preview) {
        const file = await hostResponse('/api/formal-deliveries/export',{...preview.request,format,expected_model_digest:preview.digest});
        downloadBlob(await file.blob(),metadata.number+'-'+titles[kind]+'.'+format);
        setMessage(format.toUpperCase()+' 已导出');
      } else {
        const {revision} = await (await hostResponse('/api/workspaces/'+encodeURIComponent(workspace)+'/domain')).json();
        const source = {workspace_id:workspace, expected_revision:revision, runs:runs ?? (pin ? [pin] : []), specification_digest:undefined as string | undefined};
        if (kind === 'specification') source.specification_digest = (await (await hostResponse('/api/types/'+encodeURIComponent(workspace)+'/specification?audience=internal')).json()).digest;
        const request = {kind,source,document:metadata};
        const model = await (await hostResponse('/api/formal-deliveries/preview',request)).json();
        setPreview({request,digest:model.model_digest,source:model.source_digest,state:model.state.label,
          signatures:model.signatures.map((s: {label:string;name?:string})=>s.label+' · '+(s.name || '待签')).join(' / ')});
      }
    } catch (error) {setPreview(undefined);setMessage(error instanceof Error ? error.message : String(error));}
    finally {setBusy(false);}
  }
  return <Disclosure title={'签发'+titles[kind]}><ItemContent className="gap-3 p-3">
    {([['organization','单位名称'],['number','文件编号'],['revision','版次']] as const).map(([key,label])=>(
      <Input key={key} aria-label={label} placeholder={label} disabled={busy} value={metadata[key]} onChange={e=>{setMetadata({...metadata,[key]:e.target.value});setPreview(undefined);setMessage('');}} />))}
    <Button variant="outline" disabled={busy || Object.values(metadata).some(v=>!v.trim())} onClick={()=>void execute()}>核对文件与签栏</Button>
    {preview && <><SpecSheet title={titles[kind]} visibleCount={3} rows={[{label:'状态',value:preview.state},{label:'签栏',value:preview.signatures},{label:'来源 SHA256',value:preview.source}]} />
      <ItemActions>{(['pdf','xlsx'] as const).map(f=><Button key={f} disabled={busy} onClick={()=>void execute(f)}>导出 {f === 'xlsx' ? 'Excel' : 'PDF'}</Button>)}</ItemActions></>}
    <ItemDescription role="status">{busy ? '正在生成…' : message}</ItemDescription>
  </ItemContent></Disclosure>;
}
