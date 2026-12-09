import { Fragment, useMemo, useState, type ReactNode } from "react";
import { getCoreRowModel, useReactTable, type ColumnDef } from '@tanstack/react-table';
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from './ui/table';
import { Button } from './ui/button';
import { Icon } from "./icon";
import { Badge } from "./ui/badge";
import { cn } from "@/lib/cn";
import { displayText, displayUnit } from "@/lib/display-names";
import { Input } from "./ui/input";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "./ui/dropdown-menu";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "./ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover";

export type Column<T> = {
  id: string;
  label: string;
  unit?: string;
  numeric?: boolean;
  wrap?: boolean;
  render: (row: T) => ReactNode;
  facetValue?: (row: T) => string;
  sortValue?: (row: T) => string | number;
};
export type RowGroup<T> = {
  id: string;
  label: string;
  rows: T[];
  defaultCollapsed?: boolean;
};

export function DataTable<T extends { id: string }>({
  label,
  columns,
  groups,
  selectedId,
  onSelect,
  onActivate,
  rowLabel,
  density = "compact",
  loading,
  error,
  showGroups = true,
  rowClassName,
  historical = false,
  listing = false,
  listingSearch = true,
  searchValue,
}: {
  label: string;
  columns: Column<T>[];
  groups: RowGroup<T>[];
  selectedId?: string;
  onSelect?: (row: T) => void;
  onActivate?: (row: T) => void;
  rowLabel: (row: T) => string;
  density?: "compact" | "standard";
  loading?: boolean;
  error?: string;
  showGroups?: boolean;
  rowClassName?: (row: T) => string | undefined;
  historical?: boolean;
  listing?: boolean;
  listingSearch?: boolean;
  searchValue?: (row: T) => string;
}) {
  const data = useMemo(() => groups.flatMap(group => group.rows), [groups]);
  const [search, setSearch] = useState("");
  const [facet, setFacet] = useState<Record<string, string[]>>({});
  const [sort, setSort] = useState<{ id: string; descending: boolean }>();
  const [hiddenColumns, setHiddenColumns] = useState<Set<string>>(() => new Set());
  const [page, setPage] = useState(0);
  const facets = columns.filter(column => column.facetValue);
  const facetValues = new Map(facets.map(column => [column.id, [...new Set(data.map(row => column.facetValue!(row)).filter(Boolean))]]));
  const filteredGroups = groups.map(group => ({
    ...group,
    rows: group.rows.filter(row => (!search.trim() || (searchValue?.(row) || rowLabel(row)).toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()))
      && facets.every(column => !facet[column.id]?.length || facet[column.id].includes(column.facetValue?.(row) || ""))),
  }));
  if (sort) {
    const column = columns.find(item => item.id === sort.id);
    if (column?.sortValue) filteredGroups.forEach(group => group.rows.sort((left, right) => {
      const a = column.sortValue!(left), b = column.sortValue!(right);
      const order = typeof a === "number" && typeof b === "number" ? a - b : String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: "base" });
      return sort.descending ? -order : order;
    }));
  }
  const filteredCount = filteredGroups.reduce((sum, group) => sum + group.rows.length, 0);
  const pageSize = 12;
  const pageCount = Math.max(1, Math.ceil(filteredCount / pageSize));
  const currentPage = Math.min(page, pageCount - 1);
  const start = currentPage * pageSize;
  let position = 0;
  const pagedGroups = listing ? filteredGroups.map(group => ({
    ...group,
    rows: group.rows.filter(() => {
      const visible = position >= start && position < start + pageSize;
      position++;
      return visible;
    }),
  })).filter(group => group.rows.length) : groups;
  const shownColumns = columns.filter(column => !hiddenColumns.has(column.id));
  const tableColumns = useMemo<ColumnDef<T>[]>(() => columns.map(column => ({
    id: column.id,
    cell: ({ row }) => { const value = column.render(row.original); return typeof value === 'string' ? displayText(value) : value; },
  })), [columns]);
  const table = useReactTable({ data, columns: tableColumns, getCoreRowModel: getCoreRowModel() });
  const tableRows = new Map(table.getRowModel().rows.map(row => [row.original, row]));
  const [collapsed, setCollapsed] = useState(
    () =>
      new Set(
        groups
          .filter((group) => group.defaultCollapsed)
          .map((group) => group.id),
      ),
  );
  const visible = pagedGroups.flatMap((group) =>
    collapsed.has(group.id) ? [] : group.rows,
  );
  function selectNeighbor(id: string, direction: number) {
    const index = visible.findIndex((row) => row.id === id);
    const next =
      visible[Math.max(0, Math.min(visible.length - 1, index + direction))];
    if (next) {
      onSelect?.(next);
      document.getElementById(`row-${label}-${next.id}`)?.focus();
    }
  }
  return (
    <div className={cn("wb-listing", listing && "wb-listing-enabled")}>
      {listing && <div className="wb-listing-toolbar">
        {listingSearch && <Input type="search" aria-label={`搜索${label}`} value={search} onChange={event => { setSearch(event.target.value); setPage(0); }} placeholder="搜索名称、工程、型号…" />}
        {facets.map(column => {
          const selected = facet[column.id] || [];
          return <Popover key={column.id}>
            <PopoverTrigger asChild><Button type="button" size="compact" variant="outline" aria-label={`按${column.label}筛选`}>{column.label}{selected.length > 0 && <Badge variant="secondary">{selected.length}</Badge>}</Button></PopoverTrigger>
            <PopoverContent align="start" className="wb-facet-popover">
              <Command><CommandInput placeholder={`查找${column.label}…`} /><CommandList><CommandEmpty>没有匹配项</CommandEmpty><CommandGroup heading={column.label}>
                {facetValues.get(column.id)?.map(value => <CommandItem key={value} value={value} onSelect={() => { setFacet(previous => { const values = previous[column.id] || []; return { ...previous, [column.id]: values.includes(value) ? values.filter(item => item !== value) : [...values, value] }; }); setPage(0); }}>
                  <span className="wb-facet-check" data-selected={selected.includes(value) || undefined}>{selected.includes(value) ? "✓" : ""}</span>{value}
                </CommandItem>)}
              </CommandGroup></CommandList></Command>
              {selected.length > 0 && <Button variant="ghost" size="compact" className="wb-facet-clear" onClick={() => { setFacet(previous => ({ ...previous, [column.id]: [] })); setPage(0); }}>清除筛选</Button>}
            </PopoverContent>
          </Popover>
        })}
        <DropdownMenu>
          <DropdownMenuTrigger asChild><Button type="button" size="compact" variant="outline"><Icon name="action/visible" /> 显示列</Button></DropdownMenuTrigger>
          <DropdownMenuContent align="end"><DropdownMenuLabel>表格列</DropdownMenuLabel><DropdownMenuSeparator />
            {columns.map((column, index) => <DropdownMenuCheckboxItem key={column.id} checked={!hiddenColumns.has(column.id)} disabled={index === 0 || !hiddenColumns.has(column.id) && shownColumns.length === 1}
              onCheckedChange={checked => setHiddenColumns(previous => { const next = new Set(previous); checked ? next.delete(column.id) : next.add(column.id); return next; })}>{column.label}</DropdownMenuCheckboxItem>)}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>}
      <div className="table-scroll">
      <Table
        className={cn("data-table", `density-${density}`, historical && 'table-history')}
        aria-label={label}
        aria-busy={loading || undefined}
      >
        <TableHeader>
          <TableRow>
            {shownColumns.map((column) => (
              <TableHead
                key={column.id}
                scope="col"
                className={column.numeric ? "numeric" : undefined}
              >
                {column.sortValue && listing ? <Button type="button" size="compact" variant="ghost" className="wb-sort-button" aria-label={`按${column.label}排序`} aria-sort={sort?.id === column.id ? sort.descending ? "descending" : "ascending" : "none"} onClick={() => setSort(previous => ({ id: column.id, descending: previous?.id === column.id ? !previous.descending : false }))}>{displayText(column.label)} <Icon name={sort?.id === column.id ? sort.descending ? "action/chevron-down" : "action/chevron-up" : "action/chevrons-up-down"} /></Button> : displayText(column.label)}
                {column.unit && <span className="unit"> / {displayUnit(column.unit)}</span>}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {loading ? (
            <TableRow>
              <TableCell colSpan={shownColumns.length}>正在加载…</TableCell>
            </TableRow>
          ) : error ? (
            <TableRow>
              <TableCell colSpan={shownColumns.length} className="field-error" role="alert">
                {error}
              </TableCell>
            </TableRow>
          ) : !pagedGroups.some((group) => group.rows.length) ? (
            <TableRow>
              <TableCell colSpan={shownColumns.length} className="muted">
                        {search || Object.values(facet).some(values => values.length) ? <span>没有匹配的记录 <Button size="compact" variant="ghost" onClick={() => { setSearch(""); setFacet({}); }}>清除筛选</Button></span> : "暂无记录"}
              </TableCell>
            </TableRow>
          ) : (
            pagedGroups.map((group) => (
              <Fragment key={group.id}>
                {showGroups && (
                  <TableRow className="group-row">
                    <TableHead colSpan={shownColumns.length} scope="rowgroup">
                      <Button
                        type="button"
                        variant="ghost"
                        size="compact"
                        aria-label={`${collapsed.has(group.id) ? "展开" : "收起"}${group.label}`}
                        aria-expanded={!collapsed.has(group.id)}
                        onClick={() =>
                          setCollapsed((previous) => {
                            const next = new Set(previous);
                            if (next.has(group.id)) next.delete(group.id);
                            else next.add(group.id);
                            return next;
                          })
                        }
                      >
                        <Icon
                          name={
                            collapsed.has(group.id)
                              ? "action/chevron-right"
                              : "action/chevron-down"
                          }
                        />
                        <strong>{displayText(group.label)}</strong>
                      <span className="muted">·</span><Badge variant="secondary">{group.rows.length} 项</Badge>
                      </Button>
                    </TableHead>
                  </TableRow>
                )}
                {!collapsed.has(group.id) &&
                  group.rows.map((row) => (
                    <TableRow
                      key={row.id}
                      id={`row-${label}-${row.id}`}
                      className={cn("data-row", rowClassName?.(row))}
                      data-selected={selectedId === row.id || undefined}
                      aria-label={rowLabel(row)}
                      aria-selected={
                        onSelect ? selectedId === row.id : undefined
                      }
                      tabIndex={onSelect || onActivate ? 0 : undefined}
                      onClick={(event) => {
                        // 行内控件处理自己的操作，不能再触发行的选择或打开动作。
                        if (event.target instanceof Element && event.target.closest("a,button,input,select,textarea,label,[role=combobox]")) return;
                        if (onActivate) onActivate(row);
                        else if (onSelect) onSelect(row);
                        // 没有选中动作的表格：点行的空白处等于点这一行的第一个链接。
                        else event.currentTarget.querySelector<HTMLAnchorElement>("a[href]")?.click();
                      }}
                      onKeyDown={(event) => {
                        if (!onSelect && !onActivate) return;
                        if (event.target !== event.currentTarget) return;
                        if (["Enter", " "].includes(event.key)) {
                          event.preventDefault();
                          if (onActivate) onActivate(row); else onSelect?.(row);
                        }
                        if (["ArrowDown", "ArrowUp"].includes(event.key)) {
                          event.preventDefault();
                          selectNeighbor(
                            row.id,
                            event.key === "ArrowDown" ? 1 : -1,
                          );
                        }
                      }}
                    >
                      {shownColumns.map(column => (
                        <TableCell
                          key={column.id}
                          className={cn(
                            column.numeric && "numeric",
                            column.wrap && "cell-wrap",
                          )}
                        >
                          {(() => {
                            const cell = tableRows.get(row)?.getVisibleCells().find(item => item.column.id === column.id), render = cell?.column.columnDef.cell;
                            // These are render callbacks, not component types. Calling the
                            // callback preserves the returned controls across parent updates.
                            return cell && typeof render === 'function' ? render(cell.getContext()) : null;
                          })()}
                        </TableCell>
                      ))}
                    </TableRow>
                  ))}
              </Fragment>
            ))
          )}
        </TableBody>
      </Table>
      </div>
      {listing && <div className="wb-listing-pagination">
        <span>显示 {filteredCount === 0 ? 0 : start + 1}–{Math.min(start + pageSize, filteredCount)} 项，共 {filteredCount} 项</span>
        <div><Button type="button" size="compact" variant="outline" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>上一页</Button>
        <Button type="button" size="compact" variant="outline" disabled={currentPage + 1 >= pageCount} onClick={() => setPage(currentPage + 1)}>下一页</Button></div>
      </div>}
    </div>
  );
}
