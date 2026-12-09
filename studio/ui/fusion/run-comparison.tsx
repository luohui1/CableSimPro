import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { comparedActivity, type Activity } from '../../fusion/activity';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { ItemContent, ItemDescription } from '@/components/ui/item';
import { DataTable } from '@/components/ui/assistant-ui/elements/data-table';
import { ComparisonCard } from '@/components/ui/assistant-ui/elements/comparison-card';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs';
import { Disclosure } from '@/kit/disclosure';
import { FormalExport, hostResponse, type RunPin } from './formal-export';

export function ComparedRuns({activity}: {activity: Extract<Activity,{kind:'comparison'}>}) {
  const columns = [{key:'name',label:'方案'},{key:'label',label:'工况与量值'},{key:'baseline',label:'基准'},{key:'value',label:'对照'},{key:'difference',label:'差值'},{key:'unit',label:'单位'}];
  return <><ComparisonCard className="max-w-full [&>div:first-child]:grid [&>div:first-child]:grid-cols-2 lg:[&>div:first-child]:grid-cols-3" traitLabels={[]} recommendedId="" reason={activity.interpretation}
    options={activity.names.map((name,i)=>({ id:String(i), name, headline:i ? '对照运行' : '基准运行', traits:[] }))} />
    <Tabs defaultValue="results"><TabsList aria-label="运行对比"><TabsTrigger value="results">量值</TabsTrigger><TabsTrigger value="inputs">输入与方法</TabsTrigger><TabsTrigger value="cross">交叉校核</TabsTrigger></TabsList>
      <TabsContent value="results"><DataTable locale="zh-CN" columns={columns} rows={activity.quantities.map(q=>({...q}))} /></TabsContent>
      <TabsContent value="inputs"><DataTable locale="zh-CN" columns={[{key:'name',label:'方案'},{key:'input',label:'输入'},{key:'parameters',label:'参数'},{key:'method',label:'方法'}]} rows={activity.conditions ?? []} /></TabsContent>
      <TabsContent value="cross">{activity.crosschecks?.length ? <DataTable locale="zh-CN" columns={columns} rows={activity.crosschecks.map(q=>({...q}))} /> : <ItemDescription>所选运行没有保存交叉校核量值。</ItemDescription>}</TabsContent></Tabs>
  </>;
}

export function ComparePicker({workspace,run}: {workspace:string;run:string}) {
  const [selected,setSelected] = useState([run]);
  const base='/api/workspaces/'+encodeURIComponent(workspace);
  const choices=useQuery({queryKey:['comparison-choices',workspace],enabled:false,queryFn:async()=>{
    const studies:{id:string;title?:string;definition?:{title:string}}[]=await (await hostResponse(base+'/studies?view=summary')).json();
    const items:{id:string;name:string}[]=[];
    for(const study of studies){
      let cursor:number|null=0, ordinal=0;
      do{
        const page=await (await hostResponse(base+'/studies/'+encodeURIComponent(study.id)+'/runs?view=summary&limit=100&after='+cursor)).json();
        for(const s of page.items){ordinal++;if(s.integrity==='verified' && ['succeeded','partial'].includes(s.status))items.push({id:s.id,name:(s.snapshot?.definition?.title || study.definition?.title || study.title || '研究')+' · 第 '+ordinal+' 次运行'});}
        cursor=page.next_cursor;
      }while(cursor!==null);
    }
    return items;
  }});
  const compare=useMutation({mutationFn:async(ids:string[])=>{
    const data=await (await hostResponse(base+'/study-comparisons',{run_ids:ids})).json();
    const activity=comparedActivity(data,ids);
    if(!activity)throw Error('所选运行与返回的对照来源不一致。');
    const pins: RunPin[] = data.sources.map(({run_id,input_digest,output_digest}: RunPin)=>({run_id,input_digest,output_digest}));
    return {activity,pins};
  }});
  return <Disclosure title="比较保存方案与方法"><ItemContent className="gap-2 p-3">
    <Button variant="outline" disabled={choices.isFetching} onClick={()=>void choices.refetch()}>{choices.isFetching ? '正在读取…' : '读取本工程的保存运行'}</Button>
    {choices.data?.map(item=><label key={item.id} className="flex items-center gap-2"><Checkbox checked={selected.includes(item.id)}
      disabled={compare.isPending || (!selected.includes(item.id) && selected.length>=10)} onCheckedChange={checked=>{
        compare.reset();setSelected(ids=>checked ? [...ids,item.id] : ids.filter(id=>id!==item.id));
      }} />{item.name}{selected[0]===item.id && ' · 基准'}</label>)}
    {choices.data && <Button disabled={selected.length<2 || compare.isPending} onClick={()=>compare.mutate(selected)}>{compare.isPending ? '正在比较…' : '比较所选运行'}</Button>}
    {(choices.error || compare.error) && <ItemDescription role="alert">{(choices.error || compare.error)?.message}</ItemDescription>}
    {compare.data && <><ComparedRuns activity={compare.data.activity} />
      <FormalExport key={compare.data.pins.map(p=>p.run_id).join(',')} kind="research_report" workspace={workspace} runs={compare.data.pins} /></>}</ItemContent></Disclosure>;
}
