import { moveSelection, sectionGeometry } from './section-geometry';
import type { DomainDocument, Section, SectionCommand, SectionSelection } from './types';

export function arrangeSection(document: DomainDocument, section: Section, command: SectionCommand, selection: NonNullable<SectionSelection>, selected = [selection] as readonly NonNullable<SectionSelection>[]) {
  const enclosure = section.enclosures?.find(item => item.id === selection.id);
  if (command === 'delete') {
    if (selection.kind === 'backfill') return { section: { ...section, backfill: null }, fields: ['backfill'] };
    if (selection.kind === 'soil') {
      const layers = [...(section.soil_layers || [])];
      const index = layers.findIndex(item => item.id === selection.id);
      const [removed] = layers.splice(index, 1);
      if (layers[index]) layers[index] = { ...layers[index], top_z: removed.top_z };
      return { section: { ...section, soil_layers: layers }, fields: ['soil_layers'] };
    }
    if (enclosure) return {
      section: { ...section, enclosures: section.enclosures?.filter(item => item.id !== enclosure.id),
        placements: section.placements.map(item => item.enclosure === enclosure.id ? { ...item, enclosure: null } : item) },
      fields: ['enclosures', ...section.placements.filter(item => item.enclosure === enclosure.id).map(item => `placements.${item.cable}.enclosure`)],
    };
  }
  if (command === 'duplicate' && enclosure?.type === 'duct') {
    const x = Math.max(...(section.enclosures || []).filter(item => item.type === 'duct')
      .map(item => item.x + item.outer_diameter! / 2), ...sectionGeometry(document, section).cables.map(item => item.x + item.shape.radiusM));
    const copy = { ...enclosure, id: `enclosure/${crypto.randomUUID()}`, x: x + enclosure.outer_diameter! / 2, contains: [] };
    return { section: { ...section, enclosures: [...(section.enclosures || []), copy] }, fields: ['enclosures'] };
  }
  if (command === 'align' && enclosure) {
    if (selected.length > 1) {
      const fields = new Set<string>();
      let next = section;
      for (const target of selected.slice(1)) {
        const item = section.enclosures?.find(entry => entry.id === target.id);
        if (!item || item.type !== enclosure.type) throw Error('请选择同类构筑物进行水平对齐。');
        const result = moveSelection(next, target, { x: 0, z: enclosure.z - item.z }, true);
        next = result.section;
        result.fields.forEach(field => fields.add(field));
      }
      return { section: next, fields: [...fields] };
    }
    const datum = section.enclosures?.find(item => item.id !== enclosure.id && item.type === enclosure.type);
    if (!datum) throw Error('需要另一座同类构筑物作为水平对齐基准。');
    return moveSelection(section, selection, { x: 0, z: datum.z - enclosure.z }, true);
  }
  const circuit = document.circuits.find(item => item.cables.some(cable => cable.id === selection.id));
  const cables = sectionGeometry(document, section).cables;
  const group = cables.filter(item => selected.length > 1 ? selected.some(target => target.id === item.id) : circuit?.cables.some(cable => cable.id === item.id));
  if (!['parallel', 'trefoil', 'align'].includes(command) || group.length < 2) {
    throw Error('请选中至少两根电缆，或单选一个含多根电缆的回路。');
  }
  if (command === 'trefoil' && (group.length !== 3 || new Set(group.map(item => item.phase)).size !== 3)) {
    throw Error('品字形需要选中三个不同相的电缆。');
  }
  group.sort((a, b) => command === 'trefoil' ? a.phase.localeCompare(b.phase) : a.x - b.x || a.phase.localeCompare(b.phase));
  const anchor = group.find(item => item.id === selection.id)!;
  const center = group.reduce((total, item) => total + item.x, 0) / group.length;
  const radius = (item: typeof anchor) => {
    const duct = section.enclosures?.find(entry => entry.id === item.enclosure && entry.type === 'duct');
    return duct?.outer_diameter ? duct.outer_diameter / 2 : item.shape.radiusM;
  };
  const spacing = Math.max(2 * Math.max(...group.map(radius)),
    Math.min(...group.flatMap((first, i) => group.slice(i + 1).map(second => Math.hypot(first.x - second.x, first.z - second.z)))));
  const depth = Math.min(...group.map(item => item.z));
  const offsets = command === 'trefoil' ? [[0, Math.sqrt(3) / 2], [-.5, 0], [.5, 0]]
    : group.map((_, index) => [index - (group.length - 1) / 2, 0]);
  const fields = new Set<string>();
  let next = section;
  group.forEach((item, index) => {
    const [x, z] = offsets[index];
    const result = moveSelection(next, { kind: 'cable', id: item.id }, {
      x: command === 'align' ? 0 : center + x * spacing - item.x,
      z: (command === 'align' ? anchor.z : depth + z * spacing) - item.z,
    }, !!item.enclosure && section.enclosures?.find(entry => entry.id === item.enclosure)?.type === 'duct');
    next = result.section;
    result.fields.forEach(field => fields.add(field));
  });
  return { section: next, fields: [...fields] };
}
