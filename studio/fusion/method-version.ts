export function savedMethodVersion(method: { version?: unknown } | null | undefined): string | undefined {
  const version = method?.version;
  return typeof version === 'string' && version.trim() ? version.trim() : undefined;
}
export const MISSING_METHOD_VERSION = '保存记录未声明方法版本，无法确认数值对应的保存方法，请在工作台查看保存运行。';

