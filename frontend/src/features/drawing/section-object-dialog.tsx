import { useState } from 'react';
import { Plus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { FieldError } from '@/components/ui/field';
import { NumberField } from '@/components/ui/number-field';
import { Select } from '@/components/ui/select';
import type { DomainDocument, Section, SectionEdit } from './types';

const options = { backfill: '回填区', soil: '土壤层', duct: '独立排管' } as const;
type Kind = keyof typeof options;
type FieldKey = 'x' | 'z' | 'width' | 'height' | 'bottom_z' | 'inner_diameter' | 'outer_diameter';
const fields = {
  backfill: [['x', '中心 x', 'm'], ['z', '中心 z', 'm'], ['width', '宽度', 'm'], ['height', '高度', 'm']],
  soil: [['bottom_z', '下边界 z', 'm']],
  duct: [['x', '中心 x', 'm'], ['z', '中心 z', 'm'], ['inner_diameter', '内径', 'mm'], ['outer_diameter', '外径', 'mm']],
} as const;

export function SectionObjectDialog({ document, section, commit }: {
  document: DomainDocument;
  section: Section;
  commit: (section: Section, edit: SectionEdit) => Promise<void>;
}) {
  const [kind, setKind] = useState<Kind>();
  const [material, setMaterial] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [values, setValues] = useState<Partial<Record<FieldKey, number | null>>>({});
  const layers = section.soil_layers || [];
  const top = layers.at(-1)?.bottom_z ?? 0;
  const materials = document.materials.filter(item => kind === 'duct' ? ['duct', 'concrete'].includes(item.category)
    : kind === 'backfill' ? ['soil', 'backfill', 'concrete'].includes(item.category) : item.category === 'soil');

  async function submit() {
    if (!kind || busy) return;
    setError('');
    setBusy(true);
    try {
      const selected = materials.find(item => item.id === material);
      if (!selected || !(Number(selected.thermal_resistivity) > 0)) throw Error('请选择已有正热阻率的材料，在介质页可核对或补齐热阻率。');
      const read = (key: FieldKey) => {
        const input = values[key];
        const [, label, unit] = fields[kind].find(row => row[0] === key)!;
        if (input == null || !Number.isFinite(input)) throw Error(`请填写${label}（${unit}）。`);
        return unit === 'mm' ? input / 1000 : input;
      };
      const id = `${kind === 'duct' ? 'enclosure' : 'region'}/${crypto.randomUUID()}`;
      let next: Section;
      let collection: string;
      if (kind === 'soil') {
        collection = 'soil_layers';
        next = { ...section, soil_layers: [...layers, { id, material, label: `土层 ${layers.length + 1}`, top_z: top, bottom_z: read('bottom_z') }] };
      } else if (kind === 'backfill') {
        collection = 'backfill';
        next = { ...section, backfill: { id, material, label: options.backfill, x: read('x'), z: read('z'), width: read('width'), height: read('height') } };
      } else {
        collection = 'enclosures';
        next = { ...section, enclosures: [...(section.enclosures || []), { id, material, type: 'duct', x: read('x'), z: read('z'),
          inner_diameter: read('inner_diameter'), outer_diameter: read('outer_diameter'), contains: [] }] };
      }
      await commit(next, { kind: 'create', gestureId: id, selection: { kind: kind === 'duct' ? 'enclosure' : kind, id }, fields: [collection] });
      setKind(undefined);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally { setBusy(false); }
  }

  return <>
    <DropdownMenu>
      <DropdownMenuTrigger asChild><Button size="compact"><Plus />添加对象</Button></DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {(Object.keys(options) as Kind[]).map(value => <DropdownMenuItem key={value}
          disabled={value !== 'duct' && (section.kind !== 'ground' || value === 'backfill' && !!section.backfill)}
          onSelect={() => { setKind(value); setValues({}); setMaterial(''); setError(''); }}>{options[value]}</DropdownMenuItem>)}
      </DropdownMenuContent>
    </DropdownMenu>
    <Dialog open={!!kind} onOpenChange={open => { if (!open && !busy) setKind(undefined); }}
      title={kind ? `添加${options[kind]}` : '添加敷设对象'} initialFocus="form"
      actions={<Button variant="primary" loading={busy} onClick={() => void submit()}>添加</Button>}>
      <Select label="材料" value={material} options={materials.map(item => ({ value: item.id, label: item.label }))} onChange={setMaterial} />
      {kind === 'soil' && <NumberField label="上边界 z" unit="m" value={top} precision={3} locked />}
      {kind && fields[kind].map(([key, label, unit]) => <NumberField key={key} label={label} unit={unit} value={values[key] ?? null}
        precision={unit === 'mm' ? 1 : 3} required onCommit={value => setValues(current => ({ ...current, [key]: value }))} />)}
      {error && <FieldError>{error}</FieldError>}
    </Dialog>
  </>;
}
