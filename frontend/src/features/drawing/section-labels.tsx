import { displayName } from '@/lib/display-names';
import { worldToScreen } from './coordinates';
import type { SectionGeometry } from './section-geometry';
import type { PlotRect } from './section-composition';
import type { DomainDocument, DrawingView, PixelSize, ResultAnnotation, Section } from './types';

type Box = { x: number; y: number; width: number; height: number };
const intersects = (a: Box, b: Box) => a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
export function annotationValue(value: ResultAnnotation) { return 'label' in value ? { text: value.label, limiting: value.limiting } : { text: value.text, limiting: value.emphasis }; }
export const enclosureNumber = (index: number) => index < 20 ? String.fromCharCode(0x2460 + index) : String(index + 1);

const PHASE_LABELS: Record<string, string> = {
  A: 'A 相',
  B: 'B 相',
  C: 'C 相',
  L1: 'A 相',
  L2: 'B 相',
  L3: 'C 相',
  L1L2L3: '三芯',
};

function formatCapsuleTemperature(phase: string, cableLabel: string, rawText: string): string {
  const prefix = cableLabel === '三芯' ? '三芯' : PHASE_LABELS[phase] || PHASE_LABELS[cableLabel] || cableLabel;
  if (!prefix || rawText.startsWith(prefix)) return rawText;
  return `${prefix} · ${rawText}`;
}

export function SectionLabels({ document, section, geometry, view, size, rect, annotations }: {
  document: DomainDocument; section: Section; geometry: SectionGeometry; view: DrawingView; size: PixelSize; rect: PlotRect;
  annotations?: Readonly<Record<string, ResultAnnotation>>;
}) {
  const scale = size.width / view.widthM;
  const objects = [...geometry.cables.map(c => ({ ...worldToScreen(c, view, size), radius: c.shape.radiusM * scale })),
    ...(section.enclosures || []).map(e => ({ ...worldToScreen(e, view, size), radius: (e.outer_diameter || e.height || 0) * scale / 2 }))];
  const occupied: Box[] = objects.map(p => ({ x: p.x - p.radius - 3, y: p.y - p.radius - 3, width: p.radius * 2 + 6, height: p.radius * 2 + 6 }));
  const names = geometry.cables.map(c => { const index = document.circuits.findIndex(v => v.cables.some(i => i.id === c.id));
    return { id: c.id, text: `回路 ${index + 1} · ${c.label}`, point: worldToScreen(c, view, size), radius: c.shape.radiusM * scale, above: false, phase: c.phase }; });
  const results = geometry.cables.flatMap(c => {
    if (!annotations?.[c.id]) return [];
    const parsed = annotationValue(annotations[c.id]);
    return [{
      text: formatCapsuleTemperature(c.phase, c.label, parsed.text),
      limiting: parsed.limiting,
      id: `${c.id}/result`,
      point: worldToScreen(c, view, size),
      radius: c.shape.radiusM * scale,
      above: true,
      phase: '',
    }];
  });
  // Reserve readable positions for temperatures before names consume the available space.
  const items = [...results.sort((a, b) => Number(b.limiting === true) - Number(a.limiting === true)), ...names,
    ...(section.enclosures || []).map((e,index) => ({ id: e.id, text: enclosureNumber(index), title:displayName(e.id), point: worldToScreen(e, view, size), radius: (e.outer_diameter || e.height || 0) * scale / 2, above: true, phase: '' }))];
  return <g className="drawing-section-labels" aria-label="对象及结果标注">{items.map(item => {
    const isResult = 'limiting' in item;
    const textWidth = [...item.text].reduce(
      (sum, ch) => sum + (/[^\x00-\xff]/.test(ch) ? 13.5 : ch === ' ' || ch === '.' || ch === '·' ? 5 : 8.2),
      0,
    );
    const width = isResult
      ? Math.ceil(textWidth + 32)
      : [...item.text].reduce((sum, c) => sum + (/[^\x00-\xff]/.test(c) ? 13 : 7.5), 0) + 20;
    const height = isResult ? 24 : 22;
    const candidates: Box[] = [];
    for (const dy of [item.above ? -1 : 1, item.above ? 1 : -1]) for (const level of [0, 1, 2, 3]) for (const shift of [0, -width / 2, width / 2, -width, width])
      candidates.push({ x: item.point.x - width / 2 + shift, y: item.point.y + dy * (item.radius + 16 + level * 26) - height / 2, width, height });
    const fallback: Box[] = [];
    for (let y = rect.y + 4; y + height <= rect.y + rect.height - 4; y += 26)
      for (let x = rect.x + 4; x + width <= rect.x + rect.width - 4; x += 16) fallback.push({ x, y, width, height });
    const distance = (b: Box) => (b.x + width / 2 - item.point.x) ** 2 + (b.y + height / 2 - item.point.y) ** 2;
    candidates.push(...fallback.sort((a, b) => distance(a) - distance(b)));
    const box = candidates.find(b => b.x >= rect.x + 4 && b.x + width <= rect.x + rect.width - 4 && b.y >= rect.y + 4 && b.y + height <= rect.y + rect.height - 4 && !occupied.some(other => intersects(b, other)));
    if (!box) return <title key={item.id}>{String('title' in item ? item.title : item.text)}</title>;
    occupied.push(box);
    const x = box.x + width / 2, y = box.y + height / 2, limiting = isResult && item.limiting === true;
    const angle = Math.atan2(y - item.point.y, x - item.point.x), ax = item.point.x + Math.cos(angle) * item.radius, ay = item.point.y + Math.sin(angle) * item.radius;
    const dx = ax - x, dy = ay - y, hw = width / 2, hh = height / 2;
    const tEdge = Math.min(dx !== 0 ? hw / Math.abs(dx) : Infinity, dy !== 0 ? hh / Math.abs(dy) : Infinity, 1);
    const lx = isResult ? x + dx * tEdge : x;
    const ly = isResult ? y + dy * tEdge : y;
    return <g key={item.id} className={`drawing-object-label ${limiting ? 'is-limiting' : ''}`} data-object-label={item.id} data-result-label={isResult ? item.id : undefined}>
      <path d={`M${ax} ${ay}L${lx} ${ly}`} />
      {isResult ? (
        <>
          <rect className="drawing-temp-capsule" x={box.x} y={box.y} width={width} height={height} rx={height / 2} />
          <rect className="drawing-temp-capsule-edge" x={box.x + 0.5} y={box.y + 0.5} width={Math.max(0, width - 1)} height={Math.max(0, height - 1)} rx={(height - 1) / 2} />
          <circle className={`drawing-temp-dot ${limiting ? 'is-limiting' : ''}`} cx={box.x + 11} cy={y} r="3.5" />
          <text x={box.x + 21} y={y} dominantBaseline="central" textAnchor="start">{item.text}</text>
        </>
      ) : (
        <>
          <rect x={box.x} y={box.y} width={width} height={height} />
          {['A', 'B', 'C'].includes(item.phase) && <circle className={`drawing-phase-${item.phase.toLowerCase()}`} cx={box.x + 6} cy={y} r="3" />}
          <text x={x} y={y} dominantBaseline="central" textAnchor="middle">{item.text}</text>
        </>
      )}
      <title>{String('title' in item ? item.title : item.text)}</title>
    </g>;
  })}</g>;
}
