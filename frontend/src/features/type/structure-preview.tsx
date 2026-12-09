import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, array, message, numeric, optionalRecord, responseData, text } from '@/api/client';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/icon';
import { Toolbar } from '@/components/toolbar';
import { commitFields } from '@/lib/domain-fields';
import { formatNumber, significantNumber } from '@/lib/format';
import { geometryMethod } from './geometry';
import { quantityLayer, quantityMissingInputs } from './quantity-inputs';
import { typeStudies } from './rating-api';
import { useTypeWorkspace } from './provider';
import { typePath, useTypeNavigation } from './navigation';
import type { LayerRow } from './layers';
import type { CableType } from '@/features/drawing/types';

const quantities = [
  { key: 'r20', label: 'R₂₀', unit: 'Ω/km', scale: 1e3 },
  { key: 'ac', label: 'R AC', unit: 'Ω/km', scale: 1e3 },
  { key: 'capacitance', label: 'C', unit: 'µF/km', scale: 1e9 },
];

export function StructurePreview({ cable, rows }: { cable: CableType; rows: LayerRow[] }) {
  const state = useTypeWorkspace();
  const navigation = useTypeNavigation();
  const input = state.draft || state.document;
  const [stable, setStable] = useState(input);
  useEffect(() => {
    const timer = window.setTimeout(() => setStable(input), 400);
    return () => clearTimeout(timer);
  }, [input]);
  const wid = state.workspace?.id, revision = state.workspace?.revision;
  const enabled = !!wid && revision !== undefined && !!stable && stable === input && !state.readOnly && !state.busy;
  const studies = useQuery({
    queryKey: ['type-studies', wid], enabled: !!wid && !state.readOnly,
    queryFn: ({ signal }) => typeStudies(wid!, signal), staleTime: 15000,
  });
  const study = studies.data?.filter(item => item.definition.input_source === 'domain' && item.definition.method.capability === 'electrical')
    .sort((a, b) => b.created.localeCompare(a.created))[0];
  const geometry = useQuery({
    queryKey: ['type-structure-geometry', wid, revision, cable.id, stable], enabled, retry: false,
    queryFn: async ({ signal }) => {
      const document = 'document' in stable! ? commitFields(stable!) : stable!;
      const method = await geometryMethod(signal);
      const result = await responseData(api.POST('/api/workspaces/{wid}/geometry-preview', {
        params: { path: { wid: wid! } }, signal, body: { expected_revision: revision!, document, method,
          parameters: { cable_type_id: cable.id, include_exact: false } },
      }));
      if (result?.effect !== 'preview' || result.base_revision !== revision) throw Error('结构预览基准与草稿不一致。');
      const model = optionalRecord(result.artifacts['x-cablesim.cad-model']);
      if (model.cable_type_id !== cable.id || numeric(model.outer_diameter_m) === null) throw Error('未取得当前型号的外径与用料工件。');
      return model;
    },
  });
  const electrical = useQuery({
    queryKey: ['type-structure-electrical', wid, revision, cable.id, study?.id, study?.revision, stable],
    enabled: enabled && !!study, retry: false,
    queryFn: async ({ signal }) => {
      const domain = 'document' in stable! ? commitFields(stable!) : stable!;
      const result = optionalRecord(await responseData(api.POST('/api/workspaces/{wid}/studies/{sid}/preview', {
        params: { path: { wid: wid!, sid: study!.id } }, signal,
        body: { expected_revision: revision!, expected_study_revision: study!.revision, domain,
          parameters: { ...study!.definition.parameters, cable_type_id: cable.id } },
      })));
      const first = optionalRecord(array(result.cases)[0]);
      if (result.preview !== true || result.persisted !== false || result.engineering_approval !== false || first.status !== 'succeeded')
        throw Error(text(optionalRecord(first.error).message) || '电气方法未返回未保存试算。');
      const artifact = optionalRecord(optionalRecord(first.artifacts)['x-cablesim.type-electrical']);
      if (!Array.isArray(artifact.rows)) throw Error('电气试算缺少计算行。');
      return artifact.rows.map(optionalRecord);
    },
  });
  if (state.readOnly || !state.document) return null;
  const model = enabled ? geometry.data : undefined;
  const data = enabled ? electrical.data : undefined;
  const pending = !enabled || geometry.isFetching || electrical.isFetching || studies.isPending;
  const missing = Array.isArray(model?.layers) ? model.layers.flatMap(raw => {
    const item = optionalRecord(raw);
    const layer = quantityLayer(rows, item);
    return layer && Array.isArray(item.quantity_missing) ? item.quantity_missing.map(label => ({
      label: String(label), layer, path: quantityMissingInputs(state.document!, layer, [label])[0]?.path,
    })) : [];
  }) : [];
  const diameter = numeric(model?.outer_diameter_m);
  const mass = numeric(model?.mass_kg_per_km);
  return <>
    <Toolbar label="结构实时试算" className="flex-wrap">
      <Badge variant="outline" className="text-chart-4"><Icon name="calc/electrical-params" />试算 · 未保存</Badge>
      <span>外径 <strong className="tabular-nums text-primary">{diameter === null ? '—' : formatNumber(diameter * 1000, 2)}</strong> <small>mm</small></span>
      <span>总重 <strong className="tabular-nums">{mass === null ? '—' : formatNumber(mass, 1)}</strong> <small>kg/km</small></span>
      {quantities.map(item => {
        const matches = data?.filter(row => text(row.id).endsWith(':' + item.key)) || [];
        const values = matches.map(row => numeric(row.value));
        const complete = values.length > 0 && values.every((value): value is number => value !== null);
        const min = complete ? Math.min(...values) : null, max = complete ? Math.max(...values) : null;
        return <span key={item.key} title={matches.map(row => text(row.reason)).filter(Boolean).join('；')}>
          {item.label} <strong className="tabular-nums">{min === null ? '—' : min === max ? significantNumber(min * item.scale, 4) : `${significantNumber(min * item.scale, 4)}–${significantNumber(max! * item.scale, 4)}`}</strong> <small>{item.unit}</small>
        </span>;
      })}
      {pending && <Badge variant="secondary" role="status">计算中</Badge>}
      {!pending && !study && !studies.error && <Badge variant="secondary">缺电气研究条件</Badge>}
    </Toolbar>
    {!pending && (geometry.error || electrical.error || studies.error) && <p className="text-destructive" role="status">
      {[geometry.error, electrical.error || studies.error].filter(Boolean).map(message).join(' · ')}
    </p>}
    {!pending && !!missing.length && <Toolbar label="用料试算缺项" className="flex-wrap">
      {missing.map(item => <Button key={item.layer.id + item.label} size="compact" variant="outline"
        onClick={() => navigation.navigate(typePath(wid!, 'structure', 'table', navigation.location.theme) +
          '&layer=' + encodeURIComponent(item.layer.id) + (item.path ? '&field=' + encodeURIComponent(item.path) : ''))}>
        {item.layer.label} · {item.label}
      </Button>)}
    </Toolbar>}
  </>;
}
