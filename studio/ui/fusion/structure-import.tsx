// Saved import facts only. Disclosure folds presentation; it never removes fields, source rows, units or failure states.
import type { CardRef } from '@shared/types';
import type { StructurePreviewRow } from '@shared/fusion-types';
import { Item, ItemActions, ItemContent, ItemDescription, ItemGroup, ItemHeader, ItemTitle } from '@/components/ui/item';
import { SpecSheet } from '@/components/ui/assistant-ui/elements/spec-sheet';
import { Badge } from '@/components/ui/badge';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { CardAction, CardFrame } from '@/kit/chat/cards';
import { Disclosure } from '@/kit/disclosure';
import { importFieldSource, importFieldValue } from './import-facts';
import { TYPE_DRAFT_ACTION } from './evidence';
import { useOpen } from './open';
import { useState } from 'react';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { hostResponse } from './formal-export';

const PREVIEW_STATUS: Record<string, string> = { ready: '可保存 · 待核对', incomplete: '缺项草稿', error: '错误行' };
const CHECK_STATUS: Record<string, string> = { succeeded: '运行已完成', completed: '运行已完成', partial: '部分完成', failed: '失败', running: '仍在运行 · 未完成', interrupted: '已中断 · 未完成' };
const typeHref = (workspace: string) => `cablesim:type/${encodeURIComponent(workspace)}`;

function SavedDetails({ value }: { value: unknown }) {
  return <pre className="m-0 whitespace-pre-wrap break-all p-3 text-xs text-ink-2">{JSON.stringify(value, null, 2)}</pre>;
}

export function ImportFieldSource({ value }: { value: Record<string, unknown> }) {
  const source = importFieldSource(value);
  return <ItemContent data-source-origin={source.origin}>
    <ItemTitle>{source.label}</ItemTitle>
    {source.location && <ItemDescription data-source-location className="block break-words">{source.location}</ItemDescription>}
    {source.reference !== undefined && <ItemContent data-source-reference>
      {typeof source.reference === 'string' ? <ItemDescription className="whitespace-pre-wrap break-words">{source.reference}</ItemDescription>
        : source.referenceLines.length ? <>
          {source.referenceLines.map((line, index) => <ItemDescription key={index}>{line}</ItemDescription>)}
          <Disclosure title="完整查询依据"><SavedDetails value={source.reference} /></Disclosure>
        </> : <SavedDetails value={source.reference} />}
    </ItemContent>}
    {source.missing && <ItemDescription className="text-attention-ink">{source.missing}</ItemDescription>}
    <ItemDescription>{source.reviewed ? '来源已核对' : '来源待核对'}</ItemDescription>
  </ItemContent>;
}

function PreviewRow({ row }: { row: StructurePreviewRow }) {
  return <ItemContent data-structure-row={row.row_number}>
    <Disclosure title={`第 ${row.row_number} 行 · ${row.name}`} aside={<Badge variant="outline">{PREVIEW_STATUS[row.status] ?? row.status}</Badge>}>
      <ItemContent className="gap-3 px-3 pb-3">
        <p className="m-0 text-sm text-ink-2">缺项：{row.missing.length ? row.missing.join('；') : '无保存缺项'}</p>
        {row.issues.length > 0 && <ul className="m-0 list-disc pl-4 text-sm text-attention-ink">{row.issues.map((issue, index) => <li key={index}>
          {issue.column !== undefined && issue.column !== '' ? `${issue.column} 列 · ` : ''}{issue.field ? `${issue.field}：` : ''}{issue.message}
        </li>)}</ul>}
        <Table>
          <TableHeader><TableRow><TableHead>字段</TableHead><TableHead numeric>值与单位</TableHead><TableHead>字段依据</TableHead></TableRow></TableHeader>
          <TableBody>{row.values.map((fact, index) => {
            const shown = importFieldValue(fact);
            return <TableRow key={`${fact.key}/${index}`} data-structure-field={fact.key}>
              <TableCell className="whitespace-normal">{fact.label}</TableCell>
              <TableCell numeric className="whitespace-normal">
                {shown.value} {shown.unit}
              </TableCell>
              <TableCell className="max-w-xs whitespace-normal"><ImportFieldSource value={fact.source} /></TableCell>
            </TableRow>;
          })}</TableBody>
        </Table>
        <Disclosure title="保存值、完整字段来源与建模记录">
          <SavedDetails value={{ values: row.values, missing: row.missing, issues: row.issues, warnings: row.warnings ?? [], derivation: row.derivation, closure: row.closure }} />
        </Disclosure>
      </ItemContent>
    </Disclosure>
  </ItemContent>;
}

export function SavedStructurePreview({ card }: { card: Extract<CardRef, { kind: 'structure_preview' }> }) {
  const { view } = card;
  const [name,setName] = useState(''), [message,setMessage] = useState(''), [busy,setBusy] = useState(false);
  async function remember() {
    setBusy(true);
    try {
      await hostResponse('/api/type-library/mappings',{name:name.trim(),mapping:view.mapping,headers:view.headers ?? {}},true);
      setMessage('已保存，下次导入可复用此模板。');
    } catch(e) {setMessage(e instanceof Error ? e.message : String(e));}
    finally {setBusy(false);}
  }
  return <CardFrame icon="result/table" title="结构表保存预览" data-card="structure-preview">
    <p className="m-0 break-words text-sm text-ink">{view.file}</p>
    <SpecSheet title={view.sheet || view.file} visibleCount={4} rows={[
      {label:'规格行',value:String(view.row_count)}, {label:'可保存行',value:String(view.valid_count)},
      {label:'错误行',value:String(view.error_count)}, {label:'缺项行',value:String(view.incomplete_count)}]} />
    <p className="mb-3 mt-0 text-sm text-ink-2">预览尚未创建型号。可保存行包含缺项草稿，不代表结构完整、标准符合或工程批准。</p>
    <ItemGroup>{view.rows.map(row => <PreviewRow key={row.row_number} row={row} />)}</ItemGroup>
    {!view.complete && <p className="mb-0 mt-3 text-sm text-attention-ink">此卡只含已完整读取的 {view.rows.length} 行，保存预览共 {view.row_count} 行；其余行、来源与跳过记录须按保存摘要继续读取后再审阅。</p>}
    {view.skipped.length > 0 && <Disclosure title={`跳过记录 · ${view.skipped.length} 项`}><SavedDetails value={view.skipped} /></Disclosure>}
    <Disclosure title="来源与列映射">
      <SavedDetails value={{ file: view.file, sha256: view.sha256, preview_digest: view.preview_digest,
        sheet: view.sheet, first_data_row: view.first_data_row, series: view.series, mapping: view.mapping, method: view.method }} />
      {view.mapping && <ItemContent><Input aria-label="映射模板名称" placeholder="映射模板名称" value={name} onChange={e=>{setName(e.target.value);setMessage('');}} />
        <Button variant="outline" disabled={busy || !name.trim()} onClick={()=>void remember()}>保存列映射模板</Button><ItemDescription role="status">{message}</ItemDescription></ItemContent>}
    </Disclosure>
  </CardFrame>;
}

export function SavedStructureImport({ card }: { card: Extract<CardRef, { kind: 'structure_import' }> }) {
  const open = useOpen();
  const { view } = card;
  return <CardFrame icon="resource/cable-type" title={`已保存 ${view.created} 个型号草稿`} data-card="structure-import">
    <p className="mb-3 mt-0 text-sm text-ink-2">来源与缺项随草稿保存；没有审核或发布型号，核对需要另行接受。</p>
    <ul className="m-0 list-none space-y-2 p-0">{view.specs.map(spec => <li key={spec.id} data-structure-spec={spec.id}>
      <CardAction icon="action/external" onClick={() => open(typeHref(spec.workspace_id))}>{TYPE_DRAFT_ACTION} · {spec.name}</CardAction>
      <p className="mb-0 mt-1 text-xs text-ink-2">第 {spec.version} 版 · {spec.state === 'draft' ? '草稿' : spec.state}</p>
    </li>)}</ul>
    <p className="mb-0 mt-3 text-sm text-ink-2">{view.skipped_rows.length ? `明确跳过原表第 ${view.skipped_rows.join('、')} 行。` : '未跳过错误行。'}</p>
    <Disclosure title="保存版本与来源摘要"><SavedDetails value={view} /></Disclosure>
  </CardFrame>;
}

export function SavedStructureCheck({ card }: { card: Extract<CardRef, { kind: 'structure_check' }> }) {
  const open = useOpen();
  const { view } = card;
  return <CardFrame icon="resource/cable-type" title={`批量核对 · ${CHECK_STATUS[view.status] ?? view.status}`} data-card="structure-check">
    {['running', 'interrupted'].includes(view.status) && <p className="mb-3 mt-0 text-sm text-attention-ink">这次批量核对尚未完成。下列项目是已经保存的记录，未列出的规格不能判定为成功；不会自动重新运行。</p>}
    <p className="mb-3 mt-0 text-sm text-ink-2">以下为平台保存的逐项运行状态。运行完成、标准符合与人工批准分别判断；没有自动审核或发布。</p>
    {view.items.map(item => <Item key={item.spec_id} data-check-spec={item.spec_id} className="border-b border-line py-3 last:border-b-0">
      <ItemHeader><ItemTitle>{item.name}</ItemTitle><Badge variant="outline">{CHECK_STATUS[item.status] ?? item.status}</Badge></ItemHeader>
      {item.message && <p className="mb-0 mt-2 break-words text-sm text-ink-2">{item.message}</p>}
      {item.method_name && <p className="mb-0 mt-1 text-xs text-ink-2">{item.method_name} {item.method_version}</p>}
      <ItemActions className="flex-wrap">
        {item.workspace_id && <CardAction icon="action/external" onClick={() => open(typeHref(item.workspace_id!))}>{TYPE_DRAFT_ACTION} · {item.name}</CardAction>}
        {item.workspace_id && item.study_id && item.run_id && <CardAction icon="action/external" onClick={() => open(`cablesim:study/${encodeURIComponent(item.study_id!)}?workspace=${encodeURIComponent(item.workspace_id!)}&run=${encodeURIComponent(item.run_id!)}`)}>查看保存核对 · {item.name}</CardAction>}
      </ItemActions>
      <Disclosure title={`完整核对记录 · ${item.name}`}><SavedDetails value={item} /></Disclosure>
    </Item>)}
    {!view.complete && <p className="mb-0 mt-3 text-sm text-attention-ink">此卡只含已读取的 {view.items.length} 项，共 {view.total} 项；未读取项不能判定为成功。</p>}
  </CardFrame>;
}
