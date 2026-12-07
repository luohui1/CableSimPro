import { displayName } from '@/lib/display-names';
import { worldToScreen } from './coordinates';
import type { SectionGeometry } from './section-geometry';
import type { PlotRect } from './section-composition';
import type { DomainDocument, DrawingView, PixelSize, ResultAnnotation, Section } from './types';

type Box = { x: number; y: number; width: number; height: number };
type Circle = { id: string; x: number; y: number; radius: number };

const EDGE_PAD = 6;
const CABLE_CLEARANCE = 7;
const DUCT_CLEARANCE = 4;
const MIN_CAPSULE_GAP = 8;

const boxesTooClose = (a: Box, b: Box, gap: number) =>
  a.x < b.x + b.width + gap &&
  a.x + a.width + gap > b.x &&
  a.y < b.y + b.height + gap &&
  a.y + a.height + gap > b.y;

function circleIntersectsBox(cx: number, cy: number, r: number, box: Box): boolean {
  const nearestX = Math.max(box.x, Math.min(cx, box.x + box.width));
  const nearestY = Math.max(box.y, Math.min(cy, box.y + box.height));
  const dx = cx - nearestX;
  const dy = cy - nearestY;
  return dx * dx + dy * dy < r * r;
}

function segmentIntersectsCircle(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  cx: number,
  cy: number,
  r: number,
): boolean {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-6) return Math.hypot(cx - x1, cy - y1) < r;
  const t = Math.max(0, Math.min(1, ((cx - x1) * dx + (cy - y1) * dy) / lenSq));
  const px = x1 + t * dx;
  const py = y1 + t * dy;
  return (cx - px) ** 2 + (cy - py) ** 2 < r * r;
}

const clamp = (val: number, lo: number, hi: number) =>
  hi < lo ? lo : Math.max(lo, Math.min(hi, val));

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

function formatPhasePrefix(phase: string, cableLabel: string): string {
  return cableLabel === '三芯' ? '三芯' : PHASE_LABELS[phase] || PHASE_LABELS[cableLabel] || cableLabel;
}

function formatCapsuleTemperature(phase: string, cableLabel: string, rawText: string): string {
  const prefix = formatPhasePrefix(phase, cableLabel);
  if (!prefix || rawText.startsWith(prefix)) return rawText;
  return `${prefix} · ${rawText}`;
}

function leaderAttachment(
  point: { x: number; y: number },
  radius: number,
  box: Box,
  toEdge: boolean,
) {
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  const angle = Math.atan2(cy - point.y, cx - point.x);
  const ax = point.x + Math.cos(angle) * radius;
  const ay = point.y + Math.sin(angle) * radius;
  if (!toEdge) return { ax, ay, lx: cx, ly: cy };
  const dx = ax - cx;
  const dy = ay - cy;
  const hw = box.width / 2;
  const hh = box.height / 2;
  const tEdge = Math.min(
    dx !== 0 ? hw / Math.abs(dx) : Infinity,
    dy !== 0 ? hh / Math.abs(dy) : Infinity,
    1,
  );
  return { ax, ay, lx: cx + dx * tEdge, ly: cy + dy * tEdge };
}

type LabelItem = {
  id: string;
  sourceId: string;
  kind: 'cable' | 'enclosure';
  isResult: boolean;
  limiting: boolean;
  text: string;
  title: string;
  phase: string;
  point: { x: number; y: number };
  radius: number;
  baseAngle: number;
};

const ANGLE_OFFSETS_DEG = [
  0, 15, -15, 30, -30, 45, -45, 60, -60, 75, -75, 90, -90, 115, -115, 140, -140, 165, -165, 180,
];
const RADIAL_GAPS = [20, 32, 46, 62];

export function SectionLabels({ document, section, geometry, view, size, rect, annotations }: {
  document: DomainDocument; section: Section; geometry: SectionGeometry; view: DrawingView; size: PixelSize; rect: PlotRect;
  annotations?: Readonly<Record<string, ResultAnnotation>>;
}) {
  const scale = size.width / view.widthM;
  const cableCircles: Circle[] = geometry.cables.map(c => ({
    id: c.id,
    ...worldToScreen(c, view, size),
    radius: c.shape.radiusM * scale,
  }));
  const ductCircles: Circle[] = (section.enclosures || [])
    .filter(e => e.type === 'duct' && (e.outer_diameter || 0) > 0)
    .map(e => ({
      id: e.id,
      ...worldToScreen(e, view, size),
      radius: ((e.outer_diameter || 0) * scale) / 2,
    }));

  const centroidX =
    cableCircles.reduce((sum, c) => sum + c.x, 0) / (cableCircles.length || 1);
  const centroidY =
    cableCircles.reduce((sum, c) => sum + c.y, 0) / (cableCircles.length || 1);

  const cableItems: LabelItem[] = geometry.cables.map(c => {
    const point = worldToScreen(c, view, size);
    const duct = (section.enclosures || []).find(
      e => e.type === 'duct' && (e.id === c.enclosure || e.contains?.includes(c.id)),
    );
    const effectiveRadius = Math.max(
      c.shape.radiusM * scale,
      duct?.outer_diameter ? (duct.outer_diameter * scale) / 2 : 0,
    );
    const vx = point.x - centroidX;
    const vy = point.y - centroidY;
    const baseAngle = Math.hypot(vx, vy) > 1 ? Math.atan2(vy, vx) : -Math.PI / 2;

    const circuitIndex = document.circuits.findIndex(v => v.cables.some(i => i.id === c.id));
    const circuitPrefix = circuitIndex >= 0 ? `回路 ${circuitIndex + 1}` : '';
    const annotation = annotations?.[c.id];
    if (annotation) {
      const parsed = annotationValue(annotation);
      const capsuleText = formatCapsuleTemperature(c.phase, c.label, parsed.text);
      return {
        id: `${c.id}/result`,
        sourceId: c.id,
        kind: 'cable',
        isResult: true,
        limiting: parsed.limiting === true,
        text: capsuleText,
        title: circuitPrefix ? `${circuitPrefix} · ${capsuleText}` : capsuleText,
        phase: c.phase,
        point,
        radius: c.shape.radiusM * scale,
        baseAngle,
      };
    }
    const phaseText = formatPhasePrefix(c.phase, c.label);
    return {
      id: c.id,
      sourceId: c.id,
      kind: 'cable',
      isResult: false,
      limiting: false,
      text: phaseText,
      title: circuitPrefix ? `${circuitPrefix} · ${phaseText}` : phaseText,
      phase: c.phase,
      point,
      radius: effectiveRadius,
      baseAngle,
    };
  });

  const enclosureItems: LabelItem[] = (section.enclosures || []).map((e, index) => {
    const point = worldToScreen(e, view, size);
    const vx = point.x - centroidX;
    const vy = point.y - centroidY;
    return {
      id: e.id,
      sourceId: e.id,
      kind: 'enclosure',
      isResult: false,
      limiting: false,
      text: enclosureNumber(index),
      title: displayName(e.id),
      phase: '',
      point,
      radius: ((e.outer_diameter || e.height || 0) * scale) / 2,
      baseAngle: Math.hypot(vx, vy) > 1 ? Math.atan2(vy, vx) : -Math.PI / 2,
    };
  });

  const orderedCables = [...cableItems].sort(
    (a, b) => Number(b.limiting) - Number(a.limiting) || a.point.y - b.point.y || a.point.x - b.point.x,
  );
  const items: LabelItem[] = [...orderedCables, ...enclosureItems];
  const placedBoxes: Box[] = [];

  return <g className="drawing-section-labels" aria-label="对象及结果标注">{items.map(item => {
    const isCapsule = item.kind === 'cable';
    const textWidth = [...item.text].reduce(
      (sum, ch) => sum + (/[^\x00-\xff]/.test(ch) ? 13.5 : ch === ' ' || ch === '.' || ch === '·' ? 5 : 8.2),
      0,
    );
    const width = isCapsule
      ? Math.ceil(textWidth + 32)
      : [...item.text].reduce((sum, c) => sum + (/[^\x00-\xff]/.test(c) ? 13 : 7.5), 0) + 20;
    const height = isCapsule ? 24 : 22;

    const minX = rect.x + EDGE_PAD;
    const maxX = rect.x + rect.width - EDGE_PAD - width;
    const minY = rect.y + EDGE_PAD;
    const maxY = rect.y + rect.height - EDGE_PAD - height;

    const validBox = (
      b: Box,
      cablePad: number,
      ductPad: number,
      capsuleGap: number,
      checkLeaders: boolean,
    ) => {
      if (b.x < rect.x + 2 || b.x + width > rect.x + rect.width - 2) return false;
      if (b.y < rect.y + 2 || b.y + height > rect.y + rect.height - 2) return false;
      if (cableCircles.some(c => circleIntersectsBox(c.x, c.y, c.radius + cablePad, b))) return false;
      if (ductCircles.some(d => circleIntersectsBox(d.x, d.y, d.radius + ductPad, b))) return false;
      if (placedBoxes.some(other => boxesTooClose(b, other, capsuleGap))) return false;
      if (checkLeaders) {
        const { ax, ay, lx, ly } = leaderAttachment(item.point, item.radius, b, isCapsule);
        if (
          cableCircles.some(
            c => c.id !== item.sourceId && segmentIntersectsCircle(ax, ay, lx, ly, c.x, c.y, c.radius + 2),
          )
        ) {
          return false;
        }
      }
      return true;
    };

    const radialCandidates: Box[] = [];
    for (const gap of RADIAL_GAPS) {
      for (const deg of ANGLE_OFFSETS_DEG) {
        const theta = item.baseAngle + (deg * Math.PI) / 180;
        const ux = Math.cos(theta);
        const uy = Math.sin(theta);
        const rawCx = item.point.x + ux * (item.radius + gap + width / 2);
        const rawCy = item.point.y + uy * (item.radius + gap + height / 2);
        radialCandidates.push({
          x: clamp(rawCx - width / 2, minX, maxX),
          y: clamp(rawCy - height / 2, minY, maxY),
          width,
          height,
        });
      }
    }

    let box =
      radialCandidates.find(b => validBox(b, CABLE_CLEARANCE, DUCT_CLEARANCE, MIN_CAPSULE_GAP, true)) ||
      radialCandidates.find(b => validBox(b, 4, 2, 6, false));

    if (!box) {
      const prefX = item.point.x + Math.cos(item.baseAngle) * (item.radius + 24 + width / 2);
      const prefY = item.point.y + Math.sin(item.baseAngle) * (item.radius + 24 + height / 2);
      const fallback: Box[] = [];
      for (let fy = minY; fy <= maxY; fy += 18) {
        for (let fx = minX; fx <= maxX; fx += 16) {
          fallback.push({ x: fx, y: fy, width, height });
        }
      }
      const score = (b: Box) => (b.x + width / 2 - prefX) ** 2 + (b.y + height / 2 - prefY) ** 2;
      fallback.sort((a, b) => score(a) - score(b));
      box = fallback.find(b => validBox(b, 4, 2, 6, false));
    }

    if (!box) return <title key={item.id}>{item.title}</title>;
    placedBoxes.push(box);

    const x = box.x + width / 2;
    const y = box.y + height / 2;
    const { ax, ay, lx, ly } = leaderAttachment(item.point, item.radius, box, isCapsule);
    const phaseLower = item.phase.toLowerCase();
    const dotClass = item.isResult
      ? `drawing-temp-dot ${item.limiting ? 'is-limiting' : ''}`
      : ['a', 'b', 'c'].includes(phaseLower)
        ? `drawing-phase-${phaseLower}`
        : 'drawing-temp-dot';

    return <g
      key={item.id}
      className={`drawing-object-label ${isCapsule ? 'is-capsule' : ''} ${item.limiting ? 'is-limiting' : ''}`}
      data-object-label={item.id}
      data-result-label={item.isResult ? item.id : undefined}
    >
      <path d={`M${ax} ${ay}L${lx} ${ly}`} />
      {isCapsule ? (
        <>
          <rect className="drawing-temp-capsule" x={box.x} y={box.y} width={width} height={height} rx={height / 2} />
          <rect className="drawing-temp-capsule-edge" x={box.x + 0.5} y={box.y + 0.5} width={Math.max(0, width - 1)} height={Math.max(0, height - 1)} rx={(height - 1) / 2} />
          <circle className={dotClass} cx={box.x + 11} cy={y} r="3.5" />
          <text x={box.x + 21} y={y} dominantBaseline="central" textAnchor="start">{item.text}</text>
        </>
      ) : (
        <>
          <rect x={box.x} y={box.y} width={width} height={height} />
          <text x={x} y={y} dominantBaseline="central" textAnchor="middle">{item.text}</text>
        </>
      )}
      <title>{item.title}</title>
    </g>;
  })}</g>;
}
