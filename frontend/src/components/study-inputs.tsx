import { Suspense, type ReactNode } from "react";
import { readableCableVersion as versionLabel } from './study-workbench-config';
import { cableLayerGrid, seriesChart } from '@/lib/heavy-components';
const SeriesChart = seriesChart.Component;
const CableLayerGrid = cableLayerGrid.Component;
import { optionalRecord, text, numeric } from "@/api/client";
import {
  displayed,
  entityLabel,
  fieldSource,
  isLocked,
  pointer,
  type DomainDocument,
  type NumericInput,
} from "@/lib/domain-fields";
import { sourceKind } from "@/lib/selection-view";
import { useStudy } from "./study-provider";
import { Badge } from "./ui/badge";
import { NumberField } from "./ui/number-field";
import { FieldGroup } from "./ui/field";
import { Table, TableBody, TableCell, TableRow } from "./ui/table";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "./ui/accordion";
import { Tooltip } from "./ui/tooltip";
import { Toolbar } from "./toolbar";
import { DataTable } from "./data-table";
import { EmptyState, StaleBanner, LoadingState } from "./states";
import {
  formatNumber,
  engineeringInputPrecision,
  engineeringQuantity,
} from "@/lib/format";
import type { PropertyGroup } from "./property-panel";
import { StudyDrawing } from "./study-drawing";
import { StudyCrossingInputs } from './study-crossing-inputs';
import { displayName } from '@/lib/display-names';
import { EngineeringGrid, type EngineeringColumn } from './engineering-grid';
import { sectionGeometry } from '@/features/drawing/section-geometry';
import type { SectionSelection } from '@/features/drawing/types';
import { Icon } from './icon';

export type InputSelection = {
  id: string;
  title: string;
  groups: PropertyGroup[];
  fields?: NumericInput[];
  sectionObject?: SectionSelection;
};
type InputProps = {
  tab: string;
  document?: DomainDocument;
  historical: boolean;
  onSelect: (selection: InputSelection) => void;
  selection?: InputSelection;
};
export type InputRow = {
  id: string;
  label: string;
  fields: NumericInput[];
  material?: string;
  sectionObject?: SectionSelection;
  diameter?: number;
  phase?: string;
};
const positive = { min: 0, minExclusive: true, required: true };
export function DomainNumber({
  spec,
  document,
  scope,
  readOnly,
  help,
  description,
  compact,
}: {
  spec: NumericInput;
  document: DomainDocument;
  scope: string;
  readOnly: boolean;
  help?: ReactNode;
  description?: ReactNode;
  compact?: boolean;
}) {
  const context = useStudy();
  const field = readOnly ? undefined : context.domainDraft?.fields[spec.path];
  const source = fieldSource(document, spec.path);
  return (
    <NumberField
      label={spec.label}
      path={spec.path}
      value={displayed(document, spec)}
      unit={compact ? '' : spec.unit}
      precision={engineeringInputPrecision(
        spec.path,
        displayed(document, spec),
        spec.unit,
      )}
      fullPrecision={
        engineeringQuantity(spec.path, displayed(document, spec), spec.unit)
          .complete
      }
      min={spec.min}
      max={spec.max}
      required={spec.required}
      minExclusive={spec.minExclusive}
      locked={readOnly || isLocked(context.workspace.locks, spec.path)}
      disabled={context.saving}
      source={field ? "user" : sourceKind(source)}
      sourceDetail={text(source.reference)}
      help={help}
      description={description}
      dirty={!!field}
      draftText={field?.value}
      preserveDraftOnCommit
      onDraftChange={
        readOnly
          ? undefined
          : (value) => context.editDomainText(spec, value, scope)
      }
      onCommit={(value) => {
        if (value === displayed(document, spec)) {
          context.editDomainText(spec, undefined, scope);
          return;
        }
        context.editDomainValue(
          spec.path,
          value === null
            ? null
            : (value - (spec.offset ?? 0)) / (spec.scale ?? 1),
          scope,
        );
      }}
    />
  );
}
function selected(row: InputRow, document: DomainDocument): InputSelection {
  return {
    id: row.id,
    title: row.label,
    sectionObject: row.sectionObject,
    fields: row.fields,
    groups: [
      {
        label: "参数",
        items: row.fields.map((spec) => {
          const source = fieldSource(document, spec.path);
          return {
            label: spec.label,
            value: formatNumber(displayed(document, spec), spec.precision ?? 1),
            unit: spec.unit,
            source: sourceKind(source),
            sourceDetail: text(source.reference),
          };
        }),
      },
    ],
  };
}
function InputTable({
  label,
  rows,
  document,
  scope,
  historical,
  onSelect,
  selectedId,
}: {
  label: string;
  rows: InputRow[];
  document: DomainDocument;
  scope: string;
  historical: boolean;
  onSelect: (selection: InputSelection) => void;
  selectedId?: string;
}) {
  const dimensions = new Map(rows.flatMap(row => row.fields.map(spec => [spec.label, spec] as const)));
  if (rows.some(row => row.sectionObject?.kind === 'cable') && !dimensions.has('外径')) {
    dimensions.set('外径', { path: '', label: '外径', unit: 'mm' });
  }
  const columns: EngineeringColumn<InputRow>[] = [
    {
      id: "name",
      label: "对象",
      minWidth: 136,
      filterType: 'text',
      sortValue: row => row.label,
      render: (row) => {
        const icon = { cable: 'object/cable', enclosure: 'tool/select', soil: 'object/conditions', backfill: 'object/section' }[row.sectionObject?.kind || 'soil'];
        const phaseColor = { A: 'text-chart-1', B: 'text-chart-2', C: 'text-chart-3', L1: 'text-chart-1', L2: 'text-chart-2', L3: 'text-chart-3' }[row.phase || ''];
        const objectColor = { cable: 'text-primary', enclosure: 'text-chart-2', soil: 'text-chart-4', backfill: 'text-chart-5' }[row.sectionObject?.kind || 'soil'];
        return <span className="flex items-center gap-2 font-medium" title={row.label}><Icon name={icon} className={phaseColor || objectColor} width={14} height={14} />{row.label}</span>;
      },
    },
    ...Array.from(dimensions.values(), spec => ({
      id: spec.label, label: spec.label, unit: spec.unit, numeric: true, filterType: 'number' as const, minWidth: 112,
      sortValue: (row: InputRow) => {
        const field = row.fields.find(item => item.label === spec.label);
        return field ? displayed(document, field) : spec.label === '外径' ? row.diameter : undefined;
      },
      render: (row: InputRow) => {
        const field = row.fields.find(item => item.label === spec.label);
        return field ? <div className="section-grid-number" onFocusCapture={() => onSelect(selected(row, document))}><DomainNumber spec={field} document={document} scope={scope} readOnly={historical} compact /></div>
          : spec.label === '外径' && row.diameter != null ? <strong>{formatNumber(row.diameter, 1)}</strong> : '不适用';
      },
    })),
    {
      id: "material",
      label: "材料 / 引用",
      minWidth: 155,
      filterType: 'text',
      render: (row) =>
        row.material ? entityLabel(document, row.material) : "待补材料",
    },
  ];
  return (
    <EngineeringGrid
      label={label}
      columns={columns}
      rows={rows}
      rowLabel={(row) => row.label}
      selectedId={selectedId}
      historical={historical}
      onSelect={(row) => onSelect(selected(row, document))}
    />
  );
}
function InputSection({
  title,
  children,
  paths = [],
  defaultOpen = true,
}: {
  title: string;
  children: ReactNode;
  paths?: string[];
  defaultOpen?: boolean;
}) {
  const context = useStudy();
  const modifiedCount = Object.keys(context.domainDraft?.fields || {}).filter(path =>
    paths.some(prefix => path.startsWith(prefix)),
  ).length;
  return (
    <Accordion className="input-section" type="single" collapsible defaultValue={defaultOpen ? "inputs" : undefined}>
      <AccordionItem value="inputs">
        <AccordionTrigger>
          <span>{title}</span>
          {modifiedCount > 0 && <Badge variant="secondary">已修改 {modifiedCount}</Badge>}
        </AccordionTrigger>
        <AccordionContent><FieldGroup className="input-section-content">{children}</FieldGroup></AccordionContent>
      </AccordionItem>
    </Accordion>
  );
}
export function CableInputs({
  tab,
  document,
  historical,
  onSelect,
}: InputProps) {
  const context = useStudy();
  if (!document) return <EmptyState description="" title="尚无电缆领域输入" />;
  const rows: InputRow[] = document.cable_types.flatMap((cable) => {
    const coreRows = cable.cores.flatMap((core, index) => {
      const root = ["cable_types", cable.id, "cores", core.id];
      return [
        {
          id: core.id,
          label: entityLabel(document, cable.id) + " · 芯 " + (index + 1),
          material: core.conductor.material,
          fields: [
            {
              path: pointer(...root, "conductor", "nominal_area"),
              label: "导体标称截面",
              unit: "mm²",
              scale: 1e6,
              precision: 1,
              ...positive,
            },
            {
              path: pointer(...root, "conductor", "diameter"),
              label: "导体外径",
              unit: "mm",
              scale: 1000,
              precision: 2,
              ...positive,
            },
            {
              path: pointer(...root, "conductor", "r20"),
              label: "R₂₀",
              unit: "Ω/km",
              scale: 1000,
              precision: 4,
              min: 0,
              minExclusive: true,
            },
          ],
        },
        ...core.layers.map((layer) => ({
          id: core.id + "/" + layer.role,
          label: "芯 " + (index + 1) + " · " + layerName(layer.role),
          material: layer.material,
          fields: [
            {
              path: pointer(...root, "layers", layer.role, "thickness"),
              label: "层厚度",
              unit: "mm",
              scale: 1000,
              precision: 3,
              ...positive,
            },
          ],
        })),
      ];
    });
    return [
      ...coreRows,
      ...cable.common_layers.map((layer) => ({
        id: cable.id + "/" + layer.role,
        label: layerName(layer.role),
        material: layer.material,
        fields: [
          {
            path: pointer(
              "cable_types",
              cable.id,
              "common_layers",
              layer.role,
              "thickness",
            ),
            label: "层厚度",
            unit: "mm",
            scale: 1000,
            precision: 3,
            ...positive,
          },
        ],
      })),
    ];
  });
  const reference = optionalRecord(context.workspace.study_cable_reference);
  return (
    <div className="input-module">
      {historical && <StaleBanner description="固定运行输入 · 只读" />}
      {tab === "section" ? (
        <>
          <Toolbar>
            <h2>电缆截面</h2>
            <div className="spacer" />
            <Badge variant="outline">尺寸 / mm</Badge>
          </Toolbar>
          <StudyDrawing
            document={document}
            historical={historical}
            kind="cable"
            onSelect={onSelect}
          />
          <InputSection title="额定参数" paths={document.cable_types.map(cable => pointer("cable_types", cable.id, "rating"))}>
            <div className="input-form-grid">
              {document.cable_types.flatMap((cable) => [
                <DomainNumber
                  key={cable.id + "/u0"}
                  document={document}
                  scope="cable"
                  readOnly={historical}
                  spec={{
                    path: pointer("cable_types", cable.id, "rating", "u0"),
                    label: entityLabel(document, cable.id) + " · U₀",
                    unit: "kV",
                    scale: 0.001,
                    precision: 1,
                    min: 0,
                    required: true,
                  }}
                />,
                <DomainNumber
                  key={cable.id + "/temperature"}
                  document={document}
                  scope="cable"
                  readOnly={historical}
                  spec={{
                    path: pointer(
                      "cable_types",
                      cable.id,
                      "rating",
                      "max_conductor_temperature",
                      "normal",
                    ),
                    label: "导体正常温限",
                    unit: "°C",
                    offset: -273.15,
                    precision: 1,
                    min: -273.15,
                    minExclusive: true,
                    required: true,
                  }}
                />,
              ])}
            </div>
          </InputSection>
        </>
      ) : tab === "layers" ? (
        <Suspense fallback={<LoadingState title="正在读取分层表" />}><CableLayerGrid rows={rows} document={document} historical={historical} onSelect={row => onSelect(selected(row,document))} /></Suspense>
      ) : (
        <InputSection title="固定引用">
          <Table aria-label="固定型号引用"><TableBody>
            <TableRow><TableCell>型号</TableCell><TableCell>{text(reference.name) || document.cable_types[0]?.label || "—"}</TableCell></TableRow>
            <TableRow><TableCell>版本</TableCell><TableCell><Tooltip content={text(reference.version)}>
              <Badge variant="outline" tabIndex={0}>{versionLabel(text(reference.version))}</Badge>
            </Tooltip></TableCell></TableRow>
            <TableRow><TableCell>来源</TableCell><TableCell>{text(reference.source) || "未提供引用说明"}</TableCell></TableRow>
            <TableRow><TableCell>输入状态</TableCell><TableCell>{historical ? "固定快照" : "已保存型号版本"}</TableCell></TableRow>
          </TableBody></Table>
        </InputSection>
      )}
    </div>
  );
}
export function ConditionsInputs({ document, historical }: InputProps) {
  const context = useStudy();
  const pluginId = (context.draft?.definition || context.study.definition).method?.plugin_id;
  if (!document) return <EmptyState description="" title="尚无工况领域输入" />;
  return (
    <div className="input-module">
      {historical && <StaleBanner description="历史运行工况 · 只读" />}
      <StudyCrossingInputs historical={historical} placement="active" />
      {document.load_cases.map((load) => (
        <InputSection key={load.id} title={"工况 · " + entityLabel(document, load.id)} paths={[pointer("load_cases", load.id)]} defaultOpen={document.load_cases[0]?.id === load.id}>
          <div className="input-form-grid">
            {Object.keys(load.currents || {}).map((entity) => (
              <DomainNumber
                key={entity}
                document={document}
                scope="conditions"
                readOnly={historical}
                spec={{
                  path: pointer("load_cases", load.id, "currents", entity),
                  label: entityLabel(document, entity) + " · 电流",
                  unit: "A",
                  precision: 1,
                  min: 0,
                  required: true,
                }}
              />
            ))}
            {load.duration !== null && load.duration !== undefined && (
              <DomainNumber
                document={document}
                scope="conditions"
                readOnly={historical}
                spec={{
                  path: pointer("load_cases", load.id, "duration"),
                  label: "持续时间",
                  unit: "s",
                  precision: 1,
                  ...positive,
                }}
              />
            )}
            {load.period !== null && load.period !== undefined && (
              <DomainNumber
                document={document}
                scope="conditions"
                readOnly={historical}
                spec={{
                  path: pointer("load_cases", load.id, "period"),
                  label: "周期",
                  unit: "s",
                  precision: 1,
                  ...positive,
                }}
              />
            )}
          </div>
          {Object.keys(load.profile || {}).length > 0 && (
            <>
            <Suspense fallback={<LoadingState title="正在加载负荷曲线" />}>
              {(['absolute', 'relative'] as const).map(scale => {
                const series = Object.entries(load.profile || {}).filter(([, profile]) =>
                  scale === 'absolute' ? profile.scale === 'absolute' : profile.scale !== 'absolute'
                ).map(([entity, profile]) => ({
                  id: entity, label: entityLabel(document, entity),
                  points: profile.time.map((x, index) => ({ x, y: profile.value[index] ?? null })),
                }));
                return series.length ? <SeriesChart key={scale} xLabel="时间 / s"
                  yLabel={scale === 'absolute' ? '负荷电流' : '标幺负荷'} quantity={scale === 'absolute' ? 'current' : 'load_factor'}
                  unit={scale === 'absolute' ? 'A' : '1'} series={series} controls={series.length > 1} /> : null;
              })}
            </Suspense>
            <DataTable
              label="保存负荷时间序列"
              columns={[
                { id: "entity", label: "对象", render: (row) => row.label },
                {
                  id: "time",
                  label: "时刻",
                  unit: "s",
                  numeric: true,
                  render: (row) => formatNumber(row.time, 1),
                },
                {
                  id: "value",
                  label: "负荷值",
                  numeric: true,
                  render: (row) => formatNumber(row.value, 2),
                },
                {
                  id: "scale",
                  label: "尺度",
                  render: (row) =>
                    row.scale === "absolute" ? "电流 / A" : "标幺",
                },
              ]}
              groups={[
                {
                  id: load.id,
                  label: "时间序列",
                  rows: Object.entries(load.profile || {}).flatMap(
                    ([entity, series]) =>
                      series.time.map((time, index) => ({
                        id: entity + "/" + index,
                        label: entityLabel(document, entity),
                        time,
                        value: series.value[index],
                        scale: series.scale,
                      })),
                  ),
                },
              ]}
              rowLabel={(row) => row.label + " " + row.time}
              showGroups={false}
            />
            </>
          )}
        </InputSection>
      ))}
      <InputSection title="供电系统" paths={document.circuits.map(circuit => pointer("circuits", circuit.id, "system"))}>
        <div className="input-form-grid">
          {document.circuits.map(circuit => <div key={circuit.id}>
            <DomainNumber
              document={document} scope="conditions" readOnly={historical}
                help={!historical && pluginId === 'cablesim.iec60287' ? 'IEC 载流量的介质损耗采用电缆额定相电压；本项记录供电线电压。' : '记录供电条件，供所选计算方法读取。'}
                spec={{path:pointer('circuits',circuit.id,'system','voltage'),
                label:entityLabel(document,circuit.id)+' · 系统线电压（可选）',
                unit:'kV',scale:0.001,precision:1,min:0,minExclusive:true}} />
          </div>)}
        </div>
      </InputSection>
      {document.sections.map((section) => (
        <InputSection key={section.id} title={section.label + " · 环境"} paths={[pointer("sections", section.id), ...(section.medium.material ? [pointer("materials", section.medium.material)] : [])]} defaultOpen={document.sections[0]?.id === section.id}>
          <div className="input-form-grid">
            {section.kind === "ground" &&
              (section.medium.surface_temperature == null ||
                typeof section.medium.surface_temperature !== "object") && (
                <DomainNumber
                  document={document}
                  scope="conditions"
                  readOnly={historical}
                  spec={{
                    path: pointer(
                      "sections",
                      section.id,
                      "medium",
                      "surface_temperature",
                    ),
                    label: "地表温度",
                    unit: "°C",
                    offset: -273.15,
                    precision: 1,
                    min: -273.15,
                    minExclusive: true,
                  }}
                />
              )}
            {section.kind !== "ground" &&
              (section.medium.air_temperature == null ||
                typeof section.medium.air_temperature !== "object") && (
                <DomainNumber
                  document={document}
                  scope="conditions"
                  readOnly={historical}
                  spec={{
                    path: pointer(
                      "sections",
                      section.id,
                      "medium",
                      "air_temperature",
                    ),
                    label: "空气温度",
                    unit: "°C",
                    offset: -273.15,
                    precision: 1,
                    min: -273.15,
                    minExclusive: true,
                  }}
                />
              )}
            {section.medium.material && (
              <DomainNumber
                document={document}
                scope="conditions"
                readOnly={historical}
                spec={{
                  path: pointer(
                    "materials",
                    section.medium.material,
                    "thermal_resistivity",
                  ),
                  label: "介质热阻率",
                  unit: "K·m/W",
                  precision: 3,
                  min: 0,
                  minExclusive: true,
                }}
              />
            )}
            {section.kind !== "ground" && (
              <>
                <DomainNumber
                  document={document}
                  scope="conditions"
                  readOnly={historical}
                  spec={{
                    path: pointer(
                      "sections",
                      section.id,
                      "medium",
                      "wind_speed",
                    ),
                    label: "风速",
                    unit: "m/s",
                    precision: 2,
                    min: 0,
                  }}
                />
                <DomainNumber
                  document={document}
                  scope="conditions"
                  readOnly={historical}
                  spec={{
                    path: pointer(
                      "sections",
                      section.id,
                      "medium",
                      "solar_irradiance",
                    ),
                    label: "太阳辐照度",
                    unit: "W/m²",
                    precision: 1,
                    min: 0,
                  }}
                />
              </>
            )}
          </div>
        </InputSection>
      ))}
      {numeric(document.criteria?.max_conductor_temperature) !== null && (
        <InputSection title="设计准则" paths={[pointer("criteria", "max_conductor_temperature")]}>
          <div className="input-form-grid">
            <DomainNumber
              document={document}
              scope="conditions"
              readOnly={historical}
              spec={{
                path: pointer("criteria", "max_conductor_temperature"),
                label: "导体温限",
                unit: "°C",
                offset: -273.15,
                precision: 1,
                min: -273.15,
                minExclusive: true,
                required: true,
              }}
            />
          </div>
        </InputSection>
      )}
      <StudyCrossingInputs historical={historical} placement="optional" />
    </div>
  );
}
export function SectionInputs({
  tab,
  document,
  historical,
  onSelect,
  selection,
}: InputProps) {
  if (!document) return <EmptyState description="" title="尚无敷设截面输入" />;
  const coordinates: InputRow[] = document.sections.flatMap((section) => {
    let cables: ReturnType<typeof sectionGeometry>['cables'] = [];
    try { cables = sectionGeometry(document, section).cables; } catch { /* Keep input fields available to repair incomplete geometry. */ }
    const number = (root: string[], key: string, label: string): NumericInput => ({
      path: pointer('sections', section.id, ...root, key), label, unit: 'm', precision: 3, required: true,
    });
    return [
    ...section.placements.map((item) => ({
      id: item.cable,
      sectionObject: { kind: 'cable' as const, id: item.cable },
      label: entityLabel(document, item.cable),
      material: cables.find(cable => cable.id === item.cable)?.shape.rings.at(-1)?.materialId,
      diameter: cables.find(cable => cable.id === item.cable)?.shape.radiusM! * 2000 || undefined,
      phase: cables.find(cable => cable.id === item.cable)?.phase,
      fields: [
        {
          path: pointer("sections", section.id, "placements", item.cable, "x"),
          label: "x 坐标",
          unit: "m",
          precision: 3,
          required: true,
        },
        {
          path: pointer("sections", section.id, "placements", item.cable, "z"),
          label: "z 坐标",
          unit: "m",
          precision: 3,
          required: true,
        },
      ],
    })),
    ...(section.enclosures || []).map((item) => ({
      id: item.id,
      sectionObject: { kind: 'enclosure' as const, id: item.id },
      label: "围护 · " + displayName(item.type),
      material: item.material || undefined,
      fields: [
        ...(item.width == null ? [] : [number(['enclosures', item.id], 'width', '宽度')]),
        ...(item.height == null ? [] : [number(['enclosures', item.id], 'height', '高度')]),
        {
          path: pointer("sections", section.id, "enclosures", item.id, "x"),
          label: "x 坐标",
          unit: "m",
          precision: 3,
          required: true,
        },
        {
          path: pointer("sections", section.id, "enclosures", item.id, "z"),
          label: "z 坐标",
          unit: "m",
          precision: 3,
          required: true,
        },
        ...(item.inner_diameter === null || item.inner_diameter === undefined
          ? []
          : [
              {
                path: pointer(
                  "sections",
                  section.id,
                  "enclosures",
                  item.id,
                  "inner_diameter",
                ),
                label: "内径",
                unit: "mm",
                scale: 1000,
                precision: 1,
                ...positive,
              },
            ]),
        ...(item.outer_diameter === null || item.outer_diameter === undefined
          ? []
          : [
              {
                path: pointer(
                  "sections",
                  section.id,
                  "enclosures",
                  item.id,
                  "outer_diameter",
                ),
                label: "外径",
                unit: "mm",
                scale: 1000,
                precision: 1,
                ...positive,
              },
            ]),
      ],
    })),
    ...(section.backfill ? [{
      id: section.backfill.id, label: '回填区', material: section.backfill.material,
      sectionObject: { kind: 'backfill' as const, id: section.backfill.id },
      fields: [['x', 'x 坐标'], ['z', 'z 坐标'], ['width', '宽度'], ['height', '高度']].map(([key, label]) => number(['backfill'], key, label)),
    }] : []),
    ...(section.soil_layers || []).map(layer => ({
      id: layer.id, label: layer.label, material: layer.material, sectionObject: { kind: 'soil' as const, id: layer.id },
      fields: [['top_z', '上边界 z'], ['bottom_z', '下边界 z']].map(([key, label]) => number(['soil_layers', layer.id], key, label)),
    })),
  ];
  });
  const materials: InputRow[] = document.materials
    .filter((material) =>
      ["soil", "backfill", "concrete", "duct", "fluid"].includes(
        material.category,
      ),
    )
    .map((material) => ({
      id: material.id,
      label: displayName(material.label),
      material: material.id,
      fields: [
        {
          path: pointer("materials", material.id, "thermal_resistivity"),
          label: "热阻率",
          unit: "K·m/W",
          precision: 3,
          min: 0,
          minExclusive: true,
        },
        {
          path: pointer("materials", material.id, "volumetric_heat_capacity"),
          label: "体积热容",
          unit: "J/(m³·K)",
          precision: 0,
          min: 0,
          minExclusive: true,
        },
      ],
    }));
  return (
    <div className="input-module">
      {historical && <StaleBanner description="固定运行敷设输入 · 只读" />}
      {tab === "coordinates" ? (
        <InputTable
          label="敷设坐标与尺寸"
          rows={coordinates}
          document={document}
          scope="section"
          historical={historical}
          onSelect={onSelect}
          selectedId={selection?.id}
        />
      ) : tab === "media" ? (
        <InputTable
          label="介质参数"
          rows={materials}
          document={document}
          scope="section"
          historical={historical}
          onSelect={onSelect}
          selectedId={selection?.id}
        />
      ) : (
        <>
          <Toolbar>
            <h2>{tab === "three-dimensional" ? "三维敷设" : "敷设截面"}</h2>
            <div className="spacer" />
            <Badge variant="outline">坐标 / m · z 向上</Badge>
          </Toolbar>
          <StudyDrawing
            document={document}
            historical={historical}
            kind={tab === "three-dimensional" ? "scene" : "section"}
            onSelect={onSelect}
            sectionSelection={selection?.sectionObject}
          />
        </>
      )}
    </div>
  );
}
export { readableCableVersion as versionLabel } from './study-workbench-config';
function layerName(role: string) {
  return (
    (
      {
        conductor_screen: "导体屏蔽",
        insulation: "绝缘",
        insulation_screen: "绝缘屏蔽",
        metallic_screen: "金属屏蔽",
        metallic_sheath: "金属护套",
        bedding: "内衬",
        separator: "隔离层",
        filler: "填充",
        binder: "包带",
        armour: "铠装",
        oversheath: "外护套",
      } as Record<string, string>
    )[role] || role
  );
}
