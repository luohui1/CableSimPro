type HeadlineRecord = Record<string, unknown>;

export function filterStudyPreviewHeadlines(
  source: unknown,
  caseIds: string[],
): HeadlineRecord[] {
  if (!Array.isArray(source)) return [];
  const rows = source.filter(
    (row): row is HeadlineRecord =>
      row !== null &&
      typeof row === "object" &&
      !Array.isArray(row) &&
      typeof (row as Record<string, unknown>).display_value === "number" &&
      Number.isFinite((row as Record<string, unknown>).display_value),
  );
  if (!caseIds.length) return rows;
  const selectedCaseIds = new Set(caseIds);
  return rows.filter(
    (row) =>
      typeof row.case_id !== "string" ||
      !row.case_id ||
      selectedCaseIds.has(row.case_id),
  );
}
