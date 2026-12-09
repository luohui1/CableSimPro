import { useEffect, useState } from 'react';
import { TEMPERATURE_FIELD, type DomainDocument, type TemperatureField } from '@shared/types';
import { modelFromField } from '@/canvas/field-model';
import { Slider } from '@/components/ui/slider';
import { Button } from '@/components/ui/button';
import { useAui } from '@assistant-ui/react';
import { useStatus } from '@/state/queries';
import type { Scene } from '@/canvas/scene';
import type { FieldModel } from '@/canvas/field-model';
import { ItemContent, ItemDescription, ItemTitle } from '@/components/ui/item';
import { savedScene, type SavedTrace } from './saved-section';
import { Badge } from '@/components/ui/badge';
import { quantityText } from '@shared/fusion-presentation';
import { FlaskConical } from 'lucide-react';

export interface Preview {
  scene?: Scene; field: FieldModel | null; fieldReason?: string; current?: number;
}
interface Inputs {
  studyTitle: string; baseline: number; onPreviewChange: (result?: Preview) => void;
  document: DomainDocument; workspace: string; study: string; module?: string;
  workspaceRevision: number; studyRevision: number; inputSource: string; parameters?: Record<string,unknown>;
}
interface ResponseData {
  preview: boolean; persisted: boolean; status: string; elapsed_ms: number;
  headlines: { key: string; title: string; entity: string; condition: string; display_value: number; display_unit: string }[];
  cases: {case_id: string; artifacts?: Record<string,unknown>; error?: {message?: string}}[];
  artifact_status?: Record<string,Record<string,{status: string}>>;
}
type Conditions = { rho?: number; ambient?: number; depth?: number; spacing?: number };

function draftDocument(base: DomainDocument, changes: Conditions) {
  const doc = structuredClone(base), section = doc.sections[0], places = section.placements;
  const soil = doc.materials.find(m => m.id === section.medium.material);
  if (soil && changes.rho !== undefined) soil.thermal_resistivity = changes.rho;
  if (changes.ambient !== undefined) section.medium.surface_temperature = changes.ambient + 273.15;
  if (changes.depth !== undefined || changes.spacing !== undefined) {
    const cx = places.reduce((sum,p) => sum+p.x,0)/places.length;
    const cz = places.reduce((sum,p) => sum+p.z,0)/places.length;
    const depth = section.layout_template?.depth ?? -cz;
    const shift = depth - (changes.depth ?? depth);
    const scale = changes.spacing !== undefined && section.layout_template?.spacing ? changes.spacing / section.layout_template.spacing : 1;
    for (const p of [...places,...(section.enclosures ?? [])]) {
      p.x = cx + (p.x-cx)*scale;
      p.z = cz + (p.z-cz)*scale + shift;
    }
    if (section.backfill) section.backfill.z += shift;
    if (section.layout_template) {
      section.layout_template.depth = changes.depth ?? depth;
      if (changes.spacing !== undefined) section.layout_template.spacing = changes.spacing;
    }
  }
  return doc;
}

export function WhatIf({studyTitle, baseline, onPreviewChange, document, workspace, study, module, workspaceRevision, studyRevision, inputSource, parameters}: Inputs) {
  const aui = useAui();
  const status = useStatus();
  const [changes, setChanges] = useState<Conditions>({});
  const [result, setResult] = useState<{elapsed?: number; error?: string}>({});
  const section = document.sections[0];
  useEffect(() => {
    if (!Object.keys(changes).length) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const draft = draftDocument(document, changes);
        const response = await fetch('/api/workspaces/' + encodeURIComponent(workspace) + '/studies/' + encodeURIComponent(study) + '/preview', {
          method:'POST', signal:controller.signal, headers:{'Content-Type':'application/json'},
          body:JSON.stringify({expected_revision:workspaceRevision,expected_study_revision:studyRevision,module,parameters,
            [inputSource === 'study' ? 'method_input' : 'domain']:draft}),
        });
        const data = await response.json();
        if (!response.ok) throw Error(data.detail?.message || (typeof data.detail === 'string' ? data.detail : '试算请求失败 ' + response.status));
        if (data.preview !== true || data.persisted !== false || data.status !== 'succeeded') throw Error(data.cases?.[0]?.error?.message || '本工况未取得试算结果。');
        if (controller.signal.aborted) return;
        const responseData = data as ResponseData;
        const kase = responseData.cases[0];
        const trace = kase?.artifacts?.['x-cablesim.iec60287-trace'] as SavedTrace | undefined;
        const scene = savedScene(draft, trace);
        const artifact = kase?.artifacts?.[TEMPERATURE_FIELD] as TemperatureField | undefined;
        const field = scene && artifact && responseData.artifact_status?.[kase.case_id]?.[TEMPERATURE_FIELD]?.status === 'verified'
          ? modelFromField(artifact, scene.ambient, scene.cables.flatMap(cable => cable.state ?? [])) : null;
        onPreviewChange({scene, field, fieldReason: trace?.soil_view?.reason,
          current: responseData.headlines.find(h => h.key === 'ampacity' && h.display_unit === 'A')?.display_value});
        setResult({elapsed: data.elapsed_ms});
      } catch (e) { if (!controller.signal.aborted) setResult({error:e instanceof Error ? e.message : String(e)}); }
    }, 220);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [document,changes,workspace,study,module,workspaceRevision,studyRevision,inputSource,parameters,onPreviewChange]);

  const change = (key: keyof Conditions, value: number) => { onPreviewChange(); setResult({}); setChanges(prev=>({...prev,[key]:value})); };
  const layout = section.layout_template?.kind;
  const spacingEditable = (document.circuits.length === 1 && (layout === 'flat' || layout === 'trefoil'))
    || ['three_core_buried_horizontal','three_core_ducts_horizontal','three_core_ducts_2x3','three_core_ducts_3x3','ducts_2x3','ducts_3x3'].includes(layout ?? '');
  const controls: [keyof Conditions,string,number | null | undefined,string,number,number,number][] = [
    ['rho','土壤热阻率',document.materials.find(m=>m.id === section.medium.material)?.thermal_resistivity,'K·m/W',0.1,4,0.1],
    ['ambient','环境温度',section.medium.surface_temperature-273.15,'°C',-20,60,1],
    ['depth','中心埋深',section.layout_template?.depth ?? -section.placements.reduce((sum,p)=>sum+p.z,0)/section.placements.length,'m',0.2,3,0.05],
    ['spacing','排列间距',spacingEditable && section.placements.length > 1 ? section.layout_template?.spacing : undefined,'m',0.03,1,0.01],
  ];
  const active = Object.keys(changes).length > 0;
  const handOff = () => {
    const edited = controls.filter(([key]) => changes[key] !== undefined)
      .map(([key, label, , unit]) => label + '改为 ' + changes[key] + ' ' + unit);
    aui.thread().append('以研究“' + studyTitle + '”的保存运行 #' + baseline + ' 为基准，' + edited.join('、') + '。提出修改方案，重算并对比，生成计算书。');
  };
  return <section aria-label="What-If 工况试算" className="shrink-0 space-y-1 border-t border-line bg-surface px-4 py-2">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <ItemTitle className="gap-2"><FlaskConical className="size-4 text-chart-3" />What-If 工况试算</ItemTitle>
      <ItemDescription role="status">{result.error ? <span className="text-state-danger-ink">{result.error}</span> : result.elapsed !== undefined ? <Badge variant="trial">试算未保存 · {Math.round(result.elapsed)} ms</Badge> : active ? '正在试算…' : '拖动查看工况变化'}</ItemDescription>
    </div>
    <div className="grid gap-x-6 gap-y-2 sm:grid-cols-2">
      {controls.filter(c => Number.isFinite(c[2])).map(([key,label,original,unit,min,max,step]) => {
        const value = changes[key] ?? original!;
        return <ItemContent key={key} className="min-w-0 gap-1">
          <ItemDescription className="flex justify-between gap-1">{label}<span className="whitespace-nowrap text-ink tabular-nums">{quantityText(value,unit)}</span></ItemDescription>
          <Slider className="[&_[data-slot=slider-track]]:bg-line [&_[data-slot=slider-track]]:h-1.5" aria-label={label} value={[value]} min={Math.min(min, original!)} max={Math.max(max, original!)} step={step}
            onValueChange={next => change(key, Array.isArray(next) ? next[0] : next)} />
        </ItemContent>;
      })}
    </div>
    {active && <div className="flex flex-wrap justify-end gap-2">
      <Button variant="ghost" size="xs" onClick={() => { onPreviewChange(); setResult({}); setChanges({}); }}>还原保存工况</Button>
      <Button size="xs" disabled={result.elapsed === undefined || !status.data?.agent.configured} onClick={handOff}>交办 Agent 重算并出报告</Button>
    </div>}
  </section>;
}
