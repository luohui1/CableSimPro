export function missingInputDestination(
  field: string,
  calculation: string,
  currentInput?: string,
) {
  if (/(?:\/sections\/[^/]+\/medium\/|\/criteria\/|\/circuits\/[^/]+\/system\/voltage(?:$|\/))/.test(field))
    return { module: "conditions", tab: "inputs", label: "工况输入" };
  if (/(?:\/sections\/|sections\.|\/placements\/|placements\.)/.test(field))
    return { module: "section", tab: "coordinates", label: "敷设坐标与尺寸" };
  if (
    /(?:\/load_cases\/|load_cases\.|materials[/.][^\s]*soil|soil[^\n]*(?:rho|resistiv)|土壤[^\n]*热阻)/i.test(
      field,
    )
  )
    return { module: "conditions", tab: "inputs", label: "工况输入" };
  if (/(?:\/cable_types\/|cable_types\.|\/materials\/|materials\.)/.test(field))
    return { module: "cable", tab: "layers", label: "电缆分层参数" };
  if (field.includes("INPUT_INVALID") && currentInput) {
    if (currentInput === "conditions")
      return { module: "conditions", tab: "inputs", label: "工况输入" };
    if (currentInput === "section")
      return { module: "section", tab: "coordinates", label: "敷设坐标与尺寸" };
    if (currentInput === "cable")
      return { module: "cable", tab: "layers", label: "电缆分层参数" };
  }
  return {
    module: calculation,
    tab: calculation === "selection" ? "settings" : "parameters",
    label: calculation === "selection" ? "问询条件" : "方法参数",
  };
}

export function pointerParts(path: string): string[] {
  if (!path.startsWith('/') || /~(?:[^01]|$)/.test(path)) return [];
  return path.slice(1).split('/').map(part => part.replace(/~1/g, '/').replace(/~0/g, '~'));
}

export const appendFieldPath = (path: string, part: string | number) => path + '/' + String(part).replace(/~/g, '~0').replace(/\//g, '~1');

function normalizeErrorTokens(rawParts: string[]): {
  parts: string[];
  isParameter: boolean;
} {
  const parts = [...rawParts];
  if (parts[0] === "parameters") {
    parts.shift();
    return { parts, isParameter: true };
  }
  if (
    parts[0] === "modules" &&
    parts.length >= 3 &&
    parts[2] === "parameters"
  ) {
    return { parts: parts.slice(3), isParameter: true };
  }
  if (
    parts[0] === "crosschecks" &&
    parts.length >= 3 &&
    parts[2] === "parameters"
  ) {
    return { parts: parts.slice(3), isParameter: true };
  }
  if (parts[0] === "method_input") {
    parts.shift();
  }
  return { parts, isParameter: false };
}

export function matchingFieldPath(
  errorPath: string,
  available: string[],
  domain?: unknown,
): string | undefined {
  const { parts: wanted, isParameter } = normalizeErrorTokens(
    pointerParts(errorPath),
  );
  if (!wanted.length) return undefined;
  const acceptableTokens = wanted.map((part) => new Set<string>([part]));
  if (!isParameter && domain) {
    let target: unknown = domain;
    for (let index = 0; index < wanted.length; index++) {
      const part = wanted[index];
      if (Array.isArray(target)) {
        let itemIndex = -1;
        if (/^(0|[1-9]\d*)$/.test(part)) {
          const parsed = Number(part);
          if (parsed < target.length) itemIndex = parsed;
        }
        if (itemIndex === -1) {
          itemIndex = target.findIndex((entry) => {
            if (!entry || typeof entry !== "object") return false;
            const rec = entry as Record<string, unknown>;
            const identity = rec.id ?? rec.role ?? rec.cable;
            return typeof identity === "string" && identity === part;
          });
        }
        if (itemIndex === -1) return undefined;
        const item = target[itemIndex];
        acceptableTokens[index].add(String(itemIndex));
        if (item && typeof item === "object") {
          const rec = item as Record<string, unknown>;
          const identity = rec.id ?? rec.role ?? rec.cable;
          if (typeof identity === "string" && identity) {
            acceptableTokens[index].add(identity);
          }
        }
        target = item;
      } else {
        target =
          target && typeof target === "object"
            ? (target as Record<string, unknown>)[part]
            : undefined;
      }
    }
  }
  const partsOf = (path: string) =>
    normalizeErrorTokens(pointerParts(path)).parts;
  const parsedAvailable = available.map((path) => ({
    path,
    parts: partsOf(path),
  }));
  const exactLiteral = parsedAvailable.find(
    (item) =>
      item.parts.length === wanted.length &&
      item.parts.every((part, index) => part === wanted[index]),
  );
  if (exactLiteral) return exactLiteral.path;
  const exactResolved = parsedAvailable.find(
    (item) =>
      item.parts.length === acceptableTokens.length &&
      item.parts.every((part, index) => acceptableTokens[index].has(part)),
  );
  if (exactResolved) return exactResolved.path;
  // A parameter-group error may focus its first actual child, without parsing prose.
  const childMatch = parsedAvailable.find(
    (item) =>
      item.parts.length > acceptableTokens.length &&
      acceptableTokens.every((set, index) => set.has(item.parts[index])),
  );
  return childMatch?.path;
}

export function expandFieldAncestors(node: HTMLElement | null): boolean {
  let openedAccordion = false;
  for (
    let parent: HTMLElement | null = node;
    parent;
    parent = parent.parentElement
  ) {
    if (parent.tagName === "DETAILS" && !parent.hasAttribute("open")) {
      parent.setAttribute("open", "");
    }
    if (
      parent.dataset?.slot === "accordion-item" &&
      parent.dataset?.state === "closed"
    ) {
      const trigger = parent.querySelector<HTMLElement>(
        '[data-slot="accordion-trigger"]',
      );
      if (trigger) {
        trigger.click();
        openedAccordion = true;
      }
    }
  }
  return openedAccordion;
}

let activeFocusCleanup: (() => void) | null = null;

export function cancelPreflightFieldFocus(): void {
  activeFocusCleanup?.();
  activeFocusCleanup = null;
}

export type FocusPreflightOptions = {
  onFocused?: () => void;
  onGiveUp?: () => void;
};

function isPreflightControlBlocked(node: HTMLElement): boolean {
  const tag = node.tagName?.toLowerCase?.();
  if (tag === "input") {
    const type = (
      node.getAttribute?.("type") ??
      (node as HTMLInputElement).type ??
      ""
    ).toLowerCase();
    if (type === "hidden") return true;
  }
  if (
    node.hasAttribute?.("hidden") ||
    (node as HTMLElement & { hidden?: boolean }).hidden === true ||
    node.hasAttribute?.("disabled") ||
    (node as HTMLButtonElement).disabled === true ||
    node.getAttribute?.("aria-disabled") === "true" ||
    node.getAttribute?.("aria-hidden") === "true"
  ) {
    return true;
  }
  for (
    let ancestor: HTMLElement | null = node;
    ancestor;
    ancestor = ancestor.parentElement ?? null
  ) {
    if (
      ancestor.hasAttribute?.("inert") ||
      Boolean((ancestor as HTMLElement & { inert?: boolean }).inert) ||
      ancestor.hasAttribute?.("hidden") ||
      (ancestor as HTMLElement & { hidden?: boolean }).hidden === true ||
      ancestor.getAttribute?.("aria-hidden") === "true"
    ) {
      return true;
    }
    if (
      ancestor.tagName?.toLowerCase?.() === "fieldset" &&
      (ancestor.hasAttribute?.("disabled") ||
        Boolean((ancestor as HTMLFieldSetElement).disabled))
    ) {
      return true;
    }
  }
  return false;
}

export function focusPreflightField(
  path: string,
  domain?: unknown,
  options?: FocusPreflightOptions,
): () => void {
  cancelPreflightFieldFocus();
  const requestEditor = () => {
    if (
      typeof window !== "undefined" &&
      typeof window.dispatchEvent === "function" &&
      typeof CustomEvent === "function"
    ) {
      window.dispatchEvent(new CustomEvent("cablesim:focus-field", { detail: { path, domain } }));
    }
  };
  requestEditor();
  const controlGroups = [
    '[role="combobox"]',
    'input,select,textarea',
    'button,[tabindex="0"]',
  ] as const;
  let cancelled = false;
  let settled = false;
  let rafId: number | undefined;
  let timer: number | undefined;

  const stop = () => {
    cancelled = true;
    if (timer !== undefined && typeof window !== "undefined") {
      window.clearInterval(timer);
      timer = undefined;
    }
    if (
      rafId !== undefined &&
      typeof window !== "undefined" &&
      typeof window.cancelAnimationFrame === "function"
    ) {
      window.cancelAnimationFrame(rafId);
      rafId = undefined;
    }
    if (activeFocusCleanup === stop) {
      activeFocusCleanup = null;
    }
  };

  const finishFocused = () => {
    if (settled) return;
    settled = true;
    stop();
    options?.onFocused?.();
  };

  const finishGiveUp = () => {
    if (settled) return;
    settled = true;
    stop();
    options?.onGiveUp?.();
  };

  const findTarget = (node: HTMLElement): HTMLElement | null => {
    const isDirect =
      typeof node.matches === "function" &&
      node.matches('input,select,textarea,button,[role="combobox"],[tabindex="0"]');
    if (isDirect && node.getAttribute?.("role") !== "gridcell") {
      return isPreflightControlBlocked(node) ? null : node;
    }
    if (typeof node.querySelectorAll === "function") {
      for (const group of controlGroups) {
        const hit = Array.from(node.querySelectorAll<HTMLElement>(group)).find(
          (candidate) => !isPreflightControlBlocked(candidate),
        );
        if (hit) return hit;
      }
      return null;
    }
    for (const group of controlGroups) {
      const hit = node.querySelector<HTMLElement>(group);
      if (hit && !isPreflightControlBlocked(hit)) return hit;
    }
    return null;
  };

  const focus = () => {
    if (
      cancelled ||
      typeof document === "undefined" ||
      typeof document.querySelector !== "function" ||
      typeof document.querySelectorAll !== "function"
    ) {
      return false;
    }
    if (document.querySelector('[role="dialog"] [data-preflight-dialog="true"]'))
      return false;
    const nodes = Array.from(
      document.querySelectorAll<HTMLElement>("[data-field-path]"),
    );
    const matched = matchingFieldPath(
      path,
      nodes.map((node) => node.dataset.fieldPath || ""),
      domain,
    );
    const node = nodes.find(
      (item) => matched !== undefined && item.dataset.fieldPath === matched,
    );
    if (!node) return false;
    for (
      let ancestor: HTMLElement | null = node;
      ancestor;
      ancestor = ancestor.parentElement
    ) {
      if (
        ancestor.hasAttribute?.("inert") ||
        Boolean((ancestor as HTMLElement & { inert?: boolean }).inert)
      ) {
        return false;
      }
    }
    const openedAccordion = expandFieldAncestors(node);
    const applyFocus = () => {
      if (cancelled) return false;
      const input = findTarget(node);
      if (!input) return false;
      input.focus();
      input.scrollIntoView?.({ block: "center" });
      return document.activeElement === input;
    };
    if (openedAccordion && typeof requestAnimationFrame === "function") {
      rafId = requestAnimationFrame(() => {
        if (applyFocus()) finishFocused();
      });
      return false;
    }
    return applyFocus();
  };

  activeFocusCleanup = stop;
  if (focus()) {
    finishFocused();
    return () => undefined;
  }
  if (typeof window === "undefined") {
    finishGiveUp();
    return () => undefined;
  }
  const started = Date.now();
  timer = window.setInterval(() => {
    try {
      if (cancelled) {
        stop();
      } else if (focus()) {
        finishFocused();
      } else if (Date.now() - started > 4000) {
        finishGiveUp();
      } else {
        // The first request may open a section whose grid is still lazy-loading.
        requestEditor();
      }
    } catch {
      finishGiveUp();
    }
  }, 50);
  return stop;
}
