export function comparisonCellText(cell?: { value: unknown; unit?: string; display?: string }, key?: string): string;
export function comparisonCellTitle(cell?: { value: unknown; unit?: string; display?: string }): string | undefined;
export function comparisonDeltaText(a?: { value: unknown; unit?: string }, b?: { value: unknown; unit?: string }, key?: string): string;
export function comparisonDeltaTitle(a?: { value: unknown; unit?: string }, b?: { value: unknown; unit?: string }): string | undefined;
export function orderedComparisonSources(sources: Record<string, unknown>[], ordinals?: Record<string, number>): Record<string, unknown>[];
export function cleanComparisonInputName(name: string, path: string): string;
export function comparisonHeadlineRows(
  sources: Record<string, unknown>[],
  comparisons: Record<string, unknown>[],
): { id: string; name: string; a: { value: unknown; unit: string }; b: { value: unknown; unit: string } }[];
