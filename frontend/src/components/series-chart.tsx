import { useEffect, useMemo, useRef, useState } from "react";
import uPlot from "uplot";
import "uplot/dist/uPlot.min.css";
import { formatNumber } from "@/lib/format";
import { displayText, displayUnit } from "@/lib/display-names";
import {
  isChartPointFailed,
  prepareUplotSeries,
  type ChartPointInput,
} from "@/lib/uplot-series";
import { EmptyState } from "./states";
import { Checkbox } from "./ui/checkbox";
import { Field, FieldLabel } from "./ui/field";
import "./series-chart.css";

export type ChartSeries = {
  id: string;
  label: string;
  points: ChartPointInput[];
};

const DASH_PATTERNS: (number[] | undefined)[] = [undefined, [8, 4], [2, 4]];
const CHART_HEIGHT = 276;

function readThemePalette() {
  const root = getComputedStyle(document.documentElement);
  const get = (token: string) => root.getPropertyValue(token).trim();
  return {
    text: get("--text"),
    textSecondary: get("--text-secondary"),
    line: get("--line"),
    panel: get("--panel"),
    error: get("--error"),
    fontUi: get("--font-ui") || "sans-serif",
    seriesStrokes: ["--chart-1", "--chart-2", "--chart-3", "--chart-4", "--chart-5"].map(get),
  };
}

export function SeriesChart({
  series,
  xLabel,
  yLabel,
  quantity,
  unit,
  controls = false,
  referenceX,
}: {
  series: ChartSeries[];
  xLabel: string;
  yLabel: string;
  quantity: string;
  unit: string;
  controls?: boolean;
  referenceX?: number;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const mountRef = useRef<HTMLDivElement>(null);
  const plotRef = useRef<uPlot | null>(null);
  const [width, setWidth] = useState(760);
  const [hidden, setHidden] = useState<string[]>([]);
  const [themeRevision, setThemeRevision] = useState(0);
  const [hover, setHover] = useState<{
    idx: number;
    side: "left" | "right";
  } | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    setWidth(Math.max(320, Math.floor(el.getBoundingClientRect().width || 760)));
    const resize = new ResizeObserver((entries) => {
      const next = Math.max(320, Math.floor(entries[0].contentRect.width));
      setWidth(next);
    });
    resize.observe(el);
    return () => resize.disconnect();
  }, []);

  useEffect(() => {
    const observer = new MutationObserver(() => {
      setThemeRevision((rev) => rev + 1);
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    return () => observer.disconnect();
  }, []);

  const prepared = useMemo(
    () => prepareUplotSeries(series, quantity, unit),
    [series, quantity, unit],
  );

  const cleanYLabel = displayText(yLabel);
  const cleanXLabel = displayUnit(displayText(xLabel));
  const yAxisCaption =
    prepared.yUnit && prepared.yUnit !== "—"
      ? `${cleanYLabel} / ${prepared.yUnit}`
      : cleanYLabel;

  useEffect(() => {
    const host = mountRef.current;
    if (!host || prepared.empty) return;
    host.innerHTML = "";
    const palette = readThemePalette();
    const xMin = prepared.xs[0];
    const xMax = prepared.xs[prepared.xs.length - 1];
    const xPad = xMax === xMin ? Math.max(0.5, Math.abs(xMin) * 0.1) : (xMax - xMin) * 0.04;

    const opts: uPlot.Options = {
      width: Math.max(300, width - 18),
      height: CHART_HEIGHT,
      legend: { show: false },
      padding: [16, 20, 8, 8],
      cursor: {
        show: true,
        x: true,
        y: true,
        drag: { x: false, y: false, setScale: false },
        move: (u, left, top) => {
          if (left < 0 || top < 0) return [left, top];
          const idx = u.posToIdx(left);
          if (idx == null || idx < 0 || idx >= prepared.xs.length) return [left, top];
          const snappedLeft = u.valToPos(prepared.xs[idx], "x");
          let bestTop = top;
          let bestDist = Infinity;
          prepared.seriesValues.forEach((ys, sIdx) => {
            const item = series[sIdx];
            if (controls && item && hidden.includes(item.id)) return;
            const val = ys[idx];
            if (val !== null && Number.isFinite(val)) {
              const py = u.valToPos(val, "y");
              const dist = Math.abs(py - top);
              if (dist < bestDist) {
                bestDist = dist;
                bestTop = py;
              }
            }
          });
          return [
            Number.isFinite(snappedLeft) ? snappedLeft : left,
            Number.isFinite(bestTop) ? bestTop : top,
          ];
        },
        points: {
          size: 8,
          width: 2,
          stroke: (_u, seriesIdx) =>
            palette.seriesStrokes[(seriesIdx - 1) % palette.seriesStrokes.length] || palette.text,
          fill: () => palette.panel,
        },
      },
      scales: {
        x: {
          time: false,
          range: () => [xMin - xPad, xMax + xPad],
        },
        y: {
          auto: false,
          range: () => [prepared.yLow, prepared.yHigh],
        },
      },
      axes: [
        {
          scale: "x",
          stroke: palette.textSecondary,
          font: `12px ${palette.fontUi}`,
          labelFont: `12px ${palette.fontUi}`,
          label: cleanXLabel,
          labelSize: 24,
          labelGap: 6,
          size: 30,
          splits: () => prepared.xTicks,
          values: (_u, splits) =>
            splits.map((v) => formatNumber(v, prepared.xPrecision)),
          grid: { show: true, stroke: palette.line, width: 1 },
          ticks: { show: true, stroke: palette.line, width: 1, size: 4 },
        },
        {
          scale: "y",
          stroke: palette.textSecondary,
          font: `12px ${palette.fontUi}`,
          size: 64,
          splits: () => prepared.yTicks,
          values: (_u, splits) =>
            splits.map((v) => formatNumber(v, prepared.yPrecision)),
          grid: { show: true, stroke: palette.line, width: 1 },
          ticks: { show: false },
        },
      ],
      series: [
        { label: cleanXLabel },
        ...series.map((item, idx): uPlot.Series => {
          const stroke = palette.seriesStrokes[idx % palette.seriesStrokes.length] || palette.text;
          const isVisible = !(controls && hidden.includes(item.id));
          return {
            label: item.label,
            show: isVisible,
            spanGaps: false,
            stroke,
            width: idx === 0 ? 2.25 : 1.75,
            fill: idx === 0 ? (plot) => {
              const top = plot.bbox.top;
              const gradient = plot.ctx.createLinearGradient(0, top, 0, top + plot.bbox.height);
              gradient.addColorStop(0, `color-mix(in oklch, ${stroke} 16%, transparent)`);
              gradient.addColorStop(1, "transparent");
              return gradient;
            } : undefined,
            dash: DASH_PATTERNS[idx % DASH_PATTERNS.length],
            points: {
              show: true,
              size: 6,
              width: 1.5,
              stroke,
              fill: stroke,
            },
          };
        }),
      ],
      hooks: {
        setCursor: [
          (u) => {
            const idx = u.cursor.idx;
            const left = u.cursor.left;
            if (idx == null || left == null || left < 0) {
              setHover(null);
              return;
            }
            const cssPlotWidth = u.bbox.width / (uPlot.pxRatio || 1);
            setHover({
              idx,
              side: left > cssPlotWidth * 0.55 ? "left" : "right",
            });
          },
        ],
        draw: [
          (u) => {
            if (referenceX === undefined || referenceX < xMin || referenceX > xMax) return;
            const x = u.valToPos(referenceX, "x", true);
            const dpr = uPlot.pxRatio || 1;
            const { top, height } = u.bbox;
            u.ctx.save();
            u.ctx.strokeStyle = palette.textSecondary;
            u.ctx.lineWidth = dpr;
            u.ctx.setLineDash([4 * dpr, 4 * dpr]);
            u.ctx.beginPath();
            u.ctx.moveTo(x, top);
            u.ctx.lineTo(x, top + height);
            u.ctx.stroke();
            u.ctx.restore();
          },
          (u) => {
            if (!prepared.hasFailedPoints) return;
            const ctx = u.ctx;
            const dpr = uPlot.pxRatio || window.devicePixelRatio || 1;
            const currentPalette = readThemePalette();
            const baselineY = u.bbox.top + u.bbox.height - 12 * dpr;
            const bottomY = u.bbox.top + u.bbox.height;
            const hoveredIdx = u.cursor.idx;

            ctx.save();
            prepared.seriesMeta.forEach((metas, sIdx) => {
              const item = series[sIdx];
              if (controls && item && hidden.includes(item.id)) return;
              metas.forEach((meta, idx) => {
                if (!meta?.failed) return;
                const cx = u.valToPos(prepared.xs[idx], "x", true);
                if (!Number.isFinite(cx)) return;
                const active = hoveredIdx === idx;
                const radius = (active ? 5.5 : 4.25) * dpr;

                ctx.beginPath();
                ctx.setLineDash([2 * dpr, 2 * dpr]);
                ctx.strokeStyle = currentPalette.error;
                ctx.lineWidth = 1 * dpr;
                ctx.moveTo(cx, baselineY + radius);
                ctx.lineTo(cx, bottomY);
                ctx.stroke();

                ctx.beginPath();
                ctx.setLineDash([]);
                ctx.arc(cx, baselineY, radius, 0, Math.PI * 2);
                ctx.fillStyle = currentPalette.panel;
                ctx.fill();
                ctx.lineWidth = (active ? 2.2 : 1.75) * dpr;
                ctx.strokeStyle = currentPalette.error;
                ctx.stroke();
              });
            });
            ctx.restore();
          },
        ],
      },
    };

    const alignedData: uPlot.AlignedData = [
      prepared.xs,
      ...prepared.seriesValues,
    ];
    const instance = new uPlot(opts, alignedData, host);
    plotRef.current = instance;

    return () => {
      instance.destroy();
      plotRef.current = null;
    };
  }, [prepared, series, controls, hidden, cleanXLabel, themeRevision, referenceX]);

  useEffect(() => {
    if (plotRef.current) {
      plotRef.current.setSize({
        width: Math.max(300, width - 18),
        height: CHART_HEIGHT,
      });
    }
  }, [width]);

  if (prepared.empty) {
    return <EmptyState title="尚无可绘制的保存数据" description="" />;
  }

  const hoveredX =
    hover !== null && prepared.xs[hover.idx] !== undefined
      ? prepared.xs[hover.idx]
      : null;

  return (
    <div className="series-chart" ref={containerRef}>
      <div className="series-chart-bar">
        <div className="series-legend">
          {series.map((item, index) => {
            const hasValid = item.points.some(
              (point) =>
                !isChartPointFailed(point) &&
                point.y !== null &&
                Number.isFinite(point.y) &&
                Number.isFinite(point.x),
            );
            const hasAny =
              hasValid ||
              item.points.some(
                (point) => Number.isFinite(point.x) && isChartPointFailed(point),
              );
            return (
              <span key={item.id}>
                <svg width="24" height="12" aria-hidden="true">
                  <line
                    className={`series-line series-${index % 3}`}
                    x1="0"
                    x2="24"
                    y1="6"
                    y2="6"
                  />
                </svg>
                {!hasAny ? (
                  <span className="muted">{item.label}（无数据）</span>
                ) : controls ? (
                  <Field orientation="horizontal" className="inline-flex w-auto items-center gap-1.5">
                    <Checkbox
                      id={`series-toggle-${item.id}`}
                      checked={!hidden.includes(item.id)}
                      onCheckedChange={() =>
                        setHidden((current) =>
                          current.includes(item.id)
                            ? current.filter((id) => id !== item.id)
                            : [...current, item.id],
                        )
                      }
                    />
                    <FieldLabel htmlFor={`series-toggle-${item.id}`}>{item.label}</FieldLabel>
                  </Field>
                ) : (
                  item.label
                )}
              </span>
            );
          })}
          {prepared.hasFailedPoints && (
            <span className="series-legend-failed">
              <span className="series-hollow-dot" aria-hidden="true" />
              未成功采样（悬停查看原因）
            </span>
          )}
        </div>
        <span className="series-chart-axes-caption">
          纵轴：{yAxisCaption} · 横轴：{cleanXLabel}
        </span>
      </div>

      <div
        className="series-chart-stage"
        role="img"
        aria-label={yLabel + "；横轴 " + xLabel}
      >
        <div className="series-chart-canvas-host" ref={mountRef} />
        <span className="visually-hidden">
          {prepared.xTicks
            .map((tick) => formatNumber(tick, prepared.xPrecision))
            .join(" · ")}
        </span>

        {hover !== null && hoveredX !== null && (
          <div
            className="series-chart-tooltip"
            data-side={hover.side}
            role="status"
          >
            <div className="series-tooltip-head">
              {cleanXLabel}：{formatNumber(hoveredX, prepared.xPrecision)}
            </div>
            <ul className="series-tooltip-list">
              {series.map((item, sIdx) => {
                if (controls && hidden.includes(item.id)) return null;
                const meta = prepared.seriesMeta[sIdx]?.[hover.idx];
                if (!meta) return null;
                if (meta.failed) {
                  return (
                    <li key={item.id} className="series-tooltip-item is-failed">
                      <span className="series-hollow-dot" aria-hidden="true" />
                      <div>
                        <strong>{item.label} · 未成功</strong>
                        <p className="series-tooltip-reason">{meta.reason}</p>
                      </div>
                    </li>
                  );
                }
                return (
                  <li key={item.id} className="series-tooltip-item">
                    <span>{item.label}</span>
                    <strong>
                      {meta.displayY === null
                        ? "—"
                        : `${meta.displayText}${
                            prepared.yUnit && prepared.yUnit !== "—"
                              ? ` ${prepared.yUnit}`
                              : ""
                          }`}
                    </strong>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </div>
    </div>
  );
}
