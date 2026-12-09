import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { comparedActivity, type Activity, type ComparedQuantity } from '../../fusion/activity';
import { caseName, conditionName, displayQuantity, entityName, quantityName, quantityValue } from '@shared/fusion-presentation';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { ItemContent, ItemDescription } from '@/components/ui/item';
import { DataTable } from '@/components/ui/assistant-ui/elements/data-table';
import { ChartContainer, ChartLegend, ChartLegendContent, ChartTooltip, ChartTooltipContent } from '@/components/ui/chart';
import { BarChart, Bar, XAxis, YAxis, CartesianGrid } from 'recharts';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs';
import { Disclosure } from '@/kit/disclosure';
import { FormalExport, hostResponse, type RunPin } from './formal-export';

function comparisonRow(q: ComparedQuantity) {
  const [key, ...details] = q.label.split(' · ');
  const quantity = quantityName(key, q.quantity ?? key);
  const scope = q.scope ?? details.map(detail => /^case-\d+$/.test(detail) ? caseName(detail) : conditionName(entityName(detail))).join(' · ');
  const {value, unit} = displayQuantity(q.value, q.unit);
  return {name:q.name, quantity, scope, unit:unit ?? '', value,
    baseline:displayQuantity(q.baseline,q.unit).value, difference:displayQuantity(q.difference,q.unit).value};
}

function resultRows(rows: ReturnType<typeof comparisonRow>[]) {
  return rows.map(row => ({...row, label:[row.quantity,row.scope].filter(Boolean).join(' · '),
    baseline:quantityValue(row.baseline,row.unit), value:quantityValue(row.value,row.unit),
    difference:(row.difference > 0 ? '+' : '') + quantityValue(row.difference,row.unit)}));
}

export function ComparedRuns({activity}: {activity: Extract<Activity,{kind:'comparison'}>}) {
  const columns = [{key:'name',label:'方案'},{key:'label',label:'工况与量值'},{key:'baseline',label:'基准',nowrap:true},{key:'value',label:'对照',nowrap:true},{key:'difference',label:'差值',nowrap:true},{key:'unit',label:'单位',nowrap:true}];
  const rows = activity.quantities.map(comparisonRow);
  const groups = [...new Map(rows.map(row => [row.quantity + '/' + row.unit, row])).entries()];
  const [selection,setSelection] = useState<string>();
  const selected = groups.find(([key]) => key === selection) ?? groups.find(([,row]) => row.quantity === '允许电流') ?? groups[0];
  const unit = selected?.[1].unit;
  const chart = rows.filter(q => q.quantity === selected?.[1].quantity && q.unit === unit);
  return <ItemContent className="min-w-0 gap-3">
    <ItemDescription>{activity.interpretation}</ItemDescription>
    {chart.length > 0 && <>
      <Select value={selected?.[0]} onValueChange={key => key && setSelection(key)}>
        <SelectTrigger aria-label="对比量" className="w-fit max-w-full"><SelectValue>{selected?.[1].quantity}{unit ? ' · ' + unit : ''}</SelectValue></SelectTrigger>
        <SelectContent>{groups.map(([key,row]) => <SelectItem key={key} value={key}>{row.quantity}{row.unit ? ' · ' + row.unit : ''}</SelectItem>)}</SelectContent>
      </Select>
      <ChartContainer config={{baseline:{label:'基准',color:'var(--chart-1)'},value:{label:'对照',color:'var(--chart-2)'}}} className="h-48 w-full min-w-0">
        <BarChart data={chart}><CartesianGrid vertical={false} /><XAxis dataKey="scope" tick={({x,y,payload}) => {
          const scope = String(payload.value);
          const phase = scope.match(/([ABC]) 相/)?.[1].toLowerCase();
          return <text x={x} y={y} dy={12} textAnchor="middle" fill={phase ? `var(--phase-${phase}-ink)` : 'var(--muted-foreground)'}>{scope.match(/回路 \d+(?: · [ABC] 相)?/)?.[0] ?? selected?.[1].quantity}</text>;
        }} label={{value:selected?.[1].quantity,position:'insideBottom',offset:-2}} height={42} /><YAxis tickFormatter={value=>quantityValue(value,unit)} width={76} />
          <ChartTooltip content={<ChartTooltipContent labelFormatter={(_,payload) => [payload[0]?.payload.quantity,payload[0]?.payload.scope,payload[0]?.payload.name].filter(Boolean).join(' · ')}
            formatter={(value,name) => <span>{name === 'baseline' ? '基准' : '对照'} {quantityValue(Number(value),unit)} {unit}</span>} />} />
          <ChartLegend content={<ChartLegendContent />} />
          <Bar dataKey="baseline" fill="var(--color-baseline)" /><Bar dataKey="value" fill="var(--color-value)" />
        </BarChart>
      </ChartContainer>
    </>}
    <Tabs defaultValue="results"><TabsList aria-label="运行对比"><TabsTrigger value="results">量值</TabsTrigger><TabsTrigger value="inputs">输入与方法</TabsTrigger><TabsTrigger value="cross">交叉校核</TabsTrigger></TabsList>
      <TabsContent value="results"><DataTable locale="zh-CN" columns={columns} rows={resultRows(rows)} /></TabsContent>
      <TabsContent value="inputs"><DataTable locale="zh-CN" columns={[{key:'name',label:'方案'},{key:'input',label:'输入'},{key:'parameters',label:'参数'},{key:'method',label:'方法'}]} rows={activity.conditions ?? []} /></TabsContent>
      <TabsContent value="cross">{activity.crosschecks?.length ? <DataTable locale="zh-CN" columns={columns} rows={resultRows(activity.crosschecks.map(comparisonRow))} /> : <ItemDescription>所选运行没有保存交叉校核量值。</ItemDescription>}</TabsContent></Tabs>
  </ItemContent>;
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
