import { useId, useState } from 'react';
import { Area, AreaChart, CartesianGrid, XAxis, YAxis } from 'recharts';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './card';
import { ChartContainer, ChartTooltip, ChartTooltipContent } from './chart';
import { ToggleGroup, ToggleGroupItem } from './toggle-group';

type SavedPoint = { id: string; date: string; label?: string; value?: number };

export function ChartAreaInteractive({ title, description, series, points, unit }: {
  title: string;
  description: string;
  series: string;
  points: SavedPoint[];
  unit: string;
}) {
  const gradient = useId();
  const [range, setRange] = useState('30');
  const sorted = points.filter(point => Number.isFinite(Date.parse(point.date)))
    .sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
  const last = sorted.at(-1);
  if (!last) return null;
  const start = Date.parse(last.date) - Number(range) * 86_400_000;
  const window = range === 'all' ? sorted : sorted.filter(point => Date.parse(point.date) >= start);
  const data = new Map<string, { date: string; label: string; value: number }>();
  for (const point of window) {
    const date = point.date.slice(0, 10);
    const key = point.value === undefined ? date : point.id;
    data.set(key, { date, label: point.value === undefined ? date : point.label ?? date, value: point.value ?? (data.get(key)?.value ?? 0) + 1 });
  }
  return (
    <Card>
      <CardHeader className="wb-controls">
        <div><CardTitle>{title}</CardTitle><CardDescription>{description}</CardDescription></div>
        <ToggleGroup type="single" value={range} onValueChange={value => value && setRange(value)} aria-label="图表时间范围" variant="outline">
          <ToggleGroupItem value="30">最近记录前 30 天</ToggleGroupItem>
          <ToggleGroupItem value="all">全部</ToggleGroupItem>
        </ToggleGroup>
      </CardHeader>
      <CardContent>
        <ChartContainer className={`wb-dashboard-chart ${data.size < 2 ? 'wb-dashboard-chart-sparse' : ''}`} config={{ value: { label: series, color: 'var(--chart-1)' } }}>
          <AreaChart accessibilityLayer data={[...data.values()]} margin={{ left: 0, right: 12, bottom: 0 }}>
            <defs>
              <linearGradient id={gradient} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="var(--color-value)" stopOpacity={0.32} />
                <stop offset="100%" stopColor="var(--color-value)" stopOpacity={0.04} />
              </linearGradient>
            </defs>
            <CartesianGrid vertical={false} />
            <XAxis dataKey="date" tickLine={false} axisLine={false} tickMargin={8} tickFormatter={date => date.slice(5)} />
            <YAxis width={55} tickLine={false} axisLine={false} tickFormatter={value => `${value} ${unit}`} allowDecimals={unit !== '次' && unit !== '项'} />
            <ChartTooltip content={<ChartTooltipContent labelFormatter={(_, payload) => payload[0]?.payload.label} />} />
            <Area dataKey="value" type="linear" fill={`url(#${gradient})`} stroke="var(--color-value)" strokeWidth={2} dot={{ fill: 'var(--color-value)', r: 4 }} isAnimationActive={false} />
          </AreaChart>
        </ChartContainer>
      </CardContent>
    </Card>
  );
}
