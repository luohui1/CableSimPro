import { EngineeringValue } from './engineering-value';
import { StatusMark } from './status-mark';
import { engineeringQuantity, formatNumber } from '@/lib/format';
import { displayText } from '@/lib/display-names';
import '../styles/conclusion-strip.css';

export type ConclusionCardTone = 'pass' | 'limited' | 'refused' | 'neutral';

export type ConclusionStripMetric = {
  id?: string;
  label: string;
  value?: number | null;
  textValue?: string;
  sublabel?: string;
  unit?: string;
  /** Use the same saved-value quantity and unit as EngineeringValue. */
  quantity?: string;
  precision?: number;
  primary?: boolean;
  tone?: ConclusionCardTone;
  statusLabel?: string;
};

const TONE_LABELS: Record<ConclusionCardTone, string> = {
  pass: '合格',
  limited: '受限',
  refused: '拒算',
  neutral: '记录',
};

/** Compact, read-only presentation of a saved headline and its key values (§5 & WP7). */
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
            const unit = metric.quantity
              ? engineeringQuantity(metric.quantity, metric.value ?? null, metric.unit || '').unit
              : metric.unit;
            const tone = metric.tone ?? 'neutral';
            const badgeText = metric.statusLabel ?? (tone !== 'neutral' ? TONE_LABELS[tone] : undefined);
            return (
              <div
                key={metric.id || metric.label}
                className="conclusion-kpi-card"
                data-tone={tone}
                data-primary={metric.primary ? 'true' : undefined}
              >
                <div className="conclusion-kpi-head">
                  <dt title={metric.label}>{metric.label}</dt>
                  {badgeText && <span className="conclusion-kpi-status">{badgeText}</span>}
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
                        <span className="conclusion-kpi-unit" data-conclusion-part="unit">
                          {unit}
                        </span>
                      )}
                    </>
                  )}
                </dd>
                {metric.sublabel && (
                  <span className="conclusion-kpi-sub" title={metric.sublabel}>
                    {metric.sublabel}
                  </span>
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
