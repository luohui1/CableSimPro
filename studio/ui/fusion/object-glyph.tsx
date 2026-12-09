import { Box, Cable, FileOutput, FlaskConical, Folder, Gauge, ShieldCheck } from 'lucide-react';
import { cn } from '@/lib/utils';

const objects = {
  project: [Folder, 'bg-state-current-fill text-state-current-ink'],
  study: [FlaskConical, 'bg-state-trial-fill text-state-trial-ink'],
  type: [Cable, 'bg-state-warning-fill text-state-warning-ink'],
  run: [Gauge, 'bg-state-success-fill text-state-success-ink'],
  delivery: [FileOutput, 'bg-chart-5/10 text-chart-5'],
  approval: [ShieldCheck, 'bg-state-trial-fill text-state-trial-ink'],
  plugin: [Box, 'bg-chart-2/10 text-chart-2'],
} as const;

export function ObjectGlyph({kind, className}: {kind?: string; className?: string}) {
  if (!kind || !Object.hasOwn(objects,kind)) return null;
  const [Icon,tone] = objects[kind as keyof typeof objects];
  return <span aria-hidden className={cn('grid size-6 shrink-0 place-items-center rounded-md',tone,className)}><Icon className="size-3.5" /></span>;
}
