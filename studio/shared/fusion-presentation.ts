// Presentation only. Exact tool arguments and saved SI evidence keep their original values and identities.
export function displayQuantity(value: number, unit?: string | null): { value: number; unit: string | null } {
  if (['ohm/m', 'Ω/m'].includes(unit ?? '') && Number.isFinite(value)) {
    return { value: Number(displayNumber(value * 1000)), unit: 'Ω/km' };
  }
  return { value, unit: unit === 'ohm/km' ? 'Ω/km' : unit && unit !== '1' ? unit : null };
}

export function quantityValue(value: number | null | undefined, unit?: string | null): string {
  if (value == null || !Number.isFinite(value)) return '—';
  if (unit === 'Ω/km' || unit === 'Ω/m' || unit === 'ohm/km') return value.toExponential(3);
  const digits = unit === 'W/m' ? 2 : ['A', '°C', 'K'].includes(unit ?? '') ? 1 : undefined;
  return digits === undefined ? String(Number(value.toPrecision(4))) : value.toFixed(digits);
}

export function quantityText(value: number | null | undefined, unit?: string | null): string {
  if (value == null || !Number.isFinite(value)) return '—';
  const shown = displayQuantity(value, unit);
  return [quantityValue(shown.value, shown.unit), shown.unit].filter(Boolean).join(' ');
}

const QUANTITY_NAMES: Record<string, string> = {
  ampacity: '允许电流', conductor_temperature: '导体温度', sheath_temperature: '护套温度',
  surface_temperature: '表面温度', temperature_margin: '温度余量', ac_resistance: '交流电阻',
  dc_resistance: '直流电阻', capacitance: '电容', 'losses.total': '总损耗',
  'losses.conductor': '导体损耗', 'losses.sheath': '护套损耗', 'losses.dielectric': '介质损耗',
  'losses.armour': '铠装损耗', current: '负荷电流',
  'loss_factor.sheath': '护套损耗因数', 'thermal_resistance.external': '外部热阻',
  'thermal_resistance.insulation': '绝缘热阻', 'thermal_resistance.oversheath': '外护套热阻',
  'x-cablesim.iec60287.current': '负荷电流', 'x-cablesim.iec60287.temperature_rise.mutual': '互热温升',
  'x-cablesim.iec60287.thermal_resistance.duct_air': '管内空气热阻',
  'x-cablesim.iec60287.thermal_resistance.duct_wall': '管壁热阻',
};

export function quantityName(key?: string, title?: string): string {
  return QUANTITY_NAMES[key ?? ''] || title || '计算量';
}

/** Older conversations stored presentation rows as text. Normalize them at render time too. */
export function engineeringRow<T extends {label:string; value:string}>(row: T): T {
  const label = row.label.split(' · ').map(part => {
    if (/^case-\d+$/.test(part)) return caseName(part);
    if (/^(?:cable|circuit)\//.test(part)) return entityName(part);
    return quantityName(part,conditionName(part));
  }).join(' · ');
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s+(A|°C|K|W\/m|Ω\/km|Ω\/m|ohm\/m|ohm\/km)$/i.exec(row.value);
  return {...row,label,value:match ? quantityText(Number(match[1]),match[2]) : row.value};
}

export function caseName(id?: string, label?: string): string {
  if (label && label !== id) return label;
  const index = /^case-(\d+)$/.exec(id ?? '');
  return index ? `工况 ${Number(index[1]) + 1}` : id ? '保存工况' : '';
}

export function entityName(id?: string, label?: string): string {
  if (!id) return label ?? '';
  const match = /^(circuit|cable)\/(.*?)(?:-([ABC]))?$/.exec(id);
  if (label && label !== id && !/^(circuit|cable)\//.test(label)) return label;
  if (!match) return id.includes('/') ? '计算对象' : id;
  const [, kind, key, phase] = match;
  const number = /^(?:c|template)(\d+)$/.exec(key);
  return [number ? `回路 ${number[1]}` : kind === 'circuit' ? '回路' : '电缆', phase ? `${phase} 相` : ''].filter(Boolean).join(' · ');
}

export function conditionName(condition?: string): string {
  return condition ? engineeringText(condition) : '';
}

export const runStatusNames: Record<string, string> = {
  succeeded: '已完成', partial: '部分完成', failed: '失败', interrupted: '已中断', cancelled: '已取消',
  running: '运行中', queued: '排队中', not_run: '未运行', not_applicable: '不适用',
};

export function parameterField(path: string): { label: string; unit?: string; offset?: number } {
  if (/^\/input\/materials\/\d+\/thermal_resistivity$/.test(path)) return {label: '土壤热阻率', unit: 'K·m/W'};
  const key = path.split('/').at(-1);
  if (key === 'surface_temperature') return {label: '地表温度', unit: '°C', offset: -273.15};
  if (key === 'depth') return {label: '中心埋深', unit: 'm'};
  if (key === 'spacing') return {label: '排列间距', unit: 'm'};
  if (key === 'current') return {label: '负荷电流', unit: 'A'};
  if (key === 'thermal_resistivity') return {label: '热阻率', unit: 'K·m/W'};
  return {label: path.startsWith('/') ? '扫描参数' : path};
}

export function parameterSummary(path: string, value: unknown): string {
  const field = parameterField(path);
  return typeof value === 'number' ? `${field.label} ${quantityText(value + (field.offset ?? 0), field.unit)}` : field.label;
}

/** Remove only binary conversion noise; do not reduce meaningful saved precision. */
export function displayNumber(value: number): string {
  if (!Number.isFinite(value) || Number.isInteger(value)) return String(value);
  const shorter = Number(value.toPrecision(15));
  return String(Math.abs(value - shorter) <= Math.abs(value) * Number.EPSILON ? shorter : value);
}

/** Known method enums have engineering meanings. Never invent labels for unknown facts or alter source quotations. */
export function engineeringText(text: string): string {
  return text
    .replace(/(?<![\w.-])eddy\s*=\s*ignored(?![\w.-])/g, '护套涡流损耗按方法声明忽略')
    .replace(/(?<![\w.-])rating-simultaneous(?![\w.-])/g, '全回路共同能力')
    .replace(/(?<![\w.-])rating(?![\w.-])/g, '单回路能力')
    .replace(/(?<![\w.-])operating(?![\w.-])/g, '给定负荷运行点');
}

/** Review text uses the same resistance display as result cards, while the platform proposal remains untouched. */
export function proposalValueText(value: unknown, unit?: string | null): string {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'number') {
    const shown = displayQuantity(value, unit);
    return displayNumber(shown.value) + (shown.unit ? ` ${shown.unit}` : '');
  }
  const text = typeof value === 'string' ? value : typeof value === 'boolean' ? (value ? '是' : '否') : JSON.stringify(value);
  return unit && unit !== '1' ? `${text} ${unit}` : text;
}

export interface ReviewChange { part: string; field: string; label: string; before: string; after: string }

/** Pure identity/hash rows stay available in trace details, rather than being repeated as engineering changes. */
export function isTraceChange(change: Pick<ReviewChange, 'field' | 'label'>): boolean {
  return /(?:标识|SHA\s*256|保存路径|存储路径|固定版本与保存修订|(?:原件|预览|内容|输入|输出|文件|来源)摘要)/i.test(change.label)
    || /\/(?:[\w]*_id|id|sha256|[\w]*_digest|content_sha256)$/.test(change.field);
}
