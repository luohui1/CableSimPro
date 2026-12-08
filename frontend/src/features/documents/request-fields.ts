import { pointerParts } from '../../lib/missing-input.ts';

export function requestErrorPointer(issue: Record<string, unknown>): string {
  if (typeof issue.path === 'string' && pointerParts(issue.path).length) return issue.path;
  if (!Array.isArray(issue.loc)) return '';
  const parts = issue.loc[0] === 'body' ? issue.loc.slice(1) : issue.loc;
  return parts.length ? '/' + parts.map(part => String(part).replaceAll('~', '~0').replaceAll('/', '~1')).join('/') : '';
}

export function requestFieldMatch(path: string, available: string[]): string | undefined {
  const wanted = pointerParts(path);
  if (!wanted.length) return undefined;
  // Match a full pointer or its closest explicitly declared group; never a leaf
  // name shared by another model, candidate, or array element.
  return available.map(path => ({ path, parts: pointerParts(path) }))
    .filter(item => item.parts.length > 0 && item.parts.length <= wanted.length && item.parts.every((part, index) => part === wanted[index]))
    .sort((a, b) => b.parts.length - a.parts.length)[0]?.path;
}

export const requestFieldNames: Record<string, string> = {
  '/model/designation': '型号系列', '/model/specification': '规格行／列', '/model/identity_note': '型号分支',
  '/method': '识别方法', '/selections': '提取范围', '/reviewer': '核对人',
  '/decisions/0/action': '核对决定', '/decisions/0/value': '修订值', '/decisions/0/unit': '修订单位', '/decisions/0/reason': '核对理由',
  '/new_model': '新型号身份', '/new_model/name': '型号名称', '/new_model/manufacturer': '厂家',
  '/new_model/u0_v': '相对地电压', '/new_model/voltage_v': '额定电压', '/new_model/cores': '芯数', '/new_model/area_m2': '每芯截面', '/new_model/conductor': '导体材料', '/new_model/identity_reference': '身份信息原文依据',
  '/target_model_id': '目标型号', '/version': '新版本名称', '/field_bindings': '目标结构字段', '/approver': '批准人', '/human_approved': '批准确认',
};

export function requestFieldLabel(path: string): string {
  return requestFieldNames[requestFieldMatch(path, Object.keys(requestFieldNames)) || ''] || '输入字段';
}

const REQUEST_CONTROL_GROUPS = [
  '[role="combobox"]',
  'input,textarea,select',
  '[role="radio"],[role="checkbox"],button',
  '[tabindex]:not([tabindex="-1"])',
] as const;

function isControlHiddenOrBlocked(node: HTMLElement): boolean {
  const tag = node.tagName?.toLowerCase?.();
  if (tag === 'input') {
    const type = (
      node.getAttribute?.('type') ??
      (node as HTMLInputElement).type ??
      ''
    ).toLowerCase();
    if (type === 'hidden') return true;
  }
  if (
    node.hasAttribute?.('hidden') ||
    (node as HTMLElement & { hidden?: boolean }).hidden === true ||
    node.hasAttribute?.('disabled') ||
    (node as HTMLButtonElement).disabled === true ||
    node.getAttribute?.('aria-disabled') === 'true' ||
    node.getAttribute?.('aria-hidden') === 'true'
  ) {
    return true;
  }
  for (let current: HTMLElement | null = node; current; current = current.parentElement ?? null) {
    if (
      current.hasAttribute?.('inert') ||
      Boolean((current as HTMLElement & { inert?: boolean }).inert) ||
      current.hasAttribute?.('hidden') ||
      (current as HTMLElement & { hidden?: boolean }).hidden === true ||
      current.getAttribute?.('aria-hidden') === 'true'
    ) {
      return true;
    }
    if (
      current.tagName?.toLowerCase?.() === 'fieldset' &&
      (current.hasAttribute?.('disabled') || Boolean((current as HTMLFieldSetElement).disabled))
    ) {
      return true;
    }
  }
  return false;
}

/** 优先定位可用的 `role="combobox"`，排除 hidden / disabled / inert 控件。 */
export function resolveRequestFocusTarget(field: HTMLElement): HTMLElement | null {
  const isDirectControl =
    typeof field.matches === 'function' &&
    field.matches('[role="combobox"],input,textarea,select,button');
  if (isDirectControl) {
    return isControlHiddenOrBlocked(field) ? null : field;
  }
  if (typeof field.querySelectorAll === 'function') {
    for (const selector of REQUEST_CONTROL_GROUPS) {
      const candidate = Array.from(field.querySelectorAll<HTMLElement>(selector)).find(
        node => !isControlHiddenOrBlocked(node),
      );
      if (candidate) return candidate;
    }
  } else if (typeof field.querySelector === 'function') {
    for (const selector of REQUEST_CONTROL_GROUPS) {
      const candidate = field.querySelector<HTMLElement>(selector);
      if (candidate && !isControlHiddenOrBlocked(candidate)) return candidate;
    }
  }
  if (isControlHiddenOrBlocked(field)) return null;
  if (typeof field.focus === 'function') return field;
  return null;
}

export function focusRequestField(path: string): boolean {
  const fields = Array.from(document.querySelectorAll<HTMLElement>('[data-request-path]'));
  const match = requestFieldMatch(path, fields.map(node => node.dataset.requestPath || ''));
  const field = fields.find(node => match !== undefined && node.dataset.requestPath === match);
  if (!field) return false;
  field.closest?.('details')?.setAttribute('open', '');
  const disclosure = field.closest?.<HTMLElement>('[data-slot="disclosure"][data-state="closed"]');
  disclosure?.querySelector<HTMLElement>('[data-slot="collapsible-trigger"]')?.click();
  const focusTarget = resolveRequestFocusTarget(field);
  if (!focusTarget) return false;
  focusTarget.focus();
  focusTarget.scrollIntoView?.({ block: 'center' });
  return true;
}

export function focusRequestFieldAfterOpen(path: string) {
  const timer = window.setTimeout(() => focusRequestField(path), 300);
  return () => window.clearTimeout(timer);
}
