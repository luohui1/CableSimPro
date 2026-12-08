import { useCallback, useEffect, useMemo } from 'react';
import { DataGridProvider, DataGridRoot, DataGridHeader, DataGridBody, defineColumns, type DataChange } from './data-grid/data-grid';
import type { CellClassNameCtx } from './data-grid/types';
import { useDataGridActions, useDataGridRowIdToViewRow, useDataGridScrollToCell, useDataGridVisibleColumns } from './data-grid/store';
import { useDataGridFill } from './data-grid-fill/data-grid-fill';
import { TooltipProvider } from './ui/tooltip';
import { Button } from './ui/button';
import { FieldDescription, FieldError } from './ui/field';
import { useStudy } from './study-provider';
import { change, displayed, entityLabel, fieldSource, isLocked, parseInput, type DomainDocument, type NumericInput } from '@/lib/domain-fields';
import { message, text } from '@/api/client';
import { matchingFieldPath } from '@/lib/missing-input';
import type { InputRow } from './study-inputs';

type Quantity = 'area' | 'diameter' | 'r20' | 'thickness';
type Row = { id: string; label: string; material: string; source: string; original: InputRow; specs: Partial<Record<Quantity, NumericInput>>; locked: Partial<Record<Quantity, boolean>> } & Record<Quantity, number | null>;
const quantities: {id: Quantity; label: string; suffix: string}[] = [
  {id:'area',label:'导体标称截面 / mm²',suffix:'/nominal_area'},
  {id:'diameter',label:'导体外径 / mm',suffix:'/diameter'},
  {id:'thickness',label:'层厚度 / mm',suffix:'/thickness'},
  {id:'r20',label:'R₂₀ / Ω/km',suffix:'/r20'},
];

/**
 * Which grid row/quantity a field path addresses. Pure so the deep-link mapping is testable without
 * a DOM; the caller resolves the view row and column index from the store.
 */
export function layerGridFieldTarget(
  path: string,
  rows: readonly Pick<Row, 'id' | 'specs' | 'locked'>[],
  domain?: unknown,
): { rowId: string; quantity: Quantity } | undefined {
  if (!path) return undefined;
  const targets = new Map<string, { rowId: string; quantity: Quantity }>();
  for (const row of rows) {
    for (const quantity of quantities) {
      const spec = row.specs[quantity.id];
      if (spec && !row.locked?.[quantity.id]) targets.set(spec.path, { rowId: row.id, quantity: quantity.id });
    }
  }
  const match = matchingFieldPath(path, [...targets.keys()], domain);
  return match ? targets.get(match) : undefined;
}

/**
 * Deep link from the inspector's preflight/field focus: the cell carries `data-field-path`, so the
 * field-path poller can find it; this bridge turns the dispatched request into "open that cell's
 * editor", after which the editor input takes focus and the poller's activeElement check passes.
 * A path with no editable cell here is left to the poller (it times out and reports, never silently
 * claiming success).
 */
function LayerGridFieldFocus({ rows }: { rows: readonly Row[] }) {
  const actions = useDataGridActions();
  const rowIdToViewRow = useDataGridRowIdToViewRow();
  const visibleColumns = useDataGridVisibleColumns<Row>();
  const scrollToCell = useDataGridScrollToCell();
  useEffect(() => {
    const onFocusField = (event: Event) => {
      const detail = (event as CustomEvent).detail;
      const target = layerGridFieldTarget(text(detail?.path), rows, detail?.domain);
      if (!target) return;
      const viewRow = rowIdToViewRow.get(target.rowId);
      if (viewRow === undefined) return;
      // Resolve from the store's own visible-column order: a hidden/reordered column must never
      // shift the target onto a neighbouring cell.
      const col = visibleColumns.findIndex(column => column.id === target.quantity);
      if (col < 0) return;
      const coord = { row: viewRow, col };
      scrollToCell(coord);
      actions.selectCell(coord);
      actions.startEditing(coord);
    };
    window.addEventListener('cablesim:focus-field', onFocusField);
    return () => window.removeEventListener('cablesim:focus-field', onFocusField);
  }, [actions, rowIdToViewRow, rows, scrollToCell, visibleColumns]);
  return null;
}
export default function CableLayerGrid({rows, document, historical, onSelect}: {rows: InputRow[]; document: DomainDocument; historical: boolean; onSelect:(row:InputRow)=>void}) {
  const context = useStudy();
  const data: Row[] = useMemo(() => rows.map(row => {
    const result: Row = {id:row.fields[0]?.path || row.id,label:row.label,material:row.material ? entityLabel(document,row.material) : '—',source:'',original:row,specs:{},locked:{},area:null,diameter:null,r20:null,thickness:null};
    const sources = new Set<string>();
    for (const quantity of quantities) {
      const spec = row.fields.find(field => field.path.endsWith(quantity.suffix));
      if (!spec) continue;
      result.specs[quantity.id] = spec;
      result[quantity.id] = displayed(document,spec);
      const source = fieldSource(document,spec.path);
      result.locked[quantity.id] = source.kind === 'derived' || isLocked(context.workspace.locks,spec.path);
      sources.add(source.kind === 'derived' ? '推导值 · 只读' : result.locked[quantity.id] ? '固定引用 · 只读' : source.kind === 'user' ? '用户录入' : source.kind === 'library' ? '库引用' : '领域文档');
    }
    result.source = [...sources].join(' · ');
    return result;
  }), [rows, document, context.workspace.locks]);
  const columns = useMemo(() => defineColumns<Row>()([
    {id:'label',header:'分层',accessorKey:'label',readOnly:true,width:170,renderCell:({value})=><span className="layer-grid-value" title={text(value)}>{text(value)||'—'}</span>},
    {id:'material',header:'材料',accessorKey:'material',readOnly:true,width:150,renderCell:({value})=><span className="layer-grid-value" title={text(value)}>{text(value)||'—'}</span>},
    ...quantities.map(quantity => ({id:quantity.id,header:quantity.label,accessorKey:quantity.id,type:'number' as const,width:115,
      readOnly:(row:Row) => !row.specs[quantity.id] || !!row.locked[quantity.id],
      validate:(value:unknown,row:Row) => { const spec=row.specs[quantity.id]; if(!spec)return '此分层没有该输入'; try{parseInput(spec,value===null||value===undefined?'':String(value));return null;}catch(error){return message(error);}},
      cellClassName:'numeric',headerClassName:'numeric',
    })),
    {id:'source',header:'来源',accessorKey:'source',readOnly:true,width:130,renderCell:({value})=><span className="layer-grid-value" title={text(value)}>{text(value)||'—'}</span>},
  ]), []);
  const disabled = historical || context.saving;
  const fill = useDataGridFill({disabled});
  const FillHandleTracker = fill.FillHandleTracker;
  const overlayPlugins = useMemo(() => [fill.plugin], [fill.plugin]);
  // Deep-link address for each editable quantity cell; locked/derived cells get no path, so a
  // field-focus request can never land on a cell the engineer may not edit.
  const getCellAttributes = useCallback(({ row, column }: CellClassNameCtx<Row, unknown>) => {
    const quantity = quantities.find(item => item.id === column.id);
    if (!quantity) return undefined;
    const spec = row.specs[quantity.id];
    if (!spec || row.locked[quantity.id]) return undefined;
    return { 'data-field-path': spec.path };
  }, []);
  function update(_next: readonly Row[], edit: DataChange<Row>) {
    if(disabled)return;
    let nextDocument = document;
    const consumed:string[]=[];
    for(const op of edit.ops) {
      if(op.type!=='update')continue;
      for(const quantity of quantities) {
        const spec=op.prev.specs[quantity.id];
        if(!spec || op.prev.locked[quantity.id] || op.row[quantity.id]===op.prev[quantity.id])continue;
        const value=parseInput(spec,op.row[quantity.id]===null||op.row[quantity.id]===undefined?'':String(op.row[quantity.id]));
        nextDocument=change(nextDocument,spec.path,value); consumed.push(spec.path);
      }
    }
    if(consumed.length)context.editDomainDocument(nextDocument,'cable',consumed);
  }
  return <section className="layer-grid-module" aria-label="电缆分层">
    <div className="toolbar"><FieldDescription>框选后粘贴；拖动选区右下角填充。推导量只读。</FieldDescription><div className="spacer" /><Button size="compact" disabled={disabled||!context.canUndo} onClick={()=>void context.undo()}>撤销</Button><Button size="compact" disabled={disabled||!context.canRedo} onClick={()=>void context.redo()}>重做</Button><Button size="compact" disabled={disabled||!context.domainDraft} onClick={()=>void context.save()}>保存分层</Button></div>
    <TooltipProvider><DataGridProvider data={data} columns={columns} getRowId={row=>row.id} onDataChange={update} onUndo={()=>void context.undo()} onRedo={()=>void context.redo()} overlayPlugins={overlayPlugins}>
      <DataGridRoot<Row> className="layer-grid" readOnly={disabled} onRowClick={({row})=>onSelect(row.original)} getCellAttributes={disabled ? undefined : getCellAttributes}><DataGridHeader /><DataGridBody /><FillHandleTracker />{!disabled && <LayerGridFieldFocus rows={data} />}</DataGridRoot>
    </DataGridProvider></TooltipProvider>
    {!!context.saveError && <FieldError>{message(context.saveError)}</FieldError>}
    <span className="visually-hidden">{text(context.workspace.name)}</span>
  </section>;
}
