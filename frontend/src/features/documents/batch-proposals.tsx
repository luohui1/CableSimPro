import { useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import * as documents from '@/api/documents';
import { message } from '@/api/client';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog } from '@/components/ui/dialog';
import { Disclosure } from '@/components/ui/disclosure';
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { LoadingState } from '@/components/states';
import { displayName } from '@/lib/display-names';
import { engineeringQuantity } from '@/lib/format';
import { downloadJson } from '@/lib/download';

export type QueuedProposal = Omit<documents.ProposalInput, 'request_id'>;
export function BatchProposals({did, batchId, items, onRemove, onCreated}: {
  did:string; batchId:string; items:QueuedProposal[]; onRemove:(id:string)=>void; onCreated:(id:string)=>void;
}) {
  const cache=useQueryClient(), lock=useRef(false), ids=useRef(new Map<string,string>());
  const [busy,setBusy]=useState(false), [error,setError]=useState(''), [open,setOpen]=useState(false), [ack,setAck]=useState(false), [approver,setApprover]=useState('');
  const saved=useQuery({queryKey:['document-batch',did,batchId],queryFn:({signal})=>documents.batchInfo(did,batchId,signal),enabled:!!batchId});
  const id=(key:string)=>{if(!ids.current.has(key))ids.current.set(key,crypto.randomUUID());return ids.current.get(key)!;};
  async function perform(action:()=>Promise<void>){if(lock.current)return;lock.current=true;setBusy(true);setError('');try{await action();}catch(e){setError(e instanceof TypeError?'连接中断，批量清单已保留；请重试同一操作。':message(e));}finally{lock.current=false;setBusy(false);}}
  if (!items.length && !batchId) return null;
  return <section className="document-batch" aria-label="多规格批量提案">
    <div className="document-batch-controls"><h2>{saved.data?.status==='approved'?'批量型号草稿已生成':'多规格批量提案'}</h2>
    {!batchId && <Button disabled={items.length<2} loading={busy} onClick={()=>void perform(async()=>{
      const body={items:items.map(item=>({...item,request_id:id('item:'+JSON.stringify(item))}))};
      const batch=await documents.batchPropose(did,{...body,request_id:id('batch:'+JSON.stringify(body))});
      cache.setQueryData(['document-batch',did,batch.id],batch);onCreated(batch.id);
    })}>生成 {items.length} 个规格提案</Button>}
    {saved.data?.status==='proposed' && <Button disabled={busy} onClick={()=>{setAck(false);setOpen(true);}}>核对并批准整批</Button>}
    {saved.data && <Button onClick={()=>downloadJson(saved.data,'多规格资料提案.json')}>下载批量提案</Button>}</div>
    {saved.data?.status==='approved' && <Button size="compact" onClick={()=>{for(const item of items)onRemove(item.extraction_id);onCreated('');}}>新建批量清单</Button>}
    {(error || saved.error) && <FieldError className="field-error">{error || message(saved.error)}{saved.error && <Button onClick={()=>saved.refetch()}>重试批量提案</Button>}</FieldError>}
    {!!batchId && saved.isPending ? <LoadingState title="正在读取批量提案"/> : saved.data ? <>
      <FieldDescription>{saved.data.proposals.length} 个规格 · {saved.data.status==='approved'?'草稿，尚未发布':'等待人工批准'}</FieldDescription>
      {saved.data.proposals.map(proposal=><Disclosure key={proposal.id} className="document-batch-item" title={`${proposal.draft.name} · ${proposal.changes.length} 项变更`}>
        <Table><TableHeader><TableRow><TableHead>参数</TableHead><TableHead>草稿值</TableHead></TableRow></TableHeader><TableBody>{proposal.changes.map((change,i)=>{
          const after=change.after as {value?:number;unit?:string};const q=engineeringQuantity(String(change.field),after?.value??null,after?.unit||'');
          return <TableRow key={i}><TableCell>{displayName(String(change.field))}</TableCell><TableCell>{q.text} {q.unit}</TableCell></TableRow>;
        })}</TableBody></Table><p className="digest">{proposal.sha256}</p>
      </Disclosure>)}<p className="digest">{saved.data.sha256}</p>
    </> : <Table><TableHeader><TableRow><TableHead>规格</TableHead><TableHead>版本</TableHead><TableHead>操作</TableHead></TableRow></TableHeader><TableBody>{items.map(item=><TableRow key={item.extraction_id}><TableCell>{item.new_model?.name}</TableCell><TableCell>{item.version}</TableCell><TableCell><Button size="compact" disabled={busy} onClick={()=>onRemove(item.extraction_id)} aria-label={'移除 '+item.new_model?.name}>移除</Button></TableCell></TableRow>)}</TableBody></Table>}
    <Dialog open={open} onOpenChange={value=>{if(!busy)setOpen(value);}} initialFocus="form" title="批准多规格型号草稿" actions={<Button variant="primary" disabled={!ack || !approver.trim() || !saved.data} loading={busy} onClick={()=>void perform(async()=>{
      const body={proposal_sha256:saved.data!.sha256,approver:approver.trim(),human_approved:true as const};
      const result=await documents.batchApprove(did,batchId,{...body,request_id:id('approve:'+batchId+JSON.stringify(body))});
      cache.setQueryData(['document-batch',did,batchId],result);setOpen(false);
    })}>批准并生成 {saved.data?.proposals.length} 个草稿</Button>}>
      {error && <FieldError className="field-error">{error}</FieldError>}
      <ul>{saved.data?.proposals.map(p=><li key={p.id}>{p.draft.name} · {p.draft.version}</li>)}</ul>
      <p className="digest">{saved.data?.sha256}</p>
      <Field><FieldLabel htmlFor="batch-approver">批准人</FieldLabel><Input id="batch-approver" aria-label="批量批准人" maxLength={100} value={approver} onChange={e=>setApprover(e.target.value)}/></Field>
      <Field orientation="horizontal" className="document-checkbox"><Checkbox id="batch-approve-ack" checked={ack} onCheckedChange={checked=>setAck(checked===true)}/><FieldLabel htmlFor="batch-approve-ack">我已核对整批逐项变更，批准生成以上型号草稿</FieldLabel></Field>
    </Dialog>
  </section>;
}
