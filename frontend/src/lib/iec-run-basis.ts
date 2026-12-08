import { optionalRecord, text } from "@/api/client";

export type IecRunBasis = {
  label: string;
  referenceOnly: boolean;
};

function traceFromCase(caseRow: Record<string, unknown>): Record<string, unknown> {
  const artifacts = optionalRecord(caseRow.artifacts);
  return optionalRecord(artifacts["x-cablesim.iec60287-trace"]);
}

function declaredEditions(trace: Record<string, unknown>): string[] {
  const sources = Array.isArray(trace.sources) ? trace.sources.map(text) : [];
  const declarations = [
    text(trace.electrical_basis),
    text(trace.result_scope),
    ...sources,
  ];
  return [
    ...new Set(
      declarations.flatMap((declaration) =>
        declaration.match(/\bIEC\s+60287-\d+-\d+:\d{4}\b/gu) || [],
      ),
    ),
  ];
}

export function iecRunBasis(caseRow: Record<string, unknown>): IecRunBasis {
  const trace = traceFromCase(caseRow);
  const referenceBasis = text(trace.reference_basis);
  const resultScope = text(trace.result_scope);

  if (
    referenceBasis === "tb880_reference" ||
    /TB\s*880/iu.test(resultScope)
  ) {
    return { label: "CIGRE TB 880 参考复现", referenceOnly: true };
  }

  const editions = declaredEditions(trace);
  if (editions.length) {
    return { label: editions.join(" · "), referenceOnly: false };
  }

  const declaredYear =
    /^iec(\d{4})$/iu.exec(referenceBasis)?.[1] ||
    /\bIEC\s+(\d{4})\b/iu.exec(resultScope)?.[1];
  return declaredYear
    ? { label: `IEC ${declaredYear}`, referenceOnly: false }
    : { label: "依据未声明", referenceOnly: false };
}
