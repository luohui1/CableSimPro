import { useCallback, useEffect, useMemo, useRef, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import {
  AllCommunityModule,
  ModuleRegistry,
  themeQuartz,
  type CellKeyDownEvent,
  type ColDef,
  type FullWidthCellKeyDownEvent,
  type GridApi,
  type GridReadyEvent,
  type ICellRendererParams,
  type IHeaderParams,
  type ProcessRowParams,
  type RowClassParams,
  type RowClickedEvent,
} from 'ag-grid-community';
import { AgGridReact } from 'ag-grid-react';
import { cn } from '@/lib/cn';
import { displayText, displayUnit } from '@/lib/display-names';
import {
  COMPACT_GRID_HEADER_HEIGHT,
  COMPACT_GRID_ROW_HEIGHT,
  gridRowDomId,
  isInteractiveControlTarget,
  isStandaloneCheckboxColumn,
  resolveGridFilterKind,
  shouldActivateGridRowOnKey,
  shouldSuppressGridCellKeyboardEvent,
} from '@/lib/grid-interaction';
import './engineering-grid.css';

ModuleRegistry.registerModules([AllCommunityModule]);

const engineeringGridTheme = themeQuartz.withParams({
  backgroundColor: 'var(--panel)',
  foregroundColor: 'var(--text)',
  textColor: 'var(--text)',
  subtleTextColor: 'var(--text-secondary)',
  headerBackgroundColor: 'var(--fill)',
  headerTextColor: 'var(--text-secondary)',
  chromeBackgroundColor: 'var(--fill)',
  borderColor: 'var(--line)',
  rowBorder: true,
  columnBorder: false,
  wrapperBorder: true,
  wrapperBorderRadius: 'var(--radius-input)',
  borderRadius: 'var(--radius-input)',
  rowHoverColor: 'var(--hover)',
  selectedRowBackgroundColor: 'var(--fill)',
  fontFamily: 'var(--font-ui)',
  fontSize: 'var(--text-note)',
  headerFontSize: 'var(--text-caption)',
  headerFontWeight: 600,
  rowHeight: COMPACT_GRID_ROW_HEIGHT,
  headerHeight: COMPACT_GRID_HEADER_HEIGHT,
  cellHorizontalPadding: 8,
});

const LOCALE_ZH: Record<string, string> = {
  filterOoo: '筛选…',
  equals: '等于',
  notEqual: '不等于',
  lessThan: '小于',
  greaterThan: '大于',
  lessThanOrEqual: '小于等于',
  greaterThanOrEqual: '大于等于',
  inRange: '区间',
  inRangeStart: '下限',
  inRangeEnd: '上限',
  contains: '包含',
  notContains: '不包含',
  startsWith: '开头为',
  endsWith: '结尾为',
  blank: '为空',
  notBlank: '非空',
  andCondition: '且',
  orCondition: '或',
  applyFilter: '应用',
  resetFilter: '重置',
  clearFilter: '清除',
  cancelFilter: '取消',
  noRowsToShow: '暂无记录',
  loadingOoo: '正在加载…',
  sortAscending: '升序排列',
  sortDescending: '降序排列',
  sortUnSort: '取消排序',
};

export type EngineeringColumn<T> = {
  id: string;
  label: string;
  unit?: string;
  numeric?: boolean;
  filterType?: 'text' | 'number';
  sortable?: boolean;
  filter?: boolean;
  resizable?: boolean;
  width?: number;
  minWidth?: number;
  maxWidth?: number;
  flex?: number;
  pinned?: 'left' | 'right';
  sortValue?: (row: T) => number | string | null | undefined;
  filterValue?: (row: T) => string | number | null | undefined;
  render: (row: T) => ReactNode;
};

function splitLabelUnit(rawLabel: string, explicitUnit?: string): { title: string; unit?: string } {
  if (explicitUnit !== undefined) {
    const cleanUnit = explicitUnit && explicitUnit !== '—' && explicitUnit !== '1' ? displayUnit(explicitUnit) : undefined;
    return { title: displayText(rawLabel), unit: cleanUnit };
  }
  const parts = rawLabel.split(' / ');
  if (parts.length === 2 && parts[1].trim()) {
    return { title: displayText(parts[0].trim()), unit: displayUnit(parts[1].trim()) };
  }
  return { title: displayText(rawLabel) };
}

function HeaderWithUnit(params: IHeaderParams & { title: string; unit?: string }) {
  return (
    <span className="engineering-grid-header-text">
      <span>{params.title}</span>
      {params.unit && <span className="engineering-grid-unit">({params.unit})</span>}
    </span>
  );
}

function compareNullable(
  a: number | string | null | undefined,
  b: number | string | null | undefined,
  isDescending?: boolean,
): number {
  const aMissing = a === null || a === undefined || a === '' || a === '—' || (typeof a === 'number' && !Number.isFinite(a));
  const bMissing = b === null || b === undefined || b === '' || b === '—' || (typeof b === 'number' && !Number.isFinite(b));
  if (aMissing && bMissing) return 0;
  if (aMissing) return isDescending ? -1 : 1;
  if (bMissing) return isDescending ? 1 : -1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a).localeCompare(String(b), 'zh-CN', { numeric: true });
}

type HandledKeyEvent = KeyboardEvent & { __engineeringRowHandled?: boolean };

export function EngineeringGrid<T extends { id: string }>({
  label,
  rows,
  columns,
  selectedId,
  onSelect,
  onActivate,
  rowLabel,
  historical = false,
  loading = false,
  className,
}: {
  label: string;
  rows: T[];
  columns: EngineeringColumn<T>[];
  selectedId?: string;
  onSelect?: (row: T) => void;
  onActivate?: (row: T) => void;
  rowLabel?: (row: T) => string;
  historical?: boolean;
  loading?: boolean;
  className?: string;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const gridApiRef = useRef<GridApi<T> | null>(null);

  const colDefs = useMemo<ColDef<T>[]>(() => {
    return columns.map((column) => {
      const { title, unit } = splitLabelUnit(column.label, column.unit);
      const sortable = column.sortable ?? true;
      const resizable = column.resizable ?? true;
      const filterKind = resolveGridFilterKind(column);
      return {
        colId: column.id,
        headerName: unit ? `${title} (${unit})` : title,
        headerClass: column.numeric ? 'ag-right-aligned-header engineering-grid-header-numeric' : undefined,
        headerComponentParams: {
          innerHeaderComponent: HeaderWithUnit,
          innerHeaderComponentParams: { title, unit },
        },
        cellClass: column.numeric ? 'ag-right-aligned-cell engineering-grid-numeric numeric' : undefined,
        sortable,
        resizable,
        filter: filterKind,
        width: column.width,
        minWidth: column.minWidth ?? (column.width ? Math.min(column.width, 64) : 84),
        maxWidth: column.maxWidth,
        pinned: column.pinned,
        flex: column.pinned || (column.width !== undefined && column.flex === undefined) ? undefined : (column.flex ?? 1),
        valueGetter: (params) => {
          if (!params.data) return null;
          if (column.sortValue) return column.sortValue(params.data);
          if (column.filterValue) return column.filterValue(params.data);
          const rendered = column.render(params.data);
          return typeof rendered === 'string' || typeof rendered === 'number' ? rendered : '';
        },
        filterValueGetter:
          filterKind === 'agTextColumnFilter'
            ? (params) => {
                if (!params.data) return '';
                if (column.filterValue) return String(column.filterValue(params.data) ?? '');
                if (column.sortValue) return String(column.sortValue(params.data) ?? '');
                const rendered = column.render(params.data);
                return typeof rendered === 'string' || typeof rendered === 'number' ? displayText(String(rendered)) : '';
              }
            : undefined,
        comparator: (valueA, valueB, _nodeA, _nodeB, isDescending) =>
          compareNullable(valueA as number | string | null, valueB as number | string | null, isDescending),
        cellRenderer: (params: ICellRendererParams<T>) => {
          if (!params.data) return null;
          const content = column.render(params.data);
          return typeof content === 'string' ? displayText(content) : content;
        },
        suppressKeyboardEvent: (params) => {
          const domEvent = params.event;
          const cellEl =
            domEvent.target instanceof Element ? domEvent.target.closest('.ag-cell') : null;
          const cellContainsCheckbox = Boolean(
            cellEl?.querySelector('input[type="checkbox"],[role="checkbox"]'),
          );
          return shouldSuppressGridCellKeyboardEvent({
            event: domEvent,
            editing: params.editing,
            colId: params.colDef.colId,
            cellContainsCheckbox,
          });
        },
      };
    });
  }, [columns]);

  const interactive = Boolean(onSelect || onActivate);

  const applyRowDomAttributes = useCallback(
    (rowEl: HTMLElement, data: T | undefined) => {
      if (!data) return;
      const nextId = gridRowDomId(label, data.id);
      if (rowEl.id !== nextId) rowEl.id = nextId;
      if (!rowEl.classList.contains('data-row')) rowEl.classList.add('data-row');
      const isSelected = Boolean(selectedId && selectedId === data.id);
      if (rowEl.classList.contains('is-selected') !== isSelected) {
        rowEl.classList.toggle('is-selected', isSelected);
      }
      if (rowEl.classList.contains('is-historical') !== historical) {
        rowEl.classList.toggle('is-historical', historical);
      }
      if (rowLabel) {
        const nextLabel = displayText(rowLabel(data));
        if (rowEl.getAttribute('aria-label') !== nextLabel) {
          rowEl.setAttribute('aria-label', nextLabel);
        }
      } else if (rowEl.hasAttribute('aria-label')) {
        rowEl.removeAttribute('aria-label');
      }
      if (onSelect) {
        const nextSelected = String(isSelected);
        if (rowEl.getAttribute('aria-selected') !== nextSelected) {
          rowEl.setAttribute('aria-selected', nextSelected);
        }
      } else if (rowEl.hasAttribute('aria-selected')) {
        rowEl.removeAttribute('aria-selected');
      }
    },
    [historical, label, onSelect, rowLabel, selectedId],
  );

  const syncMountedRows = useCallback(() => {
    const container = hostRef.current;
    if (!container) return;
    const byId = new Map(rows.map((r) => [r.id, r]));
    const rowNodes = container.querySelectorAll<HTMLElement>('.ag-row[row-id]');
    rowNodes.forEach((node) => {
      const rid = node.getAttribute('row-id');
      if (rid) applyRowDomAttributes(node, byId.get(rid));
    });
  }, [applyRowDomAttributes, rows]);

  useEffect(() => {
    gridApiRef.current?.setGridAriaProperty('label', label);
    syncMountedRows();
    const container = hostRef.current;
    if (!container) return;
    const observer = new MutationObserver(() => {
      syncMountedRows();
    });
    observer.observe(container, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['aria-selected', 'row-id'],
    });
    return () => observer.disconnect();
  }, [label, syncMountedRows]);

  function handleGridReady(event: GridReadyEvent<T>) {
    gridApiRef.current = event.api;
    event.api.setGridAriaProperty('label', label);
    syncMountedRows();
  }

  function handleProcessRowPostCreate(params: ProcessRowParams<T>) {
    applyRowDomAttributes(params.eRow, params.node.data);
  }

  function activateRow(row: T, rowEl: Element | null) {
    if (onActivate) {
      onActivate(row);
      return;
    }
    if (onSelect) {
      onSelect(row);
      return;
    }
    rowEl?.querySelector<HTMLAnchorElement>('a[href]')?.click();
  }

  function handleRowClicked(event: RowClickedEvent<T>) {
    const target = event.event?.target;
    if (isInteractiveControlTarget(target)) {
      return;
    }
    if (!event.data) return;
    const rowEl = target instanceof Element ? target.closest('.ag-row') : null;
    activateRow(event.data, rowEl);
  }

  function handleCellKeyDown(event: CellKeyDownEvent<T> | FullWidthCellKeyDownEvent<T>) {
    const domEvent = event.event as HandledKeyEvent | null | undefined;
    if (!domEvent || !event.data) return;
    const cellEl = domEvent.target instanceof Element ? domEvent.target.closest('.ag-cell') : null;
    const colId = 'colDef' in event ? event.colDef.colId : undefined;
    const cellContainsCheckbox =
      Boolean(cellEl?.querySelector('input[type="checkbox"],[role="checkbox"]')) &&
      isStandaloneCheckboxColumn(colId);
    if (!shouldActivateGridRowOnKey(domEvent, cellContainsCheckbox)) {
      return;
    }
    domEvent.preventDefault();
    domEvent.__engineeringRowHandled = true;
    activateRow(event.data, cellEl?.closest('.ag-row') ?? null);
  }

  function handleWrapperKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    const native = event.nativeEvent as HandledKeyEvent;
    if (native.__engineeringRowHandled) return;
    const target = event.target;
    if (!(target instanceof Element) || !target.matches('.ag-row[row-id]')) return;
    if (!shouldActivateGridRowOnKey(native, false)) return;
    const rid = target.getAttribute('row-id');
    const row = rid ? rows.find((item) => item.id === rid) : undefined;
    if (!row) return;
    event.preventDefault();
    native.__engineeringRowHandled = true;
    activateRow(row, target);
  }

  function rowClass(params: RowClassParams<T>) {
    const classes = ['data-row'];
    if (selectedId && params.data?.id === selectedId) classes.push('is-selected');
    if (historical) classes.push('is-historical');
    return classes.join(' ');
  }

  return (
    <div
      ref={hostRef}
      className={cn(
        'engineering-grid-wrap',
        className,
      )}
    >
      <div
        className={cn(
          'engineering-grid',
          interactive && 'is-interactive',
          historical && 'is-historical',
        )}
        onKeyDown={handleWrapperKeyDown}
      >
        <AgGridReact<T>
          theme={engineeringGridTheme}
          rowData={rows}
          columnDefs={colDefs}
          getRowId={(params) => params.data.id}
          getRowClass={rowClass}
          domLayout="autoHeight"
          loading={loading}
          localeText={LOCALE_ZH}
          suppressCellFocus={false}
          suppressMovableColumns={true}
          onGridReady={handleGridReady}
          onModelUpdated={syncMountedRows}
          processRowPostCreate={handleProcessRowPostCreate}
          onRowClicked={handleRowClicked}
          onCellKeyDown={handleCellKeyDown}
        />
      </div>
    </div>
  );
}
