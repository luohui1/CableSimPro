import { EngineeringValue } from './engineering-value';
import { StatusMark } from './status-mark';
import { Progress, temperatureProgressTone } from './ui/progress';
import { FieldDescription } from './ui/field';
import { engineeringQuantity, formatNumber } from '@/lib/format';
import { displayText } from '@/lib/display-names';
import '../styles/conclusion-strip.css';

export type ConclusionStripMetric = {
  id?: string;
  label: string;
  value?: number | null;
  textValue?: string;
  sublabel?: string;
  sublabelLines?: readonly string[];
  /** Kept non-truncating at the trailing end of the subtitle (e.g. load ratio at 1366px). */
  sublabelTail?: string;
  sourceLabel?: string;
  unit?: string;
  /** Use the same saved-value quantity and unit as EngineeringValue. */
  quantity?: string;
  precision?: number;
  primary?: boolean;
  /** Shown as a compact red dot + text on the primary card only when over limit. */
  alertText?: string;
  temperatureLimitC?: number;
};

/** Compact, read-only presentation of a saved headline and its key values (§5 & WP8). */
export function ConclusionStrip({
  conclusion,
  metrics,
  label = '结论',
  historical = false,
  variant = 'strip',
}: {
  conclusion?: string;
  metrics: readonly ConclusionStripMetric[];
  label?: string;
  historical?: boolean;
  variant?: 'strip' | 'cards';
}) {
  if (variant === 'cards') {
    return (
      <section
        className="conclusion-strip conclusion-strip-cards"
        data-conclusion-strip
        data-historical={historical || undefined}
        aria-label={label}
      >
        {historical && (
          <div className="conclusion-strip-copy">
            <span data-conclusion-part="label">
              <StatusMark kind="historical" label={conclusion ? `历史结论 · ${conclusion}` : '历史结论'} />
            </span>
          </div>
        )}
        <dl className="conclusion-strip-metrics conclusion-kpi-grid">
          {metrics.map((metric) => {
            const available = metric.value != null && Number.isFinite(metric.value);
            const unit = metric.quantity && metric.precision === undefined
              ? engineeringQuantity(metric.quantity, metric.value ?? null, metric.unit || '').unit
              : metric.unit;
            return (
              <div
                key={metric.id || metric.label}
                className="conclusion-kpi-card"
                data-primary={metric.primary ? 'true' : undefined}
                data-alert={metric.primary && metric.alertText ? 'true' : undefined}
              >
                <div className="conclusion-kpi-head">
                  <dt title={metric.label}>{metric.label}</dt>
                  {metric.primary && metric.alertText && (
                    <span className="conclusion-kpi-alert" role="status">
                      <span className="conclusion-kpi-alert-dot" aria-hidden="true" />
                      {metric.alertText}
                    </span>
                  )}
                </div>
                <dd className="conclusion-kpi-body">
                  {metric.textValue !== undefined ? (
                    <span className="conclusion-kpi-text" title={metric.textValue}>
                      {displayText(metric.textValue)}
                    </span>
                  ) : (
                    <>
                      <span
                        className="conclusion-kpi-number"
                        data-conclusion-part={metric.primary ? 'primary-value' : 'value'}
                        data-numeric="true"
                      >
                        {metric.quantity && metric.precision === undefined ? (
                          <EngineeringValue
                            quantity={metric.quantity}
                            value={metric.value ?? null}
                            unit={metric.unit || ''}
                          />
                        ) : (
                          formatNumber(metric.value, metric.precision)
                        )}
                      </span>
                      {available && unit && unit !== '—' && (
                        <span className="conclusion-kpi-unit" data-conclusion-part="unit">
                          {unit}
                        </span>
                      )}
                    </>
                  )}
                </dd>
                {metric.temperatureLimitC !== undefined && available && (() => {
                  const current = engineeringQuantity('conductor_temperature', metric.value!, metric.unit || 'K').value;
                  if (current === null) return null;
                  const limit = metric.temperatureLimitC;
                  const start = Math.min(0, current, limit);
                  const end = Math.max(current, limit, start + 1);
                  return <>
                    <Progress className="study-limit-meter" value={100 * (current - start) / (end - start)} tone={temperatureProgressTone(current, limit)}
                      aria-label="导体温度与温限" aria-valuetext={`${formatNumber(current, 1)} °C，温限 ${formatNumber(limit, 1)} °C`} />
                    <FieldDescription>温限 {formatNumber(limit, 1)} °C{current > limit ? ' · 已超限' : ''}</FieldDescription>
                  </>;
                })()}
                {(metric.sublabelLines?.length || metric.sublabel || metric.sublabelTail) && (
                  <span
                    className={`conclusion-kpi-sub${metric.sublabelLines?.length ? ' is-multiline' : ''}`}
                    title={metric.sublabelLines?.join('\n') || [metric.sublabel, metric.sublabelTail].filter(Boolean).join(' · ')}
                  >
                    {metric.sublabelLines?.length ? metric.sublabelLines.map((line, index) => <span className="conclusion-kpi-sub-line" key={index}>{line}</span>) : <>
                    {metric.sublabel && (
                      <span className="conclusion-kpi-sub-main">{metric.sublabel}</span>
                    )}
                    {metric.sublabel && metric.sublabelTail && (
                      <span className="conclusion-kpi-sub-sep" aria-hidden="true">
                        ·
                      </span>
                    )}
                    {metric.sublabelTail && (
                      <span className="conclusion-kpi-sub-tail">{metric.sublabelTail}</span>
                    )}
                    </>}
                  </span>
                )}
                {metric.sourceLabel && (
                  <small className="conclusion-kpi-source">{metric.sourceLabel}</small>
                )}
              </div>
            );
          })}
        </dl>
      </section>
    );
  }

  return (
    <section
      className="conclusion-strip"
      data-conclusion-strip
      data-historical={historical || undefined}
      aria-label={label}
    >
      {conclusion && (
        <div className="conclusion-strip-copy">
          {historical && (
            <span data-conclusion-part="label">
              <StatusMark kind="historical" label="历史结论" />
            </span>
          )}
          <p data-conclusion-part="sentence">{conclusion}</p>
        </div>
      )}
      {!!metrics.length && (
        <dl className="conclusion-strip-metrics">
          {metrics.map((metric) => {
            const available = metric.value != null && Number.isFinite(metric.value);
            const unit = metric.quantity
              ? engineeringQuantity(metric.quantity, metric.value ?? null, metric.unit || '').unit
              : metric.unit;
            return (
              <div key={metric.id || metric.label}>
                <dt data-conclusion-part="label">{metric.label}</dt>
                <dd>
                  <span data-conclusion-part="value" data-numeric="true">
                    {metric.quantity ? (
                      <EngineeringValue
                        quantity={metric.quantity}
                        value={metric.value ?? null}
                        unit={metric.unit || ''}
                      />
                    ) : (
                      formatNumber(metric.value, metric.precision)
                    )}
                  </span>
                  {available && unit && unit !== '—' && (
                    <span data-conclusion-part="unit">{unit}</span>
                  )}
                </dd>
              </div>
            );
          })}
        </dl>
      )}
    </section>
  );
}
