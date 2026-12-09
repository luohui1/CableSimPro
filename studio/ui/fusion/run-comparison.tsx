import { useMemo, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { comparedActivity, type Activity, type ComparedQuantity } from '../../fusion/activity';
import { caseName, conditionName, entityName, quantityName, quantityValue } from '@shared/fusion-presentation';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { ItemContent, ItemDescription } from '@/components/ui/item';
import { DataTable } from '@/components/ui/assistant-ui/elements/data-table';
import { ComparisonCard } from '@/components/ui/assistant-ui/elements/comparison-card';
import { Chart } from '@/components/ui/assistant-ui/elements/chart';
import { NumberTicker } from '@/components/ui/assistant-ui/elements/number-ticker';
import { ChartContainer, ChartLegend, ChartLegendContent, ChartTooltip, ChartTooltipContent } from '@/components/ui/chart';
import { BarChart, Bar, XAxis, YAxis, CartesianGrid } from 'recharts';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs';
import { Disclosure } from '@/kit/disclosure';
import { FormalExport, hostResponse, type RunPin } from './formal-export';
import { Badge } from '@/components/ui/badge';
import { Gauge, Thermometer, Zap, Waves } from 'lucide-react';

function comparisonRow(q: ComparedQuantity) {
  const [key, ...details] = q.label.split(' · ');
  const quantity = quantityName(key, q.quantity ?? key);
  const rawScope = q.scope ?? details.map(detail => /^case-\d+$/.test(detail) ? caseName(detail) : conditionName(entityName(detail))).join(' · ');
  const phase = rawScope.match(/(?:^| · )([ABC]) 相$/)?.[1] ?? '';
  const scope = rawScope.replace(/(?: · )?[ABC] 相$/, '').trim();
  const scale = ['ohm/m', 'Ω/m'].includes(q.unit) ? 1000 : 1;
  const unit = ['ohm/m', 'Ω/m'].includes(q.unit) ? 'Ω/km' : q.unit;
  const convert = (value: number | null) => value === null ? null : value * scale;
  return {name:q.name, quantity, scope, phase, unit,
    value:convert(q.value), baseline:convert(q.baseline), difference:convert(q.difference)};
}

type NumericComparisonRow = Omit<ReturnType<typeof comparisonRow>, 'value' | 'baseline' | 'difference'>
  & {value:number; baseline:number; difference:number};

function quantityIcon(quantity: string) {
  if (/温度/.test(quantity)) return Thermometer;
  if (/电流/.test(quantity)) return Zap;
  if (/电阻|电容|热阻|损耗/.test(quantity)) return Waves;
  return Gauge;
}

export function ComparedRuns({activity}: {activity: Extract<Activity,{kind:'comparison'}>}) {
  const rows = useMemo(() => activity.quantities.map(comparisonRow), [activity.quantities]);
  const groups = useMemo(() => [...new Map(rows.map(row => [row.quantity + '/' + row.unit, row])).entries()], [rows]);
  const [selection,setSelection] = useState<string>();
  const selected = groups.find(([key]) => key === selection) ?? groups.find(([,row]) => row.quantity === '允许电流') ?? groups[0];
  const unit = selected?.[1].unit;
  const chart = rows.filter((q): q is NumericComparisonRow => q.quantity === selected?.[1].quantity && q.unit === unit
    && q.baseline !== null && q.value !== null && q.difference !== null);
  const comparisonNames = activity.names.slice(1);
  const buildRows = (groupRows: ReturnType<typeof comparisonRow>[]) => {
    const byScope = new Map<string, {scope:string;phase:string;baseline:number|null;deltas:Map<string,number|null>} >();
    for (const row of groupRows) {
      const key = row.scope + '/' + row.phase;
      const current = byScope.get(key) ?? {scope:row.scope || '整体', phase:row.phase, baseline:null, deltas:new Map()};
      current.baseline = row.baseline;
      current.deltas.set(row.name ?? '', row.value);
      current.deltas.set('Δ ' + (row.name ?? ''), row.difference);
      byScope.set(key,current);
    }
    return [...byScope.values()].map(row => Object.fromEntries([
      ['scope',row.scope], ['phase',row.phase || null], ['baseline',row.baseline],
      ...comparisonNames.flatMap(name => [['run:' + name,row.deltas.get(name) ?? null], ['delta:' + name,row.deltas.get('Δ ' + name) ?? null]])
    ]));
  };
  const grouped = groups.map(([key, first]) => ({key, quantity:first.quantity, unit:first.unit,
    rows:rows.filter(row => row.quantity === first.quantity && row.unit === first.unit)}));
  const selectedRow = chart[0];
  const ChartIcon = selected ? quantityIcon(selected[1].quantity) : Gauge;
  return <ItemContent className="min-w-0 gap-3">
    {activity.interpretation && <ItemDescription>{activity.interpretation}</ItemDescription>}
    <div className="flex items-center gap-3 border-y border-line py-2">
      <NumberTicker value={rows.length} label="对比量值" className="flex-row gap-2 [&>span:first-child]:text-2xl" />
      <ItemDescription className="min-w-0">{activity.names[0] || '基准运行'} 对照 {comparisonNames.length} 个保存运行</ItemDescription>
    </div>
    {chart.length > 0 && <>
      <Select value={selected?.[0]} onValueChange={key => key && setSelection(key)}>
        <SelectTrigger aria-label="对比量" className="w-fit max-w-full"><SelectValue><span className="flex items-center gap-2"><ChartIcon className="size-4 text-primary" />{selected?.[1].quantity}{unit ? ' · ' + unit : ''}</span></SelectValue></SelectTrigger>
        <SelectContent>{groups.map(([key,row]) => <SelectItem key={key} value={key}>{row.quantity}{row.unit ? ' · ' + row.unit : ''}</SelectItem>)}</SelectContent>
      </Select>
      {selectedRow && <>
        <Chart label={selectedRow.quantity + (selectedRow.scope ? ' · ' + selectedRow.scope : '')}
          value={quantityValue(selectedRow.value,selectedRow.unit) + (selectedRow.unit ? ' ' + selectedRow.unit : '')}
          delta={quantityValue(selectedRow.difference,selectedRow.unit) + (selectedRow.unit ? ' ' + selectedRow.unit : '')}
          points={chart.map(row=>row.value)} visibleCount={chart.length} variant="line" trend={selectedRow.difference > 0 ? 'up' : selectedRow.difference < 0 ? 'down' : 'flat'}
          className="max-w-none rounded-lg border-line bg-card p-3" />
        <ComparisonCard traitLabels={['工况范围','差值']} recommendedId="" reason="差值仅表示对照运行相对基准的变化。"
          className="max-w-none rounded-lg border-line bg-card p-3"
          options={[
            {id:'baseline',name:activity.names[0] || '基准运行',headline:quantityValue(selectedRow.baseline,unit) + (unit ? ' ' + unit : ''),traits:[selectedRow.scope || '整体','作为差值基准']},
            {id:'current',name:selectedRow.name || comparisonNames[0] || '对照运行',headline:quantityValue(selectedRow.value,unit) + (unit ? ' ' + unit : ''),traits:[selectedRow.scope || '整体',(selectedRow.difference > 0 ? '+' : '') + quantityValue(selectedRow.difference,unit) + (unit ? ' ' + unit : '')]},
          ]} />
      </>}
      <ChartContainer config={{baseline:{label:'基准',color:'var(--chart-1)'},value:{label:'对照',color:'var(--chart-2)'}}} className="h-48 w-full min-w-0">
        <BarChart data={chart}><CartesianGrid vertical={false} /><XAxis dataKey="scope" tick={({x,y,payload}) => {
          const scope = String(payload.value);
          const label = scope.match(/回路 \d+/)?.[0] ?? selected?.[1].quantity;
          const phase = (chart.find(row=>row.scope===scope)?.phase || 'A').toLowerCase();
          return <g><circle cx={Number(x)} cy={Number(y)+8} r="3" fill={`var(--phase-${phase})`}/><text x={Number(x)} y={Number(y)+22} textAnchor="middle" fill="var(--muted-foreground)">{label}</text></g>;
        }} label={{value:selected?.[1].quantity,position:'insideBottom',offset:-2}} height={42} /><YAxis tickFormatter={value=>quantityValue(value,unit)} width={76} />
          <ChartTooltip content={<ChartTooltipContent labelFormatter={(_,payload) => [selected?.[1].quantity,payload[0]?.payload.scope].filter(Boolean).join(' · ')}
            formatter={(value,name) => <span>{name === 'baseline' ? '基准' : '对照'} {quantityValue(Number(value),unit)} {unit}</span>} />} />
          <ChartLegend content={<ChartLegendContent />} />
          <Bar dataKey="baseline" fill="var(--color-baseline)" /><Bar dataKey="value" fill="var(--color-value)" />
        </BarChart>
      </ChartContainer>
    </>}
    <Tabs defaultValue="results"><TabsList aria-label="运行对比"><TabsTrigger value="results">量值</TabsTrigger><TabsTrigger value="inputs">输入与方法</TabsTrigger><TabsTrigger value="cross">交叉校核</TabsTrigger></TabsList>
      <TabsContent value="results" className="space-y-4">{grouped.map(group => {
        const Icon = quantityIcon(group.quantity);
        const columns = [{key:'scope',label:'工况与回路',priority:'primary' as const}, {key:'phase',label:'相',format:{kind:'phase' as const},sortable:false},
            {key:'baseline',label:`基准 · ${activity.names[0] || '保存运行'}`,format:{kind:'number' as const,decimals:4,unit:group.unit || undefined},nowrap:true},
          ...comparisonNames.flatMap(name => [
            {key:'run:'+name,label:name,format:{kind:'number' as const,decimals:4,unit:group.unit || undefined},nowrap:true},
            {key:'delta:'+name,label:'Δ '+name,format:{kind:'delta' as const,decimals:4,unit:group.unit || undefined,upIsGood:/允许电流|温度余量/.test(group.quantity)},nowrap:true},
          ])];
        return <section key={group.key} className="space-y-2 border-t border-line pt-3 first:border-t-0 first:pt-0">
          <div className="flex items-center gap-2"><Icon className="size-4 text-primary" /><h3 className="text-sm font-semibold">{group.quantity}{group.unit ? ` · ${group.unit}` : ''}</h3><Badge variant="secondary">{group.rows.length} 项</Badge></div>
          <DataTable locale="zh-CN" columns={columns} rows={buildRows(group.rows)} />
        </section>;
      })}</TabsContent>
      <TabsContent value="inputs"><DataTable locale="zh-CN" columns={[{key:'name',label:'方案'},{key:'input',label:'输入'},{key:'parameters',label:'参数'},{key:'method',label:'方法'}]} rows={activity.conditions ?? []} /></TabsContent>
      <TabsContent value="cross">{activity.crosschecks?.length ? <DataTable locale="zh-CN" columns={[{key:'label',label:'工况与量值'},{key:'baseline',label:'保存运行',nowrap:true},{key:'value',label:'交叉校核',nowrap:true},{key:'difference',label:'差值',nowrap:true}]} rows={activity.crosschecks.map(comparisonRow).map(row=>({label:[row.quantity,row.scope].filter(Boolean).join(' · '),baseline:row.baseline,value:row.value,difference:row.difference}))} /> : <ItemDescription>所选运行没有保存交叉校核量值。</ItemDescription>}</TabsContent></Tabs>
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
