// The words a tool step uses for the facts the conversation actually carries. Kept dependency-free so the step renderer and the
// Fusion evidence module share one implementation.
export const NO_PARAMETERS = '此步骤未保存可展示参数';
export const NO_RESULTS = '此步骤没有保存可展示的结果说明。';
export const TRACE_FOLD_LENGTH = 160;

/** Long trace text is retained but folded into its own disclosure instead of filling the step. */
export function isLongTrace(text: string): boolean {
  return text.trim().length > TRACE_FOLD_LENGTH;
}
