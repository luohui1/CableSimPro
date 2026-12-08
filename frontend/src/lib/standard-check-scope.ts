export function stripScopePrefix(title: string, scope: string): string {
  const prefix = `${scope} · `;
  while (title.startsWith(prefix)) title = title.slice(prefix.length);
  return title;
}
