import type { CableState, DomainDocument } from '@shared/types';
import { CardContent } from '@/components/ui/card';
import type { FieldModel } from '@/canvas/field-model';
import { buildScene, type Scene } from '@/canvas/scene';
import { lazy, Suspense } from 'react';
const SectionCanvas = lazy(() => import('@/canvas/section-canvas').then(module => ({ default: module.SectionCanvas })));

interface TraceState {
  entity: string;
  circuit: string;
  phase: string;
  [key: string]: unknown;
}

export interface SavedTrace {
  soil_view?: { reason?: string };
  operating?: { cable_states?: TraceState[]; hottest_cable?: string };
  goal_checks?: { key: string; margin: number; unit: string; entity?: string; condition?: string }[];
}

/** Same saved IEC fields as catalogue_core.study._state, in the canvas's display units. */
function canvasState(row: TraceState, document: DomainDocument): CableState | undefined {
  const location = document.sections[0].placements.find(p => p.cable === row.entity);
  const owner = document.circuits.find(c => c.id === row.circuit && c.cables.some(p => p.id === row.entity && p.phase === row.phase));
  if (!location || !owner) return;
  const fields = ['current_a','conductor_temperature_c','temperature_limit_c','margin_k','sheath_temperature_c',
    'surface_temperature_c','conductor_loss_w_m','sheath_loss_w_m','dielectric_loss_w_m','total_loss_w_m',
    't1_k_m_w','t3_k_m_w','t4_air_gap_k_m_w','t4_wall_k_m_w','t4_self_soil_k_m_w','mutual_temperature_rise_k',
    'external_temperature_rise_k','lambda1','ac_resistance_ohm_m','capacitance_f_m'] as const;
  if (!fields.every(key => typeof row[key] === 'number' && Number.isFinite(row[key]))) return;
  const v = row as TraceState & Record<typeof fields[number], number>;
  return { id: row.entity, circuit: row.circuit, phase: row.phase, x: location.x, z: location.z,
    current_a: v.current_a, conductor_c: v.conductor_temperature_c, limit_c: v.temperature_limit_c, margin_k: v.margin_k,
    sheath_c: v.sheath_temperature_c, surface_c: v.surface_temperature_c,
    losses_w_m: { conductor: v.conductor_loss_w_m, sheath: v.sheath_loss_w_m, dielectric: v.dielectric_loss_w_m, total: v.total_loss_w_m },
    thermal_k_m_w: { t1: v.t1_k_m_w, t3: v.t3_k_m_w, t4_air: v.t4_air_gap_k_m_w, t4_wall: v.t4_wall_k_m_w, t4_soil: v.t4_self_soil_k_m_w },
    mutual_rise_k: v.mutual_temperature_rise_k, external_rise_k: v.external_temperature_rise_k, lambda1: v.lambda1,
    ac_resistance_ohm_m: v.ac_resistance_ohm_m, capacitance_f_m: v.capacitance_f_m };
}

export function savedScene(document: DomainDocument, trace?: SavedTrace) {
  if (document.sections?.length !== 1 || document.cable_types?.length !== 1 || !document.sections[0].placements?.length
    || !Number.isFinite(document.sections[0].medium?.surface_temperature)
    || !Number.isFinite(document.cable_types[0].rating?.max_conductor_temperature?.normal)) return;
  const states = (trace?.operating?.cable_states ?? []).flatMap(row => canvasState(row, document) ?? []);
  try { return buildScene(document, states, trace?.operating?.hottest_cable); }
  catch { return undefined; } // Unsupported geometry remains available in the saved input.
}

export function SavedSection({ scene, field = null, preview = false, fieldReason, className = 'h-80' }: { scene: Scene; field?: FieldModel | null; preview?: boolean; fieldReason?: string; className?: string }) {
  const hasTemperatures = scene.cables.some(c => c.state !== null);
  const hottest = Math.max(...scene.cables.flatMap(c => c.state ? [c.state.conductor_c / c.state.limit_c] : []));
  const tone = hottest > 1 ? 'failed' : hottest > .75 ? 'warning' : 'passed';
  return <CardContent data-agent-section={tone} className={`flex min-w-0 flex-col p-0 ${className}`}><Suspense fallback="正在加载截面…"><SectionCanvas scene={scene} field={field} edit={null}
    result={hasTemperatures} status={preview ? '试算截面 · 未保存' : '保存输入截面'} notice={field ? '负荷点温度场' : fieldReason || (hasTemperatures ? '导体温度来自此工况的负荷点。' : '此工况仅展示几何。')} /></Suspense></CardContent>;
}
