import { useMemo } from 'react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { InlineEmpty } from '@/components/states';
import '@/features/drawing/drawing.css';
import { CableShapes } from '@/features/drawing/cable-shapes';
import { cableShape } from '@/features/drawing/cable-geometry';
import { fitBounds } from '@/features/drawing/coordinates';
import type { DomainDocument } from '@/lib/domain-fields';

const size = { width: 300, height: 165 };

export function StandardSection({ document, revision, selectedLayer }: { document: DomainDocument; revision: number; selectedLayer?: string }) {
  const cable = document.cable_types[0];
  const shape = useMemo(() => {
    try { return cable ? cableShape(cable, document.materials) : null; } catch { return null; }
  }, [cable, document.materials]);
  const radius = shape?.radiusM;
  const selected = shape?.rings.find(ring => ring.id === selectedLayer);
  return <Card><CardHeader><CardTitle>{selected?.name || '型号截面'} · 第 {revision} 版</CardTitle></CardHeader>
    <CardContent>{shape && radius ? <svg className="section-thumbnail w-full max-h-48" viewBox="0 0 300 165" role="img" aria-label={selected ? '条款关联结构层：' + selected.name : '核对型号的结构截面'}>
      <CableShapes shape={shape} selectedId={selected?.id} size={size} view={fitBounds({ left: -radius, right: radius, top: radius, bottom: -radius }, size, 10)} mini />
    </svg> : <InlineEmpty title="结构尺寸待补齐" />}</CardContent>
  </Card>;
}
