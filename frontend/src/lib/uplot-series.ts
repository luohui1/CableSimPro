import { engineeringQuantity } from './format.ts';
import { niceAxis, tickPrecision } from './chart-axis.ts';

export type ChartPointInput = {
  x: number;
  y: number | null;
  label?: string;
  failed?: boolean;
  reason?: string;
  status?: string;
};

export type ChartSeriesInput = {
  id: string;
  label: string;
  points: ChartPointInput[];
};

export type PreparedPointMeta = {
  rawY: number | null;
  displayY: number | null;
  displayText: string;
  originalText: string;
  label?: string;
  failed: boolean;
  reason: string;
};

export type PreparedUplotData = {
  empty: boolean;
  xs: number[];
  xTicks: number[];
  xPrecision: number;
  yUnit: string;
  yLow: number;
  yHigh: number;
  yTicks: number[];
  yPrecision: number;
  hasFailedPoints: boolean;
  seriesValues: (number | null)[][];
  seriesMeta: (PreparedPointMeta | undefined)[][];
};

export function prepareUplotSeries(
  series: ChartSeriesInput[],
  quantity: string,
  unit: string,
): PreparedUplotData {
  const yUnit = engineeringQuantity(quantity, 0, unit).unit;
  const xSet = new Set<number>();
  const validYs: number[] = [];
  let hasFailedPoints = false;

  for (const item of series) {
    for (const point of item.points) {
      if (!Number.isFinite(point.x)) continue;
      const isValidY = point.y !== null && Number.isFinite(point.y);
      const isFailed = Boolean(point.failed || (!isValidY && point.reason));
      if (isValidY || isFailed) {
        xSet.add(point.x);
      }
      if (isValidY) {
        const converted = engineeringQuantity(quantity, point.y, unit).value;
        if (converted !== null && Number.isFinite(converted)) {
          validYs.push(converted);
        }
      } else if (isFailed) {
        hasFailedPoints = true;
      }
    }
  }

  const xs = [...xSet].sort((a, b) => a - b);
  if (!xs.length || (!validYs.length && !hasFailedPoints)) {
    return {
      empty: true,
      xs: [],
      xTicks: [],
      xPrecision: 0,
      yUnit,
      yLow: 0,
      yHigh: 1,
      yTicks: [0, 1],
      yPrecision: 0,
      hasFailedPoints: false,
      seriesValues: [],
      seriesMeta: [],
    };
  }

  const ymin = validYs.length ? Math.min(...validYs) : 0;
  const ymax = validYs.length ? Math.max(...validYs) : 1;
  const axis = niceAxis(ymin, ymax);
  const xmin = xs[0];
  const xmax = xs[xs.length - 1];
  const xTicks =
    xs.length <= 8
      ? xs
      : [...new Set([xmin, xmin + (xmax - xmin) / 2, xmax])];
  const xPrecision = tickPrecision(xTicks);

  const seriesValues: (number | null)[][] = [];
  const seriesMeta: (PreparedPointMeta | undefined)[][] = [];

  for (const item of series) {
    const byX = new Map<number, ChartPointInput>();
    for (const point of item.points) {
      if (Number.isFinite(point.x)) byX.set(point.x, point);
    }
    const ys: (number | null)[] = [];
    const metas: (PreparedPointMeta | undefined)[] = [];
    for (const x of xs) {
      const p = byX.get(x);
      if (!p) {
        ys.push(null);
        metas.push(undefined);
        continue;
      }
      const isValidY = p.y !== null && Number.isFinite(p.y);
      if (isValidY) {
        const pres = engineeringQuantity(quantity, p.y, unit);
        ys.push(pres.value);
        metas.push({
          rawY: p.y,
          displayY: pres.value,
          displayText: pres.text,
          originalText: pres.original,
          label: p.label,
          failed: false,
          reason: '',
        });
      } else {
        ys.push(null);
        metas.push({
          rawY: null,
          displayY: null,
          displayText: '—',
          originalText: '未提供',
          label: p.label,
          failed: true,
          reason: p.reason || '该采样点未生成有效结果',
        });
      }
    }
    seriesValues.push(ys);
    seriesMeta.push(metas);
  }

  return {
    empty: false,
    xs,
    xTicks,
    xPrecision,
    yUnit,
    yLow: axis.low,
    yHigh: axis.high,
    yTicks: axis.ticks,
    yPrecision: axis.precision,
    hasFailedPoints,
    seriesValues,
    seriesMeta,
  };
}
