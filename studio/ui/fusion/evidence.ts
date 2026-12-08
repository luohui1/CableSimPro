// How a saved result is described on the Agent page. Presentation only: every value comes from the saved record, and a fact the
// record does not declare is said plainly rather than inferred. Kept out of React so the pure tests read the same words.
export const TRUST_UNDECLARED = '可信分档未声明';
export const RATING_TABLE_LIMIT = 8;
export const SAVED_RUN_ACTION = '查看保存运行';
export const RATING_TABLE_ACTION = '打开载流量表运行';
export const TYPE_ACTION = '打开型号设计';
export const TYPE_DRAFT_ACTION = '打开型号草稿';
export { NO_PARAMETERS, NO_RESULTS, TRACE_FOLD_LENGTH, isLongTrace } from '../kit/chat/step-facts.ts';

export type Freshness = 'current' | 'historical' | 'unknown';
const FRESHNESS: Record<Freshness, string> = {
  current: '读取时与输入一致',
  historical: '历史输入',
  unknown: '时效未确认',
};

export function freshnessLabel(freshness: Freshness): string {
  return FRESHNESS[freshness] ?? FRESHNESS.unknown;
}

/** A saved record that declares no trust tier says so; the platform's own note stays beside it, never replaced by a tier. */
export function trustNote(note?: string): string {
  const detail = note?.trim();
  return detail ? `${TRUST_UNDECLARED}：${detail}` : TRUST_UNDECLARED;
}

/**
 * Show at most `limit` saved rows and say how many remain. The declared total is the record's own count; a partial page is
 * never presented as the whole table.
 */
export function visibleRatingRows<T>(rows: T[], total: number, limit = RATING_TABLE_LIMIT): { shown: T[]; more: number } {
  const shown = rows.slice(0, limit);
  const declared = Number.isInteger(total) && total >= 0 ? total : rows.length;
  return { shown, more: Math.max(0, declared - shown.length) };
}
