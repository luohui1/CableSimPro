import { useMemo, useState } from 'react';
import { DataGridProvider, DataGridRoot, DataGridHeader, DataGridBody, defineColumns } from '@/components/data-grid/data-grid';
import { useDataGridFill } from '@/components/data-grid-fill/data-grid-fill';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { FieldError } from '@/components/ui/field';
import { TooltipProvider } from '@/components/ui/tooltip';
import { message } from '@/api/client';
import { displayed, parseInput } from '@/lib/domain-fields';
import { type LayerRow } from './layers';
import { useTypeWorkspace } from './provider';

type Dimension = { id: string; original: LayerRow; label: string; material: string; locked: boolean; value: number | null };

export function DimensionGrid({ rows, close }: { rows: LayerRow[]; close: () => void }) {
  const state = useTypeWorkspace();
  const [initial] = useState<Dimension[]>(() => rows.map(row => ({
    id: row.id, original: row, label: row.spec.label, material: row.material.label, locked: state.locked(row.path) || !!state.draft?.fields[row.path],
    value: displayed(state.document!, row.spec),
  })));
  const [data, setData] = useState<readonly Dimension[]>(initial);
  const [error, setError] = useState('');
  const fill = useDataGridFill({ disabled: state.readOnly || state.busy });
  const overlays = useMemo(() => [fill.plugin], [fill.plugin]);
  const columns = useMemo(() => defineColumns<Dimension>()([
    { id: 'label', accessorKey: 'label', header: '结构层与尺寸', readOnly: true, width: 190 },
    { id: 'material', accessorKey: 'material', header: '材料', readOnly: true, width: 140 },
    { id: 'value', accessorKey: 'value', header: '设计尺寸 / mm', type: 'number', width: 140, readOnly: row => row.locked,
      validate: (value, row) => { try { parseInput(row.original.spec, String(value ?? '')); return null; } catch (cause) { return message(cause); } } },
  ]), []);
  const changed = data.filter((row, index) => row.value !== initial[index].value);
  function apply() {
    try {
      const edits = changed.map(row => ({ path: row.original.path, value: parseInput(row.original.spec, String(row.value ?? '')) }));
      state.editMany(edits);
      close();
    } catch (cause) { setError(message(cause)); }
  }
  return <Dialog open onOpenChange={open => { if (!open) close(); }} title="批量编辑结构尺寸" description="从 Excel 粘贴尺寸列，或拖动选区填充。应用到草稿后可整组撤销。"
    actions={<Button variant="primary" disabled={!changed.length || state.readOnly || state.busy} onClick={apply}>应用 {changed.length} 处修改到草稿</Button>}>
    <TooltipProvider><DataGridProvider data={data} columns={columns} getRowId={row => row.id} onDataChange={setData} overlayPlugins={overlays}>
      <DataGridRoot<Dimension> className="layer-grid" readOnly={state.readOnly || state.busy}><DataGridHeader /><DataGridBody /><fill.FillHandleTracker /></DataGridRoot>
    </DataGridProvider></TooltipProvider>
    {error && <FieldError>{error}</FieldError>}
  </Dialog>;
}
