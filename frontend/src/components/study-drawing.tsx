import { entityLabel } from "@/lib/domain-fields";
import { useRef, useState, type ComponentProps } from "react";
import { api, ApiError, numeric, record, responseData, message } from "@/api/client";
import { StudyErrorState } from './study-error-state';
import type { components } from "@/api/generated/schema";
import {
  CableSection,
  LayingSection,
  type DrawingCommand,
  type LayerTarget,
  type SectionSelection,
} from "@/features/drawing";
import type { Section } from "@/features/drawing/types";
import {
  at,
  change,
  commitFields,
  isLocked,
  pointer,
  type DomainDocument,
  type NumericInput,
} from "@/lib/domain-fields";
import { useStudy } from "./study-provider";
import { Select } from "./ui/select";
import { Button } from "./ui/button";
import { Dialog } from "./ui/dialog";
import { NumberField } from "./ui/number-field";
import './study-drawing.css';
import { StudyGeometry } from "./study-geometry";
import type { InputSelection } from "./study-inputs";
import { arrangeSection } from "@/features/drawing/section-arrangement";
import { SectionObjectDialog } from "@/features/drawing/section-object-dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./ui/tabs";
import { SectionThumbnail } from "@/features/drawing/section-thumbnail";
import { Checkbox } from "./ui/checkbox";
import { Toggle } from "./ui/toggle";
import { useQuery } from "@tanstack/react-query";

type DuctGrid = components['schemas']['DuctGrid'];
const DEFAULT_DUCT_GRID: DuctGrid = { rows: 2, columns: 3, occupied_cells: [[0, 0], [0, 1], [0, 2]] };

function sectionPath(section: Section, field: string): string {
  if (["enclosures", "backfill", "soil_layers", "placements"].includes(field)) return pointer("sections", section.id, field);
  for (const [collection, ids] of [
    ["placements", section.placements.map((item) => item.cable)],
    ["enclosures", (section.enclosures || []).map((item) => item.id)],
    ["soil_layers", (section.soil_layers || []).map((item) => item.id)],
  ] as const)
    for (const id of ids) {
      const prefix = collection + "." + id + ".";
      if (field.startsWith(prefix))
        return pointer(
          "sections",
          section.id,
          collection,
          id,
          ...field.slice(prefix.length).split("."),
        );
    }
  if (section.backfill) {
    const prefix = "backfill." + section.backfill.id + ".";
    if (field.startsWith(prefix))
      return pointer(
        "sections",
        section.id,
        "backfill",
        ...field.slice(prefix.length).split("."),
      );
  }
  if (field.startsWith("backfill."))
    return pointer(
      "sections",
      section.id,
      "backfill",
      ...field.slice(9).split("."),
    );
  throw new ApiError(422, "未知画布字段：" + field);
}
function cablePath(id: string, target: LayerTarget) {
  return target.scope === "common"
    ? pointer("cable_types", id, "common_layers", target.role, "thickness")
    : target.role === "conductor"
      ? pointer(
          "cable_types",
          id,
          "cores",
          target.coreId,
          "conductor",
          "diameter",
        )
      : pointer(
          "cable_types",
          id,
          "cores",
          target.coreId,
          "layers",
          target.role,
          "thickness",
        );
}
export function StudyDrawing({
  document,
  historical,
  readOnly = false,
  kind,
  onSelect,
  annotations,
  sectionSelection,
  run, fieldCase, viewportRef, onExport, preview, onPropose,
}: {
  document: DomainDocument;
  historical: boolean;
  readOnly?: boolean;
  kind: "cable" | "section" | "scene";
  onSelect: (selection: InputSelection) => void;
  annotations?: Record<string, { text: string; emphasis?: boolean }>;
  sectionSelection?: SectionSelection;
} & Pick<ComponentProps<typeof StudyGeometry>, 'run' | 'fieldCase' | 'viewportRef' | 'onExport' | 'preview' | 'onPropose'>) {
  const context = useStudy();
  const current = useRef(context);
  current.current = context;
  const [chosen, setChosen] = useState("");
  const [preserveSoil, setPreserveSoil] = useState(true);
  const [templateOpen, setTemplateOpen] = useState(false), [templateId, setTemplateId] = useState('');
  const [ductGrid, setDuctGrid] = useState(DEFAULT_DUCT_GRID);
  const [templateDepth, setTemplateDepth] = useState<number | null>(0.8);
  const [templateSpacing, setTemplateSpacing] = useState<number | null>(null);
  const spacingInput = useRef<HTMLInputElement | null>(null);
  const clearanceInput = useRef<HTMLInputElement | null>(null);
  const [clearanceRatio, setClearanceRatio] = useState<number | null>(1.5);
  const [templateBusy, setTemplateBusy] = useState(false), [templateError, setTemplateError] = useState('');
  const templatePending = useRef(false);
  const templateDepthInput = useRef<HTMLInputElement | null>(null);
  const [layer, setLayer] = useState<LayerTarget | null>(null);
  const cable =
      document.cable_types.find((item) => item.id === chosen) ||
      document.cable_types[0],
    section =
      document.sections.find((item) => item.id === chosen) ||
      document.sections[0];
  const editable = !historical && !readOnly && !context.saving;
  const editDocument = context.editDomainDocument;
  function command(value: DrawingCommand) {
    if (value === "save") {
      const focused = window.document.activeElement;
      if (focused instanceof HTMLInputElement) focused.blur();
      setTimeout(() => void current.current.save(), 0);
    } else void context[value]();
  }
  function selectSection(value: SectionSelection) {
    if (!value || !section) { onSelect({ id: '', title: '', groups: [], sectionObject: null }); return; }
    // 检查器里可直接修改的字段：都来自截面里该对象真实存在的尺寸，没有的不显示
    const at = (...parts: string[]) => pointer("sections", section.id, ...parts);
    const coordinate = (root: string[], axis: "x" | "z"): NumericInput => ({ path: at(...root, axis), label: axis === "x" ? "水平位置 x" : "高程 z", unit: "m", precision: 3, required: true });
    const size = (root: string[], key: string, label: string, millimetres = true): NumericInput => ({ path: at(...root, key), label, unit: millimetres ? "mm" : "m", scale: millimetres ? 1000 : 1, precision: millimetres ? 1 : 3, min: 0, minExclusive: true });
    const material = (id?: string | null): NumericInput[] => id ? [{ path: pointer("materials", id, "thermal_resistivity"), label: "热阻率", unit: "K·m/W", precision: 3, min: 0, minExclusive: true }] : [];
    let title = entityLabel(document, value.id), fields: NumericInput[] = [];
    if (value.kind === "cable") fields = [coordinate(["placements", value.id], "x"), coordinate(["placements", value.id], "z")];
    else if (value.kind === "enclosure") {
      const item = (section.enclosures || []).find((entry) => entry.id === value.id);
      const root = ["enclosures", value.id];
      title = item?.type === "duct" ? `排管 ${(section.enclosures || []).filter((entry) => entry.type === "duct").indexOf(item) + 1}` : title;
      fields = [coordinate(root, "x"), coordinate(root, "z"),
        ...(item?.inner_diameter != null ? [size(root, "inner_diameter", "内径")] : []), ...(item?.outer_diameter != null ? [size(root, "outer_diameter", "外径")] : []),
        ...(item?.width != null ? [size(root, "width", "宽度", false)] : []), ...(item?.height != null ? [size(root, "height", "高度", false)] : []), ...material(item?.material)];
    } else if (value.kind === "backfill" && section.backfill) {
      title = "回填区";
      fields = [coordinate(["backfill"], "x"), coordinate(["backfill"], "z"), size(["backfill"], "width", "宽度", false), size(["backfill"], "height", "高度", false), ...material(section.backfill.material)];
    } else if (value.kind === "soil") {
      const layer = (section.soil_layers || []).find((entry) => entry.id === value.id);
      title = "土层";
      fields = [{ path: at("soil_layers", value.id, "top_z"), label: "上边界 z", unit: "m", precision: 3 }, { path: at("soil_layers", value.id, "bottom_z"), label: "下边界 z", unit: "m", precision: 3 }, ...material(layer?.material)];
    }
    onSelect({
      id: value.id,
      sectionObject: value,
      title,
      fields: fields.length ? fields : undefined,
      groups: [{ label: "敷设对象", items: [{ label: "类型", value: { cable: "电缆", enclosure: "构筑物", backfill: "回填", soil: "土壤层" }[value.kind] }] }],
    });
  }
  const templates: {
    id: components["schemas"]["LayoutPreview"]["kind"];
    label: string;
  }[] =
    cable && cable.cores.length > 1
      ? [
          { id: "three_core_buried_single", label: "三芯直埋" },
          { id: "three_core_buried_horizontal", label: "三芯多回水平" },
          { id: "three_core_ducts_horizontal", label: "三芯排管" },
          { id: "three_core_ducts_2x3", label: "三芯排管 · 2 行 × 3 列" },
          { id: "three_core_ducts_3x3", label: "三芯排管 · 3 行 × 3 列" },
          { id: "three_core_ducts_custom", label: "三芯排管 · 自定义孔位" },
        ]
      : [
          { id: "trefoil", label: "单回品字" },
          { id: "flat", label: "单回水平" },
          { id: "double_trefoil", label: "双回品字" },
          { id: "double_flat", label: "双回水平" },
          { id: "ducts", label: "排管" },
          { id: "ducts_2x3", label: "排管 · 2 行 × 3 列" },
          { id: "ducts_3x3", label: "排管 · 3 行 × 3 列" },
          { id: "duct_bank", label: "混凝土包封 · 3 行 × 3 列" },
          { id: "backfill", label: "回填" },
          { id: "tunnel", label: "电缆隧道" },
          { id: "tray", label: "空气桥架" },
        ];
  const centerDepth = section?.placements.length
    ? Math.abs(section.placements.reduce((sum, placement) => sum + placement.z, 0) / section.placements.length) : 0.8;
  const revision = context.domainDraft?.revision ?? numeric(context.workspace.revision)!;
  function resizeDuctGrid(key: 'rows' | 'columns', value: number | null) {
    if (value == null || !Number.isInteger(value)) return;
    setDuctGrid(previous => {
      const next = { ...previous, [key]: value };
      return { ...next, occupied_cells: next.occupied_cells.filter(([row, column]) => row < next.rows && column < next.columns) };
    });
  }
  async function templateDocument(id: typeof templates[number]['id'], depth: number, spacing?: number, keepSoil = false, signal?: AbortSignal, ratio?: number, grid?: DuctGrid) {
    const result = record(await responseData(api.POST('/api/design/workspaces/{wid}/section-template', {
      params: {path:{wid:context.study.workspace}}, body:{
        expected_revision: revision,
        document: context.domainDraft ? commitFields(context.domainDraft) : document,
        kind: id, depth, preserve_soil_layers: keepSoil, ...(spacing === undefined ? {} : { spacing }),
        duct_clearance_ratio: ratio, duct_grid: grid,
      }, signal,
    })), '敷设模板');
    if (result.schema_version !== 'cablesim.domain/1') throw new ApiError(502, '模板缺少领域输入');
    return result as DomainDocument;
  }
  const thumbnails = useQuery({
    queryKey: ['section-templates', context.study.workspace, revision, document, context.domainDraft?.fields],
    enabled: templateOpen,
    queryFn: async ({ signal }) => {
      const outputs = await Promise.allSettled(templates.map(option => templateDocument(option.id, centerDepth, undefined, false, signal)));
      return Object.fromEntries(templates.map((option, i) => [option.id, outputs[i]]));
    },
    retry: false,
  });
  async function applyTemplate(id: string, depth = centerDepth, spacing?: number, ratio?: number) {
    if (!editable) throw new ApiError(409, '当前敷设只读');
    const option = templates.find(item => item.id === id);
    if (!option || !Number.isFinite(depth) || depth <= 0) throw new ApiError(422, '请选择敷设模板并填写正的中心埋深');
    const grid = option.id === 'three_core_ducts_custom' ? ductGrid : undefined;
    if (grid && !grid.occupied_cells.length) throw new ApiError(422, '请至少选择一个穿缆孔。');
    const result = await templateDocument(option.id, depth, spacing, preserveSoil, undefined, ratio, grid);
    editDocument(result, 'section', [pointer('sections'), pointer('circuits'), pointer('load_cases')]);
    selectSection(null);
  }
  async function confirmTemplate() {
    if (templatePending.current) return;
    const raw = templateDepthInput.current?.value.trim() || '';
    const depth = raw ? Number(raw) : NaN;
    if (!Number.isFinite(depth) || depth <= 0) {
      setTemplateError('中心埋深：请输入大于 0 的数值，单位 m'); templateDepthInput.current?.focus(); return;
    }
    const spacingText = spacingInput.current?.value.trim();
    const spacing = spacingText ? Number(spacingText) : undefined;
    if (spacing !== undefined && (!Number.isFinite(spacing) || spacing <= 0)) {
      setTemplateError('中心距须为正数，单位 m。'); spacingInput.current?.focus(); return;
    }
    const ratio = clearanceInput.current ? Number(clearanceInput.current.value.trim()) : undefined;
    if (ratio !== undefined && (!Number.isFinite(ratio) || ratio <= 1)) {
      setTemplateError('管内径与电缆外径之比须大于 1。'); clearanceInput.current?.focus(); return;
    }
    templatePending.current = true; setTemplateBusy(true); setTemplateError('');
    try { await applyTemplate(templateId, depth, spacing, ratio); setTemplateOpen(false); }
    catch (error) { setTemplateError(message(error)); }
    finally { templatePending.current = false; setTemplateBusy(false); }
  }
  async function editCircuit(command: 'duplicate' | 'delete', cableId: string) {
    const context = current.current;
    const draft = context.domainDraft ? commitFields(context.domainDraft) : document;
    const circuit = draft.circuits.find(item => item.cables.some(instance => instance.id === cableId));
    if (!section || !circuit || !editable) throw new ApiError(409, '该敷设回路当前不可修改。');
    const result = record(await responseData(api.POST('/api/design/workspaces/{wid}/section-ops', {
      params: { path: { wid: context.study.workspace } },
      body: { expected_revision: revision, document: draft, section_ops: [{
        op: command === 'duplicate' ? 'duplicate_circuit' : 'remove_circuit', section_id: section.id, circuit_id: circuit.id,
      }] },
    })), '敷设回路') as DomainDocument;
    if (current.current.domainDraft !== context.domainDraft) throw new ApiError(409, '草稿在操作期间已变更，请重试。');
    editDocument(result, 'section', [pointer('sections'), pointer('circuits'), pointer('load_cases')]);
    return command === 'duplicate' ? '已复制回路及其负荷' : '已删除回路及其负荷行';
  }
  return (
    <div
      className="study-drawing"
      data-drawing-mount={
        kind === "cable"
          ? "cable-section"
          : kind === "scene"
            ? "laying-cad"
            : "laying-section"
      }
    >
      {kind !== 'cable' && editable && <div className="study-template-action"><Button size="compact" variant="ghost" onClick={() => {
        setTemplateId(templates[0]?.id || ''); setTemplateDepth(centerDepth); setTemplateSpacing(null); setClearanceRatio(1.5); setDuctGrid(DEFAULT_DUCT_GRID); setTemplateError(''); setTemplateOpen(true);
      }}>敷设模板</Button></div>}
      <Dialog open={templateOpen} onOpenChange={open => {if(!templatePending.current) setTemplateOpen(open);}} title="敷设模板" description={context.study.definition.input_source === 'study' ? '应用到本研究草稿，核对截面后保存。' : '应用到工程共用模型草稿，保存后供本工程各研究使用。'} initialFocus="form"
        actions={<Button variant="primary" loading={templateBusy} onClick={() => void confirmTemplate()}>应用模板</Button>}>
        <Tabs defaultValue="ground">
          <TabsList aria-label="模板分类"><TabsTrigger value="ground">直埋</TabsTrigger><TabsTrigger value="duct">排管包封</TabsTrigger><TabsTrigger value="air">隧道与桥架</TabsTrigger></TabsList>
          {['ground', 'duct', 'air'].map(group => <TabsContent key={group} value={group} className="study-template-grid">
            {templates.filter(option => (['tunnel', 'tray'].includes(option.id) ? 'air' : option.id.includes('duct') || option.id === 'backfill' ? 'duct' : 'ground') === group).map(option => {
              const thumbnail = thumbnails.data?.[option.id];
              const model = thumbnail?.status === 'fulfilled' ? thumbnail.value : undefined;
              const previewError = thumbnail?.status === 'rejected' ? message(thumbnail.reason) : undefined;
              return <Button key={option.id} variant={templateId === option.id ? 'primary' : 'outline'} className="study-template-option"
                aria-pressed={templateId === option.id} disabled={templateBusy} onClick={() => setTemplateId(option.id)}>
                {model && <SectionThumbnail document={model} sectionId={model.sections[0].id} label={option.label} />}
                <span>{option.label}</span>
                {previewError && <span className="study-template-error">{previewError}</span>}
              </Button>;
            })}
            {group === 'air' && cable && cable.cores.length > 1 && <span>当前三芯模板适用于地下敷设。</span>}
          </TabsContent>)}
        </Tabs>
        <label className="flex items-center gap-2"><Checkbox checked={preserveSoil && !['tunnel', 'tray'].includes(templateId)}
          disabled={templateBusy || ['tunnel', 'tray'].includes(templateId)}
          onCheckedChange={value => setPreserveSoil(value === true)} />保留地下模板中的现有土层</label>
        {['tunnel', 'tray'].includes(templateId) && <p className="text-muted-foreground">隧道和桥架没有地下土层，应用模板会移除现有土层。</p>}
        <NumberField label="中心埋深" unit="m" value={templateDepth} min={0} minExclusive required precision={3} onCommit={setTemplateDepth} inputRef={templateDepthInput} disabled={templateBusy} submitOnEnter />
        {templateId !== 'three_core_buried_single' && <NumberField label="相邻中心距（留空用模板值）" unit="m"
          value={templateSpacing} min={0} minExclusive precision={3} onCommit={setTemplateSpacing}
          inputRef={spacingInput} disabled={templateBusy} submitOnEnter />}
        {templateId.includes('duct') && <NumberField label="管内径 / 电缆外径" unit="倍" value={clearanceRatio}
          min={1} minExclusive required precision={2} onCommit={setClearanceRatio}
          inputRef={clearanceInput} disabled={templateBusy} submitOnEnter />}
        {templateId === 'three_core_ducts_custom' && <div className="grid gap-2">
          <div className="grid grid-cols-2 gap-2">
            <NumberField label="排管行数" unit="行" value={ductGrid.rows} min={1} max={6} integer precision={0} onCommit={value => resizeDuctGrid('rows', value)} disabled={templateBusy} />
            <NumberField label="排管列数" unit="列" value={ductGrid.columns} min={1} max={6} integer precision={0} onCommit={value => resizeDuctGrid('columns', value)} disabled={templateBusy} />
          </div>
          <p className="text-muted-foreground">已选 {ductGrid.occupied_cells.length} / 9 个穿缆孔，其余为备用空管。</p>
          <div role="group" aria-label="穿缆孔位" className="grid gap-1">
            {Array.from({ length: ductGrid.rows }, (_, row) => <div className="flex gap-1" key={row}>
              {Array.from({ length: ductGrid.columns }, (_, column) => {
                const occupied = ductGrid.occupied_cells.some(cell => cell[0] === row && cell[1] === column);
                return <Toggle key={column} variant="outline" size="sm" pressed={occupied} disabled={templateBusy || (!occupied && ductGrid.occupied_cells.length >= 9)}
                  aria-label={`第 ${row + 1} 行，第 ${column + 1} 列`} onPressedChange={pressed => setDuctGrid(previous => ({
                    ...previous,
                    occupied_cells: pressed
                      ? [...previous.occupied_cells, [row, column]]
                      : previous.occupied_cells.filter(cell => cell[0] !== row || cell[1] !== column),
                  }))}>
                  {row + 1}·{column + 1}
                </Toggle>;
              })}
            </div>)}
          </div>
        </div>}
        {templateError && <StudyErrorState title="敷设模板未应用" description={templateError} />}
      </Dialog>
      {(kind === "cable" ? document.cable_types : document.sections).length >
        1 && (
        <Select
          label={kind === "cable" ? "电缆型号" : "敷设截面"}
          value={kind === "cable" ? cable?.id : section?.id}
          options={(kind === "cable"
            ? document.cable_types
            : document.sections
          ).map((item) => ({ value: item.id, label: item.label, group: kind === "cable" ? "电缆型号" : "敷设截面" }))}
          onChange={(id) => {
            setChosen(id);
            setLayer(null);
            selectSection(null);
          }}
        />
      )}
      {kind === "cable" ? (
        <CableSection
          key={cable?.id}
          cableType={cable || null}
          materials={document.materials}
          state={historical ? "historical" : cable ? "success" : "empty"}
          editable={editable}
          selectedObject={layer}
          onCommand={command}
          isLocked={(target) =>
            isLocked(context.workspace.locks, cablePath(cable.id, target))
          }
          onSelectionChange={(target) => {
            setLayer(target);
            if (!target || !cable) return;
            const path = cablePath(cable.id, target);
            onSelect({
              id: path,
              title: target.role,
              fields: [
                {
                  path,
                  label: target.role === "conductor" ? "导体外径" : "层厚度",
                  unit: "mm",
                  scale: 1000,
                  precision: 3,
                },
              ],
              groups: [],
            });
          }}
          onDimensionChange={(edit) => {
            if (!editable || !cable) throw new ApiError(409, "当前输入只读");
            const path = cablePath(cable.id, edit.target);
            if (isLocked(context.workspace.locks, path))
              throw new ApiError(423, "尺寸已锁定");
            context.editDomainValue(path, edit.valueM, "cable");
          }}
        />
      ) : kind === "scene" ? (
        <StudyGeometry
          document={document}
          sectionId={section?.id || ""}
          historical={historical}
          readOnly={readOnly}
          selected={sectionSelection || null}
          onSelect={selectSection}
          run={run} fieldCase={fieldCase} viewportRef={viewportRef} onExport={onExport} preview={preview} onPropose={onPropose}
        />
      ) : (
        <LayingSection
          key={section?.id}
          annotations={annotations}
          preview={preview} onPropose={onPropose} run={run} fieldCase={fieldCase}
          document={document}
          sectionId={section?.id || ""}
          state={historical ? "historical" : section ? "success" : "empty"}
          editable={editable}
          selectedObject={sectionSelection || null}
          onSelectionChange={selectSection}
          onCommand={command}
          canUndo={context.canUndo}
          canRedo={context.canRedo}
          objectTools={(currentSection, _trial, commit) => <SectionObjectDialog document={document} section={currentSection} commit={commit} />}
          onArrange={(currentSection, command, target, selected) => arrangeSection(document, currentSection, command, target, selected)}
          onCircuitCommand={editCircuit}
          isLocked={(field) => {
            if (!section) return true;
            const path = sectionPath(section, field), locks = context.workspace.locks;
            return isLocked(locks, path) || Array.isArray(locks) && locks.some(lock => typeof lock === 'string' && lock.startsWith(path + '/'));
          }}
          onChange={(next, edit) => {
            if (!editable || !section) throw new ApiError(409, "当前敷设只读");
            const paths = edit.fields.map((field) =>
              sectionPath(section, field),
            );
            if (paths.some((path) => isLocked(context.workspace.locks, path)))
              throw new ApiError(423, "整组画布改动包含锁定字段");
            let updated = document;
            const temporary = {
              ...document,
              sections: document.sections.map((item) =>
                item.id === next.id ? next : item,
              ),
            };
            for (const path of paths)
              updated = change(updated, path, at(temporary, path));
            editDocument(updated, "section", paths);
          }}
        />
      )}
    </div>
  );
}
