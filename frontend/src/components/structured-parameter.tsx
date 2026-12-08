import { Fragment, useEffect, useState, type ReactNode } from "react";
import { numeric, optionalRecord, text } from "@/api/client";
import { displayName } from "@/lib/display-names";
import { declaredUnit, expand, rowUnit, scalarColumns, toDisplay, toSi, type DisplayUnit } from "@/lib/contract-schema";
import { Button, IconButton } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import { Disclosure } from "./ui/disclosure";
import { Field, FieldDescription, FieldError, FieldLabel } from "./ui/field";
import { Input } from "./ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "./ui/input-group";
import { Select } from "./ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "./ui/table";
import { appendFieldPath } from '@/lib/missing-input';
import { declaredParameterDefaults, nullableParameter } from '@/lib/study-parameter-form';
import { Textarea } from './ui/textarea';
import './study-method-form.css';

type FieldSpec = Record<string, unknown>;
type Options = { value: string; label: string }[];
type ObjectEditor = (schema: unknown, values: Record<string, unknown>, path: string) => ReactNode;

/** Evidence remains intact and can be read/edited in full without a narrow cell. */
export function ParameterSource({ value, label, readOnly, onChange, error }: { value: unknown; label: string; readOnly: boolean; onChange: (value: string) => void; error?: string }) {
  const [opened, setOpened] = useState(false);
  useEffect(() => { if (error) setOpened(true); }, [error]);
  return (
    <Disclosure
      className="parameter-source"
      open={opened}
      onOpenChange={setOpened}
      title={value ? '已记录来源 · 查看或编辑' : '填写来源'}
    >
      <Field>
        <FieldLabel>{label}</FieldLabel>
        <Textarea
          aria-label={label}
          value={typeof value === 'string' ? value : ''}
          readOnly={readOnly}
          aria-invalid={!!error}
          onChange={event => onChange(event.target.value)}
        />
        {error && <FieldError className="field-error">{error}</FieldError>}
      </Field>
    </Disclosure>
  );
}

/** 一个数值单元：显示单位下编辑，失焦或回车时按 SI 写回；空值写回 undefined。 */
function NumberCell({ value, unit, label, readOnly, onCommit }: { value: unknown; unit: DisplayUnit | null; label: string; readOnly: boolean; onCommit: (value: number | undefined) => void }) {
  const shown = numeric(value) === null ? "" : String(toDisplay(Number(value), unit));
  const [draft, setDraft] = useState<string | null>(null);
  useEffect(() => { setDraft(null); }, [value, unit?.scale, unit?.offset]);
  const commit = () => {
    if (draft === null) return;
    const parsed = draft.trim() === "" ? undefined : Number(draft);
    if (parsed === undefined || Number.isFinite(parsed)) {
      setDraft(null);
      const next = parsed === undefined ? undefined : numeric(value) !== null && parsed === toDisplay(Number(value), unit) ? Number(value) : toSi(parsed, unit);
      if (!Object.is(next, value)) onCommit(next);
    }
  };
  return (
    <InputGroup className="cell-number">
      <InputGroupInput
        aria-label={label}
        inputMode="decimal"
        value={draft ?? shown}
        readOnly={readOnly}
        aria-invalid={draft !== null && draft.trim() !== "" && !Number.isFinite(Number(draft))}
        title={shown ? shown + (unit?.unit ? ' ' + unit.unit : '') : undefined}
        onFocus={event => event.currentTarget.select()}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); commit(); } }}
      />
      {unit?.unit && unit.unit !== "1" && (
        <InputGroupAddon align="inline-end" className="unit">{unit.unit}</InputGroupAddon>
      )}
    </InputGroup>
  );
}

/** 标量单元：数值、枚举（中文选项名）、开关、文本。 */
function ScalarCell({ field, value, unit, label, readOnly, onCommit }: { field: FieldSpec; value: unknown; unit: DisplayUnit | null; label: string; readOnly: boolean; onCommit: (value: unknown) => void }) {
  if (field.type === "number" || field.type === "integer") return <NumberCell value={value} unit={unit} label={label} readOnly={readOnly} onCommit={onCommit} />;
  if (Array.isArray(field.enum)) {
    const labels = optionalRecord(field["x-enum-labels"]);
    const nullable = nullableParameter(field);
    return (
      <Select
        label={label}
        hideLabel
        value={value === null && nullable ? '__none__' : value === undefined ? "" : String(value)}
        disabled={readOnly}
        onChange={(next) => onCommit(next === '__none__' && nullable ? null : next === "" ? undefined : next)}
        options={[
          { value: "", label: "请选择", group: label },
          ...(nullable ? [{ value: "__none__", label: "明确不指定", group: label }] : []),
          ...field.enum.map((item) => ({
            value: String(item),
            label: text(labels[String(item)]) || displayName(String(item)),
            group: label,
          })),
        ]}
      />
    );
  }
  if (field.type === "boolean") {
    return (
      <Checkbox
        aria-label={label}
        checked={value === true}
        disabled={readOnly}
        onCheckedChange={(checked) => onCommit(checked === true)}
      />
    );
  }
  return (
    <Input
      className="cell-text"
      aria-label={label}
      value={value === undefined ? "" : String(value)}
      readOnly={readOnly}
      onChange={(event) => onCommit(event.target.value === "" ? undefined : event.target.value)}
    />
  );
}

const titleOf = (key: string, field: FieldSpec) => text(field.title) || displayName(key);
const defaultsOf = (columns: [string, FieldSpec][]) => Object.fromEntries(columns.flatMap(([key, field]) => "default" in field && field.default !== null ? [[key, field.default]] : []));

/** Ordered coordinate pairs: each position remains explicit, including blanks. */
export function TupleListEditor({ field, root, value, readOnly, label, onChange, path }: { field: FieldSpec; root: unknown; value: unknown; readOnly: boolean; label: string; onChange: (value: unknown[]) => void; path: string }) {
  const item = expand(field.items, root), parts = Array.isArray(item.prefixItems) ? item.prefixItems : [], rows = Array.isArray(value) ? value : [];
  const unit = declaredUnit(item['x-unit']) || declaredUnit(field['x-unit']);
  return (
    <div className="parameter-object-list" data-field-path={path}>
      {rows.map((row, index) => (
        <div className="parameter-tuple" key={index}>
          {parts.map((_, position) => (
            <Field key={position} data-field-path={appendFieldPath(appendFieldPath(path, index), position)}>
              <FieldLabel>{label} {index + 1} · {position === 0 ? '水平坐标' : '竖向坐标'}</FieldLabel>
              <NumberCell
                value={Array.isArray(row) ? row[position] : undefined}
                unit={unit}
                label={`${label} ${index + 1} ${position === 0 ? '水平坐标' : '竖向坐标'}`}
                readOnly={readOnly}
                onCommit={next => onChange(rows.map((val, i) => i === index ? Array.from({ length: parts.length }, (_, j) => j === position ? next ?? null : Array.isArray(val) ? val[j] : null) : val))}
              />
            </Field>
          ))}
          {!readOnly && <IconButton size="compact" variant="ghost" icon="action/delete" label={`删除${label} ${index + 1}`} onClick={() => onChange(rows.filter((_, i) => i !== index))} />}
        </div>
      ))}
      {!readOnly && (
        <div className="source-line">
          <Button size="compact" onClick={() => onChange([...rows, parts.map(() => null)])}>添加坐标</Button>
          {value === undefined && <Button size="compact" onClick={() => onChange([])}>明确不设置取样点</Button>}
        </div>
      )}
    </div>
  );
}

/** 数值列表（如输出时刻、网格尺度）：每个值一个标签，回车追加，单位来自清单。 */
export function NumberListEditor({ field, value, readOnly, label, onChange, path }: { field: FieldSpec; value: unknown; readOnly: boolean; label: string; onChange: (value: number[]) => void; path?: string }) {
  const items = (Array.isArray(value) ? value : []).filter((item): item is number => typeof item === "number");
  const unit = declaredUnit(field["x-unit"]) || declaredUnit(optionalRecord(field.items)["x-unit"]);
  const [draft, setDraft] = useState("");
  const add = () => {
    const parsed = Number(draft);
    if (draft.trim() === "" || !Number.isFinite(parsed)) return;
    onChange([...items, toSi(parsed, unit)]);
    setDraft("");
  };
  return (
    <div className="number-list" role="group" aria-label={label} data-field-path={path}>
      {items.map((item, index) => (
        <span key={index} className="number-chip" data-field-path={path ? appendFieldPath(path, index) : undefined}>
          {String(toDisplay(item, unit))}
          {unit?.unit && unit.unit !== "1" && <span className="unit">{unit.unit}</span>}
          {!readOnly && (
            <Button
              type="button"
              size="compact"
              variant="ghost"
              aria-label={`删除 ${String(toDisplay(item, unit))}`}
              onClick={() => onChange(items.filter((_, position) => position !== index))}
            >
              ×
            </Button>
          )}
        </span>
      ))}
      {!readOnly && (
        <Input
          aria-label={`添加${label}`}
          inputMode="decimal"
          placeholder={"添加" + (unit?.unit && unit.unit !== "1" ? `（${unit.unit}）` : "")}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); add(); } }}
          onBlur={add}
        />
      )}
      {!items.length && readOnly && <span className="muted">—</span>}
    </div>
  );
}

/** 对象数组（如热边界条件）：一行一项，列为该项的标量字段；单位可随同行类型字段变化。 */
export function RowsEditor({ field, root, value, readOnly, label, onChange, path, renderObject }: { field: FieldSpec; root: unknown; value: unknown; readOnly: boolean; label: string; onChange: (value: Record<string, unknown>[]) => void; path?: string; renderObject?: ObjectEditor }) {
  const item = expand(field.items, root), columns = scalarColumns(item, root);
  const rows = (Array.isArray(value) ? value : []).map(optionalRecord);
  const nested = Object.values(optionalRecord(item.properties)).some(raw => ['array', 'object'].includes(text(expand(raw, root).type)));
  if (nested && renderObject) return (
    <div className="parameter-object-list" data-field-path={path}>
      {rows.map((row, index) => (
        <section key={index} className="parameter-object-item">
          <div className="parameter-object-heading">
            <h4>{label} · 第 {index + 1} 项</h4>
            {!readOnly && <IconButton size="compact" variant="ghost" icon="action/delete" label={`删除第 ${index + 1} 项`} onClick={() => onChange(rows.filter((_, position) => position !== index))} />}
          </div>
          {renderObject(item, row, appendFieldPath(path || '', index))}
        </section>
      ))}
      {!readOnly && <Button size="compact" onClick={() => onChange([...rows, declaredParameterDefaults(item, root)])}>添加一项</Button>}
    </div>
  );
  const set = (index: number, key: string, next: unknown) => onChange(rows.map((row, position) => position === index ? Object.fromEntries(Object.entries({ ...row, [key]: next }).filter(([, cell]) => cell !== undefined)) : row));
  return (
    <div className="structured-table" data-field-path={path}>
      <Table aria-label={label}>
        <TableHeader>
          <TableRow>
            {columns.map(([key, column]) => <TableHead key={key} scope="col">{titleOf(key, column)}</TableHead>)}
            {!readOnly && <TableHead aria-label="操作" />}
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row, index) => (
            <TableRow key={index} data-field-path={path ? appendFieldPath(path, index) : undefined}>
              {columns.map(([key, column]) => (
                <TableCell key={key} data-field-path={path ? appendFieldPath(appendFieldPath(path, index), key) : undefined}>
                  <ScalarCell field={column} value={row[key]} unit={rowUnit(column, row)} label={`${label} 第 ${index + 1} 行 ${titleOf(key, column)}`} readOnly={readOnly} onCommit={(next) => set(index, key, next)} />
                </TableCell>
              ))}
              {!readOnly && (
                <TableCell>
                  <IconButton variant="ghost" icon="action/delete" label={`删除第 ${index + 1} 行`} onClick={() => onChange(rows.filter((_, position) => position !== index))} />
                </TableCell>
              )}
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {!readOnly && <Button size="compact" variant="ghost" onClick={() => onChange([...rows, defaultsOf(columns)])}>添加一行</Button>}
    </div>
  );
}

/** 按模型对象分项（如逐材料热阻率、逐电缆损耗）：一个对象一行，只能从工程模型里已有的对象中添加。 */
export function KeyedMapEditor({ field, root, value, keys, readOnly, label, onChange, path, renderObject }: { field: FieldSpec; root: unknown; value: unknown; keys: Options; readOnly: boolean; label: string; onChange: (value: Record<string, unknown>) => void; path?: string; renderObject?: ObjectEditor }) {
  const [newKey, setNewKey] = useState('');
  const item = expand(field.additionalProperties, root);
  const scalar = ["number", "integer", "string", "boolean"].includes(text(item.type));
  const allColumns: [string, FieldSpec][] = scalar ? [["", { ...item, 'x-unit': item['x-unit'] || field['x-unit'], title: item.title || "值" }]] : scalarColumns(item, root);
  const sources = allColumns.filter(([key, spec]) => key === 'source' || spec['x-group'] === 'evidence');
  const columns = allColumns.filter(column => !sources.includes(column));
  const map = optionalRecord(value), present = Object.keys(map);
  const nested = !scalar && Object.values(optionalRecord(item.properties)).some(raw => ['array', 'object'].includes(text(expand(raw, root).type)));
  const nameOf = (key: string) => keys.find((option) => option.value === key)?.label || key;
  const set = (key: string, column: string, next: unknown) => onChange({ ...map, [key]: scalar ? next : Object.fromEntries(Object.entries({ ...optionalRecord(map[key]), [column]: next }).filter(([, cell]) => cell !== undefined)) });
  const available = keys.filter((option) => !present.includes(option.value));
  const add = (key: string) => { if (key && !present.includes(key)) { onChange({ ...map, [key]: scalar ? undefined : declaredParameterDefaults(item, root) }); setNewKey(''); } };
  const remove = (key: string) => onChange(Object.fromEntries(Object.entries(map).filter(([entry]) => entry !== key)));
  return (
    <div className="structured-table" data-field-path={path}>
      {nested && renderObject ? (
        <div className="parameter-object-list">
          {present.map(key => (
            <section key={key} className="parameter-object-item">
              <div className="parameter-object-heading">
                <h4>{nameOf(key)}</h4>
                {!readOnly && <IconButton size="compact" variant="ghost" icon="action/delete" label={`删除 ${nameOf(key)}`} onClick={() => remove(key)} />}
              </div>
              {renderObject(item, optionalRecord(map[key]), appendFieldPath(path || '', key))}
            </section>
          ))}
        </div>
      ) : (
        <Table aria-label={label}>
          <TableHeader>
            <TableRow>
              <TableHead scope="col">对象</TableHead>
              {columns.map(([key, column]) => <TableHead key={key || "value"} scope="col">{titleOf(key, column)}</TableHead>)}
              {!readOnly && <TableHead aria-label="操作" />}
            </TableRow>
          </TableHeader>
          <TableBody>
            {present.map((key) => (
              <Fragment key={key}>
                <TableRow data-field-path={path ? appendFieldPath(path, key) : undefined}>
                  <TableHead scope="row">{nameOf(key)}</TableHead>
                  {columns.map(([column, spec]) => {
                    const row = scalar ? {} : optionalRecord(map[key]);
                    return (
                      <TableCell key={column || "value"} data-field-path={path ? scalar ? appendFieldPath(path, key) : appendFieldPath(appendFieldPath(path, key), column) : undefined}>
                        <ScalarCell field={spec} value={scalar ? map[key] : row[column]} unit={rowUnit(spec, row)} label={`${nameOf(key)} ${titleOf(column, spec)}`} readOnly={readOnly} onCommit={(next) => set(key, column, next)} />
                      </TableCell>
                    );
                  })}
                  {!readOnly && (
                    <TableCell>
                      <IconButton variant="ghost" icon="action/delete" label={`删除 ${nameOf(key)}`} onClick={() => remove(key)} />
                    </TableCell>
                  )}
                </TableRow>
                {sources.map(([column, spec]) => (
                  <TableRow key={column}>
                    <TableCell colSpan={columns.length + (readOnly ? 1 : 2)} data-field-path={appendFieldPath(appendFieldPath(path || '', key), column)}>
                      <ParameterSource label={`${nameOf(key)} ${titleOf(column, spec)}`} value={optionalRecord(map[key])[column]} readOnly={readOnly} onChange={next => set(key, column, next)} />
                    </TableCell>
                  </TableRow>
                ))}
              </Fragment>
            ))}
          </TableBody>
        </Table>
      )}
      {!readOnly && (
        available.length ? (
          <Select
            label={`为${label}添加对象`}
            hideLabel
            placeholder="添加对象…"
            value=""
            onChange={(next) => add(next)}
            options={available.map((option) => ({ value: option.value, label: option.label, group: label }))}
          />
        ) : !keys.length && (
          field['x-bind'] ? (
            <FieldDescription>工程模型里没有可绑定的对象；请先完善工程模型。</FieldDescription>
          ) : (
            <div className="parameter-map-add">
              <Field>
                <FieldLabel>{label} · 项目名称</FieldLabel>
                <Input
                  value={newKey}
                  onChange={event => setNewKey(event.target.value)}
                  onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); add(newKey.trim()); } }}
                />
              </Field>
              <Button
                size="compact"
                disabled={!newKey.trim() || present.includes(newKey.trim())}
                title={!newKey.trim() ? '先填写方法要求的项目名称' : present.includes(newKey.trim()) ? '该项目已存在' : undefined}
                onClick={() => add(newKey.trim())}
              >
                添加项目
              </Button>
            </div>
          )
        )
      )}
      {!readOnly && value === undefined && <Button size="compact" onClick={() => onChange({})}>明确不提供此组分项</Button>}
    </div>
  );
}
