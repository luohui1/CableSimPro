"""Collection edits for a detached installation draft. Lengths are SI metres."""
from copy import deepcopy
from math import hypot
from typing import Annotated, Literal
from uuid import uuid4

from fastapi import HTTPException
from pydantic import Field, TypeAdapter, ValidationError

from cablesim_sdk.environment import Backfill, SoilLayer
from cablesim_sdk.validation import validation_error
from backend.schemas import StrictModel
from .guards import pointer
from .models import CableType, Circuit, Enclosure, Placement


class CircuitOperation(StrictModel):
    op: Literal['duplicate_circuit', 'remove_circuit']
    section_id: str
    circuit_id: str


class AddCircuit(StrictModel):
    op: Literal['add_circuit']
    section_id: str
    unit: Literal['m']
    circuit: Circuit
    placements: list[Placement] = Field(min_length=1)
    load_currents: dict[str, Annotated[float, Field(ge=0)]]


class RemoveObject(StrictModel):
    op: Literal['remove_backfill', 'remove_soil_layer', 'remove_duct']
    section_id: str
    object_id: str


class AddBackfill(StrictModel):
    op: Literal['add_backfill']
    section_id: str
    unit: Literal['m']
    value: Backfill


class AddSoilLayer(StrictModel):
    op: Literal['add_soil_layer']
    section_id: str
    unit: Literal['m']
    value: SoilLayer


class AddDuct(StrictModel):
    op: Literal['add_duct']
    section_id: str
    unit: Literal['m']
    value: Enclosure


SectionOp = Annotated[AddCircuit | CircuitOperation | RemoveObject | AddBackfill | AddSoilLayer | AddDuct, Field(discriminator='op')]
SECTION_OPS = TypeAdapter(Annotated[list[SectionOp], Field(min_length=1, max_length=24)])


def find(items, identity, label):
    item = next((value for value in items if value['id'] == identity), None)
    if item is None:
        raise HTTPException(422, f'{label}不存在：{identity}')
    return item


def add_circuit(document, section, operation):
    circuit = operation.circuit.model_dump(mode='json')
    cable_ids = {item['id'] for item in circuit['cables']}
    existing = {cable['id'] for loop in document['circuits'] for cable in loop['cables']}
    if any(loop['id'] == circuit['id'] for loop in document['circuits']) or existing & cable_ids:
        raise HTTPException(422, '新增回路和电缆须使用新的 ID。')
    placements = [item.model_dump(mode='json') for item in operation.placements]
    if len(placements) != len(cable_ids) or {p['cable'] for p in placements} != cable_ids:
        raise HTTPException(422, '每根新增电缆须提供一个坐标。')
    loads = {item['id']: item for item in document['load_cases']}
    if set(operation.load_currents) != loads.keys():
        raise HTTPException(422, '请为每个现有负荷工况提供新增回路电流（A）。')
    for placement in placements:
        if placement['enclosure'] is not None:
            enclosure = find(section['enclosures'], placement['enclosure'], '构筑物')
            enclosure['contains'].append(placement['cable'])
    for load_id, amps in operation.load_currents.items():
        loads[load_id]['currents'][circuit['id']] = amps
    document['circuits'].append(circuit)
    section['placements'].extend(placements)


def circuit_operation(document, section, operation):
    circuit = find(document['circuits'], operation.circuit_id, '回路')
    ids = {item['id'] for item in circuit['cables']}
    placements = [p for p in section['placements'] if p['cable'] in ids]
    if not placements:
        raise HTTPException(422, '该截面中没有此回路。')
    if operation.op == 'remove_circuit':
        if len(document['circuits']) == 1:
            raise HTTPException(422, '至少保留一个回路。')
        for item in document['sections']:
            if not any(p['cable'] not in ids for p in item['placements']):
                raise HTTPException(422, f'删除后「{item["label"]}」没有电缆，请先在该截面放置其他回路。')
            item['placements'] = [p for p in item['placements'] if p['cable'] not in ids]
            for enclosure in item['enclosures']:
                enclosure['contains'] = [cid for cid in enclosure['contains'] if cid not in ids]
        document['circuits'].remove(circuit)
        mapping = dict.fromkeys(ids | {circuit['id']})
    else:
        suffix = uuid4().hex[:12]
        new_id = f'circuit/{suffix}'
        mapping = {circuit['id']: new_id}
        clone = deepcopy(circuit)
        clone.update(id=new_id, label=f'{circuit["label"]} · 副本')
        for i, cable in enumerate(clone['cables'], 1):
            new_cable_id = f'cable/{suffix}-{i}'
            mapping[cable['id']] = new_cable_id
            cable['id'] = new_cable_id
        types = {t['id']: CableType.model_validate(t).radius() for t in document['cable_types']}
        radii = {c['id']: types[item['cable_type']] for item in document['circuits'] for c in item['cables']}
        attached = [e for e in section['enclosures'] if ids.intersection(e['contains'])]
        right = max(
            [p['x'] + radii[p['cable']] for p in section['placements']]
            + [e['x'] + (e['outer_diameter'] or e['width'] or 0)/2 for e in section['enclosures']])
        left = min(
            [p['x'] - radii[p['cable']] for p in placements]
            + [e['x'] - (e['outer_diameter'] or e['width'] or 0)/2 for e in attached])
        shift = right - left + .05
        enclosures = {}
        for i, enclosure in enumerate(attached, 1):
            new_enclosure_id = f'enclosure/{suffix}-{i}'
            enclosures[enclosure['id']] = new_enclosure_id
            section['enclosures'].append({**enclosure, 'id': new_enclosure_id, 'x': enclosure['x'] + shift,
                'contains': [mapping[cid] for cid in enclosure['contains'] if cid in ids]})
        for placement in placements:
            new_cable_id = mapping[placement['cable']]
            section['placements'].append({**placement, 'cable': new_cable_id, 'x': placement['x'] + shift,
                'enclosure': enclosures.get(placement['enclosure'])})
            for axis in ('x', 'z'):
                document['provenance'][pointer('sections', section['id'], 'placements', new_cable_id, axis)] = {
                    'kind': 'user', 'reference': '复制回路布置；在原对象右侧留 50 mm 编辑间隔。', 'reviewed': False}
        document['circuits'].append(clone)
    for load in document['load_cases']:
        for key in ('currents', 'profile', 'base_current'):
            for old, new in mapping.items():
                if old in load[key]:
                    if new is None:
                        del load[key][old]
                    else:
                        load[key][new] = deepcopy(load[key][old])
                        source = document['provenance'].get(pointer('load_cases', load['id'], key, old))
                        if source:
                            document['provenance'][pointer('load_cases', load['id'], key, new)] = source


def apply_section_ops(document, args):
    try:
        operations = SECTION_OPS.validate_python(args)
    except ValidationError as error:
        raise HTTPException(422, validation_error(error, 'SECTION_OP_INVALID')) from None
    result = deepcopy(document)
    for operation in operations:
        section = find(result['sections'], operation.section_id, '截面')
        layers, enclosures = section['soil_layers'], section['enclosures']
        if isinstance(operation, AddCircuit):
            add_circuit(result, section, operation)
        elif isinstance(operation, CircuitOperation):
            circuit_operation(result, section, operation)
        elif isinstance(operation, RemoveObject):
            if operation.op == 'remove_backfill':
                find([section['backfill']] if section['backfill'] else [], operation.object_id, '回填区')
                section['backfill'] = None
            elif operation.op == 'remove_soil_layer':
                removed = find(layers, operation.object_id, '土层')
                index = layers.index(removed)
                layers.remove(removed)
                if index < len(layers):
                    layers[index]['top_z'] = removed['top_z']
            else:
                duct = find(enclosures, operation.object_id, '排管')
                if duct['type'] != 'duct':
                    raise HTTPException(422, '请选择排管。')
                enclosures.remove(duct)
                for placement in section['placements']:
                    if placement['enclosure'] == duct['id']:
                        placement['enclosure'] = None
        else:
            value = operation.value.model_dump(mode='json')
            material = find(result['materials'], value['material'], '材料')
            if not material.get('thermal_resistivity'):
                raise HTTPException(422, '所选材料须提供正的热阻率（K·m/W）。')
            if isinstance(operation, AddBackfill):
                if section['backfill'] or section['kind'] != 'ground' or value['z'] + value['height']/2 > 1e-12:
                    raise HTTPException(422, '仅可在地下截面内添加一个完全埋入地表的回填区。')
                section['backfill'] = value
            elif isinstance(operation, AddSoilLayer):
                top = layers[-1]['bottom_z'] if layers else 0
                if section['kind'] != 'ground' or abs(value['top_z'] - top) > 1e-12:
                    raise HTTPException(422, f'土层须由既有下边界 {top:g} m 向下连续添加。')
                layers.append(value)
            else:
                inner, outer = value['inner_diameter'], value['outer_diameter']
                if value['type'] != 'duct' or value['contains'] or not inner or not outer or inner >= outer:
                    raise HTTPException(422, '独立排管须为空孔，且外径大于内径。')
                if section['kind'] == 'ground' and value['z'] + outer/2 > 1e-12:
                    raise HTTPException(422, '排管上缘不能越过地表。')
                if any(hypot(value['x']-e['x'], value['z']-e['z']) < (outer+e['outer_diameter'])/2-1e-12
                       for e in enclosures if e['type'] == 'duct' and e['outer_diameter']):
                    raise HTTPException(422, '排管与已有排管重叠。')
                enclosures.append(value)
    return result
