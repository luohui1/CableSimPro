export function comparisonHeadlineRows(
  sources: Record<string, unknown>[],
  comparisons: Record<string, unknown>[],
): { id: string; name: string; a: { value: unknown; unit: string }; b: { value: unknown; unit: string } }[];
