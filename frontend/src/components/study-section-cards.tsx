import type { ConclusionStripMetric } from './conclusion-strip';
import { EngineeringValue } from './engineering-value';
import { Card, CardDescription, CardFooter, CardHeader, CardTitle } from './ui/card';
import { Badge } from './ui/badge';
import { Progress, temperatureProgressTone } from './ui/progress';
import { engineeringQuantity, formatNumber } from '@/lib/format';
import type { LossBreakdown } from '@/lib/result-breakdowns';

export function LossComposition({ losses, total }: { losses?: LossBreakdown; total?: number | null }) {
  if (!losses?.available || !losses.complete || !total || total <= 0 || Math.abs(losses.subtotal - total) > total * 0.00001) return null;
  let position = 0;
  const caption = losses.items.map(item => item.label + ' ' + formatNumber(item.value, 2) + ' W/m').join(' · ');
  return <div className="loss-composition" title={caption}>
    <svg viewBox="0 0 100 4" preserveAspectRatio="none" role="img" aria-label={caption}>
      {losses.items.map(item => {
        const start = position;
        const width = (item.value ?? 0) * 100 / total;
        position += width;
        return <rect key={item.id} data-loss={item.id} x={start} y={0} width={width} height={4} />;
      })}
    </svg>
    <CardDescription>{losses.items.filter(item => (item.value ?? 0) > 0).map(item => item.label).join(' / ')}</CardDescription>
  </div>;
}

// Adapted from the shadcn dashboard-01 SectionCards block.
export function StudySectionCards({ label, metrics, historical, referenceOnly, loadRatio, losses }: {
  label: string; metrics: readonly ConclusionStripMetric[]; historical: boolean; referenceOnly: boolean;
  loadRatio?: number | null;
  losses?: LossBreakdown;
}) {
  return <section aria-label={label} data-conclusion-strip className="study-section-cards">
    {metrics.map(metric => {
      const available = metric.value != null && Number.isFinite(metric.value);
      const physical = engineeringQuantity(metric.quantity || '', metric.value ?? null, metric.unit || '');
      const limit = metric.temperatureLimitC;
      const temperature = physical.value;
      const minimum = Math.min(0, temperature ?? 0, limit ?? 0);
      const maximum = Math.max(temperature ?? 0, limit ?? 0, minimum + 1);
      const notes = metric.sublabelLines?.length ? metric.sublabelLines : [metric.sublabel, metric.sublabelTail].filter(Boolean);
      return <Card key={metric.id || metric.label} className="@container/card min-w-0" data-primary={metric.primary || undefined}>
        <CardHeader>
          <CardDescription>{metric.label}</CardDescription>
          <CardTitle className="study-headline" data-conclusion-part={metric.primary ? 'primary-value' : 'value'}>
            {metric.textValue ?? (metric.quantity && metric.precision === undefined
              ? <EngineeringValue quantity={metric.quantity} value={metric.value ?? null} unit={metric.unit || ''} />
              : formatNumber(metric.value, metric.precision))}
            {available && !metric.textValue && <small data-conclusion-part="unit">{metric.quantity && metric.precision === undefined ? physical.unit : metric.unit}</small>}
          </CardTitle>
        </CardHeader>
        <CardFooter className="flex flex-col items-start gap-1.5">
          {metric.id === 'total_loss' && <LossComposition losses={losses} total={metric.value} />}
          {metric.primary && loadRatio != null && <Progress value={Math.max(0, Math.min(100, loadRatio))}
            tone={loadRatio > 100 ? 'failure' : 'current'} aria-label="负荷率" aria-valuetext={formatNumber(loadRatio, 1) + '%'} />}
          {limit !== undefined && temperature !== null && <>
            <Progress value={100 * (temperature - minimum) / (maximum - minimum)} aria-label="导体温度与温限"
              tone={temperatureProgressTone(temperature, limit)}
              aria-valuetext={formatNumber(temperature, 1) + ' °C，温限 ' + formatNumber(limit, 1) + ' °C'} />
            <CardDescription>温限 {formatNumber(limit, 1)} °C{temperature > limit && ' · 已超限'}</CardDescription>
          </>}
          {notes.map((note, index) => <CardDescription key={index}>{note}</CardDescription>)}
          {metric.sourceLabel && <CardDescription>{metric.sourceLabel}</CardDescription>}
          {metric.alertText && <Badge variant="warning">{metric.alertText}</Badge>}
          {metric.primary && historical && <Badge variant="stale">历史结论</Badge>}
          {metric.primary && referenceOnly && <Badge variant="warning">仅供参考</Badge>}
        </CardFooter>
      </Card>;
    })}
  </section>;
}
