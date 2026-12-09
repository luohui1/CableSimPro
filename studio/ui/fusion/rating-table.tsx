// Presentation of saved platform rows only. Reads, calculations and authority remain with the platform bridge.
import type { CardRef } from '@shared/types';
import { fixed } from '@shared/format';
import { DataTable } from '@/components/ui/assistant-ui/elements/data-table';
import { CardFrame, OpenInWorkbench } from '@/kit/chat/cards';
import { TierMark } from '@/kit/marks';
import { RATING_TABLE_ACTION, freshnessLabel, trustNote } from './evidence';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs';
import { FormalExport } from './formal-export';
import { useOpen } from './open';

const STATUS: Record<string, string> = {
  succeeded: '已完成', available: '有保存结果', failed: '失败', unavailable: '不可用', missing: '缺数据',
  not_applicable: '不适用', uncovered: '未覆盖', partial: '部分完成', pending: '待执行', skipped: '已跳过',
};

export function SavedRatingTable({ card }: { card: Extract<CardRef, { kind: 'saved_rating_table' }> }) {
  const open = useOpen();
  const { view } = card;
  const rows = view.rows, more = view.total - rows.length;
  const rhos = [...new Set(rows.map(r=>r.soil_rho_k_m_w))].sort((a,b)=>a === null ? 1 : b === null ? -1 : a-b);
  const matrix = new Map<string,Record<string,string>>();
  for (const row of rows) {
    const label = [row.layout,row.depth_m === null ? '埋深未声明' : Number(row.depth_m.toFixed(4))+' m',row.ambient_temperature_c === null ? '环境温度未声明' : row.ambient_temperature_c+' °C',row.rating_basis].filter(Boolean).join(' · ');
    const line = matrix.get(label) ?? {label};
    const key = String(row.soil_rho_k_m_w);
    const cell = row.name+' · '+(row.value_a === null ? [row.status,row.reason].filter(Boolean).join(' · ') : fixed(row.value_a)+' A');
    line[key] = line[key] ? line[key]+' / '+cell : cell;
    matrix.set(label,line);
  }
  return <CardFrame icon="module/rating-table" title={view.title} aside={<TierMark tier="reference" />}
    actions={<OpenInWorkbench label={RATING_TABLE_ACTION} onClick={() => open(card.href)} />} data-card="rating-table">
    <p className="m-0 mb-3 text-sm text-ink-2">{view.method} · {freshnessLabel(view.freshness)}</p>
    <Tabs defaultValue="rows"><TabsList aria-label="载流量表视图"><TabsTrigger value="rows">明细</TabsTrigger><TabsTrigger value="matrix">工况矩阵</TabsTrigger></TabsList>
    <TabsContent value="rows"><DataTable locale="zh-CN" rowKey="case_id" columns={[
      {key:'name',label:'工况'},{key:'rating_basis',label:'口径'}, {key:'depth_m',label:'埋深 m'},
      {key:'soil_rho_k_m_w',label:'热阻率 K·m/W'},{key:'ambient_temperature_c',label:'环境 °C'},
      {key:'value_a',label:'允许电流 A'}, {key:'status',label:'状态'}, {key:'reason',label:'原因'}]}
      rows={rows.map(row=>({ ...row, value_a:fixed(row.value_a), status:STATUS[row.status] || row.status }))} /></TabsContent>
    <TabsContent value="matrix"><DataTable locale="zh-CN" rowKey="label" columns={[{key:'label',label:'敷设与埋深'},...rhos.map(r=>({key:String(r),label:r === null ? '未声明热阻率' : r+' K·m/W'}))]} rows={[...matrix.values()]} /></TabsContent></Tabs>
    {view.pin && <FormalExport kind="rating_table" workspace={decodeURIComponent(new URL(card.href).pathname.slice('type_rating/'.length))} pin={view.pin} />}
    {rows.length === 0 && <p className="m-0 mt-3 text-sm text-ink-2">此记录没有可显示的保存工况，请在工作台查看运行诊断。</p>}
    {more > 0 && <p className="m-0 mt-3 text-sm text-ink">此处显示前 {rows.length} 个工况，另有 {more} 个工况可在工作台查看。</p>}
    <p className="m-0 mt-3 text-sm text-ink-2">数值、缺项与原因来自此运行的保存记录。{trustNote()}</p>
  </CardFrame>;
}
