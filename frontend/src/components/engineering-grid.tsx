import { useMemo, type ReactNode } from 'react';
import {
  AllCommunityModule,
  ModuleRegistry,
  themeQuartz,
  type ColDef,
  type ICellRendererParams,
  type IHeaderParams,
  type RowClassParams,
  type RowClickedEvent,
} from 'ag-grid-community';
import { AgGridReact } from 'ag-grid-react';
import { cn } from '@/lib/cn';
import { displayText, displayUnit } from '@/lib/display-names';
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
  rowHeight: 28,
  headerHeight: 32,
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
  sortable?: boolean;
  filter?: boolean;
  resizable?: boolean;
  width?: number;
  minWidth?: number;
  maxWidth?: number;
  flex?: number;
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

export function EngineeringGrid<T extends { id: string }>({
  label,
  rows,
  columns,
  selectedId,
  onSelect,
  onActivate,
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
  historical?: boolean;
  loading?: boolean;
  className?: string;
}) {
  const colDefs = useMemo<ColDef<T>[]>(() => {
    return columns.map((column) => {
      const { title, unit } = splitLabelUnit(column.label, column.unit);
      const sortable = column.sortable ?? true;
      const filterEnabled = column.filter ?? true;
      const resizable = column.resizable ?? true;
      const numericFilter = column.numeric && !!column.sortValue;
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
        filter: !filterEnabled ? false : numericFilter ? 'agNumberColumnFilter' : 'agTextColumnFilter',
        width: column.width,
        minWidth: column.minWidth ?? (column.width ? Math.min(column.width, 64) : 84),
        maxWidth: column.maxWidth,
        flex: column.width !== undefined && column.flex === undefined ? undefined : (column.flex ?? 1),
        valueGetter: (params) => {
          if (!params.data) return null;
          if (column.sortValue) return column.sortValue(params.data);
          if (column.filterValue) return column.filterValue(params.data);
          const rendered = column.render(params.data);
          return typeof rendered === 'string' || typeof rendered === 'number' ? rendered : '';
        },
        filterValueGetter: !numericFilter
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
      };
    });
  }, [columns]);

  const interactive = Boolean(onSelect || onActivate);

  function handleRowClicked(event: RowClickedEvent<T>) {
    const target = event.event?.target;
    if (
      target instanceof Element &&
      target.closest('a,button,input,select,textarea,label,details,summary,[role="checkbox"],[role="combobox"]')
    ) {
      return;
    }
    if (!event.data) return;
    if (onActivate) {
      onActivate(event.data);
      return;
    }
    if (onSelect) {
      onSelect(event.data);
      return;
    }
    const rowEl = target instanceof Element ? target.closest('.ag-row') : null;
    rowEl?.querySelector<HTMLAnchorElement>('a[href]')?.click();
  }

  function rowClass(params: RowClassParams<T>) {
    const classes = ['data-row'];
    if (selectedId && params.data?.id === selectedId) classes.push('is-selected');
    if (historical) classes.push('is-historical');
    return classes.join(' ');
  }

  return (
    <div
      className={cn(
        'engineering-grid-wrap',
        className,
      )}
      role="region"
      aria-label={label}
    >
      <div
        className={cn(
          'engineering-grid',
          interactive && 'is-interactive',
          historical && 'is-historical',
        )}
      >
        <AgGridReact<T>
          theme={engineeringGridTheme}
          rowData={rows}
          columnDefs={colDefs}
          getRowId={(params) => params.data.id}
          getRowClass={rowClass}
          domLayout="autoHeight"
          rowHeight={28}
          headerHeight={32}
          loading={loading}
          localeText={LOCALE_ZH}
          suppressCellFocus={false}
          suppressMovableColumns={true}
          onRowClicked={handleRowClicked}
        />
      </div>
    </div>
  );
}
