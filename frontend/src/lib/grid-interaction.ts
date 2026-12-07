export const COMPACT_GRID_ROW_HEIGHT = 28;
export const COMPACT_GRID_HEADER_HEIGHT = 32;

export const INTERACTIVE_CELL_SELECTOR =
  'a,button,input,select,textarea,label,summary,[role="checkbox"],[role="combobox"],[role="button"],[role="switch"]';

export function gridRowDomId(gridLabel: string, rowId: string): string {
  return `row-${gridLabel}-${rowId}`;
}

export function resolveGridFilterKind(column: {
  numeric?: boolean;
  filter?: boolean;
  filterType?: 'text' | 'number';
  sortValue?: unknown;
}): false | 'agNumberColumnFilter' | 'agTextColumnFilter' {
  if ((column.filter ?? true) === false) return false;
  if (column.filterType === 'text') return 'agTextColumnFilter';
  if (column.filterType === 'number') return 'agNumberColumnFilter';
  return column.numeric && Boolean(column.sortValue)
    ? 'agNumberColumnFilter'
    : 'agTextColumnFilter';
}

export function isInteractiveControlTarget(target: unknown): boolean {
  if (!target || typeof target !== 'object') return false;
  const candidate = target as {
    closest?: (selector: string) => unknown;
    tagName?: string;
    getAttribute?: (name: string) => string | null;
  };
  if (typeof candidate.closest === 'function') {
    const matched = candidate.closest(INTERACTIVE_CELL_SELECTOR);
    if (!matched) return false;
    const cellBoundary = candidate.closest('.ag-cell, .ag-row') as {
      contains?: (other: unknown) => boolean;
    } | null;
    if (cellBoundary && typeof cellBoundary.contains === 'function') {
      return cellBoundary !== matched && cellBoundary.contains(matched);
    }
    return true;
  }
  const tag = (candidate.tagName || '').toLowerCase();
  if (['a', 'button', 'input', 'select', 'textarea', 'label', 'summary'].includes(tag)) {
    return true;
  }
  const role = typeof candidate.getAttribute === 'function' ? candidate.getAttribute('role') : null;
  return Boolean(role && ['checkbox', 'combobox', 'button', 'switch'].includes(role));
}

export function isStandaloneCheckboxColumn(colId?: string): boolean {
  return colId === 'compare' || colId === 'chosen';
}

/**
 * Decide whether a keydown event inside a grid cell/row should activate the row
 * (Enter or Space), while strictly avoiding checkboxes and inline controls' own keys.
 */
export function shouldActivateGridRowOnKey(
  event: {
    key: string;
    defaultPrevented?: boolean;
    altKey?: boolean;
    ctrlKey?: boolean;
    metaKey?: boolean;
    target?: unknown;
  },
  cellContainsStandaloneCheckbox = false,
): boolean {
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) {
    return false;
  }
  if (event.key !== 'Enter' && event.key !== ' ') {
    return false;
  }
  if (isInteractiveControlTarget(event.target)) {
    return false;
  }
  if (event.key === ' ' && cellContainsStandaloneCheckbox) {
    return false;
  }
  return true;
}

/**
 * AG Grid's keyboard pipeline (`processCellKeyboardEvent`) handles Space before dispatching
 * `cellKeyDown` and calls `event.preventDefault()` on focused plain cells. Returning `true`
 * from `colDef.suppressKeyboardEvent` intercepts Space/Enter on activatable plain cells before
 * AG Grid sets `defaultPrevented`, while leaving focused checkboxes and inline controls untouched.
 */
export function shouldSuppressGridCellKeyboardEvent(params: {
  event: {
    key: string;
    defaultPrevented?: boolean;
    altKey?: boolean;
    ctrlKey?: boolean;
    metaKey?: boolean;
    target?: unknown;
  };
  editing?: boolean;
  colId?: string;
  cellContainsCheckbox?: boolean;
}): boolean {
  if (params.editing) return false;
  const standaloneCheckbox =
    Boolean(params.cellContainsCheckbox) && isStandaloneCheckboxColumn(params.colId);
  return shouldActivateGridRowOnKey(params.event, standaloneCheckbox);
}
