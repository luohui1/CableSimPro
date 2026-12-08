import { optionalRecord, text } from "@/api/client";
import { resolveValidatedCaseId } from "@/lib/study-active-run";

export type StudyResultSelection = {
  module: string;
  run: string;
  case: string;
  view?: "section" | "cable" | "three" | "field";
};

export function restoreStudyResultSelection(
  selection: StudyResultSelection | null,
  {
    calculatedModule,
    resultModules,
    runs,
  }: {
    calculatedModule: string;
    resultModules: readonly string[];
    runs: readonly Record<string, unknown>[];
  },
): StudyResultSelection {
  const module =
    selection && resultModules.includes(selection.module)
      ? selection.module
      : calculatedModule;
  if (!selection || module !== selection.module || !selection.run) {
    return { module, run: "", case: "", view: selection?.view };
  }

  const expectedModule = selection.module === calculatedModule ? "" : selection.module;
  const run = runs.find(
    (item) =>
      text(item.id) === selection.run &&
      text(optionalRecord(item.snapshot).module) === expectedModule,
  );
  if (!run) return { module, run: "", case: "", view: selection.view };

  const resolvedCase = selection.case
    ? resolveValidatedCaseId(run, selection.case)
    : "";
  return {
    module,
    run: selection.run,
    case: resolvedCase === selection.case ? selection.case : "",
    view: selection.view,
  };
}
