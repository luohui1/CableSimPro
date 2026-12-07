export function missingInputDestination(
  field: string,
  calculation: string,
  currentInput?: string,
) {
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
  if (!isParameter && domain) {
    let target: unknown = domain;
    for (let index = 0; index < wanted.length; index++) {
      const part = wanted[index];
      if (Array.isArray(target)) {
        if (!/^(0|[1-9]\d*)$/.test(part)) return undefined;
        const item = target[Number(part)] as
          | Record<string, unknown>
          | undefined;
        if (!item) return undefined;
        const identity = item.id ?? item.role ?? item.cable;
        if (typeof identity === "string") wanted[index] = identity;
        target = item;
      } else
        target =
          target && typeof target === "object"
            ? (target as Record<string, unknown>)[part]
            : undefined;
    }
  }
  if (!wanted.length) return undefined;
  const partsOf = (path: string) =>
    normalizeErrorTokens(pointerParts(path)).parts;
  const matches = available
    .map((path) => ({ path, parts: partsOf(path) }))
    .filter(
      (item) =>
        item.parts.length &&
        item.parts.every((part, index) => part === wanted[index]),
    );
  const exact = matches.find((item) => item.parts.length === wanted.length);
  if (exact) return exact.path;
  // A parameter-group error may focus its first actual child, without parsing prose.
  return available.find((path) => {
    const parts = partsOf(path);
    return (
      parts.length > wanted.length &&
      wanted.every((part, index) => part === parts[index])
    );
  });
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

export function focusPreflightField(path: string, domain?: unknown) {
  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent("cablesim:focus-field", { detail: { path } }),
    );
  }
  const selector =
    'input,select,textarea,button,[role="combobox"],[tabindex="0"]';
  const focus = () => {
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
    const openedAccordion = expandFieldAncestors(node);
    const applyFocus = () => {
      const input = node.matches(selector)
        ? node
        : node.querySelector<HTMLElement>(selector);
      if (!input) return false;
      input.focus();
      input.scrollIntoView?.({ block: "center" });
      return document.activeElement === input;
    };
    if (openedAccordion) {
      requestAnimationFrame(() => {
        applyFocus();
      });
      return false;
    }
    return applyFocus();
  };
  if (focus()) return;
  const started = Date.now();
  const timer = window.setInterval(() => {
    if (focus() || Date.now() - started > 4000) {
      window.clearInterval(timer);
    }
  }, 50);
}
