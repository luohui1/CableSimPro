"""Type branches and human publication over immutable research evidence.

Draft facts remain workspace documents. Published payloads extend assembly assets;
this service formats saved outputs and never performs engineering calculations.
"""
from copy import deepcopy
import json
import getpass
import re
import base64
from datetime import date
from math import isfinite
from typing import Literal
from uuid import UUID, uuid4
from threading import Lock
from contextlib import nullcontext

from fastapi import APIRouter, Header, HTTPException, Query, Request
from fastapi.responses import Response
from hashlib import sha256
from pydantic import Field, field_validator, model_validator, ValidationError
from jsonschema import Draft202012Validator
from ..plugin_host.registry import PluginHostError

from ..domain.models import CableType, DomainDocument
from ..foundation.contracts import AssetRef, AssetRelease, SourceReference
from ..schemas import StrictModel
from .workspace import fingerprint, stamp
from .rating_table import is_rating_table, rating_rows


from .type_specification import CHANNELS, CHANNEL_NAMES, CHAPTERS, clean_name, render_specification


class Branch(StrictModel):
    expected_revision: int = Field(ge=1)
    request_id: UUID
    name: str = Field(min_length=1, max_length=80)
    document: DomainDocument | None = None

    @field_validator('name')
    @classmethod
    def nonblank(cls, value):
        if not value.strip():
            raise ValueError('请输入方案名称。')
        return value.strip()


class Adopt(StrictModel):
    expected_revision: int = Field(ge=1)
    request_id: UUID


class MeasuredValue(StrictModel):
    core: str | None = None
    role: Literal['conductor', 'insulation', 'conductor_screen', 'insulation_screen', 'metallic_screen', 'metallic_sheath', 'bedding', 'separator', 'armour', 'oversheath']
    quantity: Literal['r20', 'minimum_thickness', 'maximum_thickness', 'mean_thickness', 'minimum_tape_thickness', 'mean_wire_diameter', 'screen_area', 'minimum_overlap']
    value: float = Field(ge=0, allow_inf_nan=False)
    unit: Literal['mm', 'mm2', 'ohm/km', '%']

    @model_validator(mode='after')
    def physical_unit(self):
        expected = {'r20': 'ohm/km', 'screen_area': 'mm2', 'minimum_overlap': '%'}.get(self.quantity, 'mm')
        maximum = {'ohm/km': 1000, 'mm2': 10000, '%': 100, 'mm': 500}[expected]
        if self.unit != expected or self.value > maximum or (self.value == 0 and self.quantity != 'minimum_overlap'):
            raise ValueError('请按字段所列单位填写有效实测值，不能将标准限值作为实测值。')
        return self


class MeasurementReport(StrictModel):
    filename: str = Field(min_length=1, max_length=180)
    content_base64: str = Field(min_length=1, max_length=12_000_000)


class SaveMeasurements(Adopt):
    origin: Literal['manufacturer', 'teaching']
    sample_id: str = Field(min_length=1, max_length=120)
    measured_on: date
    method: str = Field(min_length=1, max_length=500)
    reference: str = Field(min_length=1, max_length=1000)
    values: list[MeasuredValue] = Field(min_length=1, max_length=100)
    report: MeasurementReport | None = None
    acknowledge_measured: Literal[True]

    @model_validator(mode='after')
    def sample_record(self):
        if self.measured_on > date.today() or any(not s.strip() for s in (self.sample_id, self.method, self.reference)):
            raise ValueError('请填写样品编号、测量方法和出处；测量日期不能在未来。')
        keys = [(v.core, v.role, v.quantity) for v in self.values]
        if len(set(keys)) != len(keys):
            raise ValueError('同一层同一物性只能录入一次，请修改已有数值。')
        for value in self.values:
            if value.quantity == 'minimum_thickness':
                upper = next((v.value for v in self.values if v.core == value.core and v.role == value.role and v.quantity == 'maximum_thickness'), None)
                if upper is not None and value.value > upper:
                    raise ValueError('同一试样最薄点不能大于最大厚度，请核对记录。')
        return self


class GenerateSpecification(Adopt):
    audience: Literal['customer', 'internal'] = 'customer'
    scope_acknowledged: Literal[True]


class BindResource(Adopt):
    operation: Literal['bind_resource'] = 'bind_resource'
    role: Literal['material', 'standard']
    target_id: str = Field(min_length=1, max_length=200)
    resource_id: UUID | None = None


class MigrateResources(Adopt):
    operation: Literal['migrate_resource_bindings'] = 'migrate_resource_bindings'


class MaterialBindingItem(StrictModel):
    target_id: str = Field(min_length=1, max_length=200)
    resource_id: UUID


class PreviewMaterialBindings(StrictModel):
    expected_revision: int = Field(ge=1)
    items: list[MaterialBindingItem] = Field(min_length=1, max_length=128)

    @model_validator(mode='after')
    def unique_targets(self):
        if len({item.target_id for item in self.items}) != len(self.items):
            raise ValueError('同一设计材料只能选择一个资源版本。')
        return self


class ConfirmMaterialBindings(PreviewMaterialBindings):
    request_id: UUID
    operation: Literal['bind_material_batch'] = 'bind_material_batch'
    preview_digest: str = Field(pattern=r'^[a-f0-9]{64}$')
    reviewed_targets: list[str] = Field(min_length=1, max_length=128)
    human_confirmed: Literal[True]


class AdoptMaterialValue(Adopt):
    operation: Literal['adopt_material_value'] = 'adopt_material_value'
    material_id: str = Field(pattern=r'^material/[A-Za-z0-9_-]+$')
    property: str = Field(min_length=1, max_length=80)
    resource_id: UUID
    content_sha256: str = Field(pattern=r'^[a-f0-9]{64}$')


class NewType(StrictModel):
    request_id: UUID
    origin: Literal['library', 'standard', 'import', 'blank']
    name: str = Field(min_length=1, max_length=80)
    construction: Literal['single_core', 'three_core', 'four_core'] | None = None
    resource_id: UUID | None = None
    content_sha256: str | None = Field(default=None, pattern=r'^[a-f0-9]{64}$')
    proposal_id: UUID | None = None
    human_confirmed: bool = Field(default=False, strict=True)

    @model_validator(mode='after')
    def choice(self):
        self.name = self.name.strip()
        if not self.name:
            raise ValueError('name：请输入型号名称。')
        if self.origin == 'blank' and self.construction is None or self.origin == 'library' and (self.resource_id is None or self.content_sha256 is None) or self.origin in ('standard', 'import') and (self.proposal_id is None or self.content_sha256 is None):
            raise ValueError('origin：所选起点缺少结构、来源身份或内容摘要。')
        return self


class NewTypeProposal(StrictModel):
    request_id: UUID
    input: dict


class SaveTypeDocument(Adopt):
    operation: Literal['save_type_document'] = 'save_type_document'
    document: dict


def skeleton(construction, name):
    count = 1 if construction == 'single_core' else 3 if construction == 'three_core' else 4
    return {'schema_version': 'cablesim.type-draft/2' if count==4 else 'cablesim.type-draft/1', 'name': name,
        'materials': [{'id': 'material/conductor', 'label': '待选导体材料', 'category': 'conductor'},
                      {'id': 'material/insulation', 'label': '待选绝缘材料', 'category': 'insulation'}],
        'cable_types': [{'id': 'cable_type/design', 'label': name, 'construction': 'multi_core' if count==4 else construction,
            'rating': {'u0': None, 'u': None, 'max_conductor_temperature': {}},
            'cores': [{'id': f'core/{i+1}', 'x': None, 'z': None,
                'conductor': {'material': 'material/conductor', 'form': 'unspecified', 'nominal_area': None, 'diameter': None},
                'layers': [{'role': 'insulation', 'material': 'material/insulation', 'thickness': None}]} for i in range(count)],
            'common_layers': []}], 'circuits': [], 'sections': [], 'load_cases': [], 'criteria': {}, 'provenance': {}, 'measurements': []}


def structure_context(document):
    """Explicit unit-length display context; contains no operating load or environment."""
    if document['circuits']:
        return
    cable = document['cable_types'][0]
    document['circuits'] = [{'id': 'circuit/structure', 'label': '非运行结构查看', 'system': {'kind': 'dc', 'frequency': 0},
        'cable_type': cable['id'], 'cables': [{'id': 'cable/structure', 'phase': '+'}], 'bonding': {'kind': 'unspecified'}}]
    document['sections'] = [{'id': 'section/structure', 'label': '单位长度结构查看', 'kind': 'air', 'length': 1,
        'medium': {}, 'placements': [{'cable': 'cable/structure', 'x': 0, 'z': 0}], 'enclosures': [], 'soil_layers': [], 'backfill': None}]
    document['load_cases'] = [{'id': 'load/structure', 'kind': 'time_series', 'currents': {}, 'profile': {}, 'base_current': {}}]
    for path in ('/circuits/circuit~1structure', '/sections/section~1structure', '/load_cases/load~1structure'):
        document['provenance'][path] = {'kind': 'derived', 'reference': '单位长度结构查看上下文；无运行负荷、环境或接地方案，不作计算工况。', 'reviewed': False}


def imported_provenance(payload, cable):
    from backend.domain.guards import pointer
    result = {}
    for path, source in payload['sources'].items():
        if path == '/cable_type':
            result[pointer('cable_types', cable['id'])] = deepcopy(source)
            continue
        if not path.startswith('/cable_type/'):
            result[path] = deepcopy(source)
            continue
        parts = [part.replace('~1', '/').replace('~0', '~') for part in path.strip('/').split('/')[1:]]
        def member(items, token, key):
            if token.isdecimal():
                return items[int(token)]
            matches = [item for item in items if item.get(key) == token]
            if len(matches) != 1:
                raise ValueError('no unique structural source target')
            return matches[0]
        try:
            if 'cores' in parts:
                index = parts.index('cores') + 1
                core = member(cable['cores'], parts[index], 'id')
                parts[index] = core['id']
                if 'layers' in parts:
                    index = parts.index('layers') + 1
                    if index < len(parts):
                        parts[index] = member(core['layers'], parts[index], 'role')['role']
            elif 'common_layers' in parts:
                index = parts.index('common_layers') + 1
                if index < len(parts):
                    parts[index] = member(cable['common_layers'], parts[index], 'role')['role']
            result[pointer('cable_types', cable['id'], *parts)] = deepcopy(source)
        except (ValueError, IndexError, KeyError):
            from .type_specification import LAYER_NAMES
            labels = {'diameter':'外径', 'thickness':'厚度', 'conductor_class':'导体类别', 'r20':'20 °C 直流电阻', 'nominal_area':'标称截面'}
            role = next((LAYER_NAMES[p] for p in parts if p in LAYER_NAMES), '结构对象')
            field = labels.get(parts[-1], '来源对应字段')
            if 'cores' in parts:
                core_token = parts[parts.index('cores') + 1] if parts.index('cores') + 1 < len(parts) else ''
                number = next((i + 1 for i, item in enumerate(cable['cores']) if core_token in (item['id'], str(i))), None)
                role = (f'芯 {number}' if number else '资料声明的线芯') + ' · ' + role
            elif 'common_layers' in parts:
                role = '公共层 · ' + role
            raise HTTPException(422, {'code':'TYPE_SOURCE_TARGET_MISSING',
                'message':f'“{payload.get("name", cable.get("label", "所选型号"))}”的{role} · {field}来源未对应到唯一结构对象，请核对资料结构后重新批准。',
                'fields':[{'object':role, 'label':field, 'field':path, 'reference':source.get('reference')}],
                'repair_url':'/resources/cables/imports'}) from None
    if payload.get('specification'):
        for core in cable['cores']:
            for field, suffix in [('conductor_diameter', ('conductor','diameter')), ('r20', ('conductor','r20')), ('insulation_thickness', ('layers','insulation','thickness'))]:
                fact = payload['specification']['values'].get(field)
                if fact:
                    result[pointer('cable_types',cable['id'],'cores',core['id'],*suffix)] = deepcopy(payload['sources'][fact['source']])
    return result


def candidate_design_document(payload, name):
    """Copy fixed catalogue facts into an independent draft; retain every unknown."""
    if payload.get('cable_type'):
        document = skeleton(payload['cable_type']['construction'], name)
        document['cable_types'] = [deepcopy(payload['cable_type'])]
        document['materials'] = deepcopy(payload['materials'])
    else:
        spec = payload['specification']
        if not 1 <= spec['cores'] <= 16:
            raise HTTPException(422, '当前资料草稿入口覆盖 1 至 16 芯；超出范围的结构尚未覆盖。')
        document = skeleton({1: 'single_core', 3: 'three_core'}.get(spec['cores'], 'four_core'), name)
        cable = document['cable_types'][0]
        if spec['cores'] not in (1, 3, 4):
            # Domain/1 already has multi_core and type-draft/2 permits unknown
            # coordinates. Copy empty core records only; never arrange cores
            # or infer conductor diameters/phase roles from their count.
            template = cable['cores'][0]
            cable['cores'] = [{**deepcopy(template), 'id': f'core/{index + 1}'}
                              for index in range(spec['cores'])]
        cable['rating'].update(u0=spec['u0_v'], u=spec['voltage_v'], um=spec.get('um_v'))
        document['materials'][0].update(label='铜' if spec['conductor'].startswith('copper') else '铝', standard_kind=spec['conductor'])
        for core in cable['cores']:
            core['conductor']['nominal_area'] = spec['area_m2']
            for key, target, field in [('conductor_diameter', core['conductor'], 'diameter'), ('insulation_thickness', core['layers'][0], 'thickness')]:
                if key in spec['values']:
                    target[field] = spec['values'][key]['value']
            if 'r20' in spec['values']:
                fact = spec['values']['r20']
                core['conductor']['r20'] = fact['value']
                core['conductor']['r20_basis'] = 'manufacturer_limit' if fact['basis'] in ('manufacturer', 'standard_limit') else 'design'
        if spec['cores'] == 1:
            cable['cores'][0].update(x=0., z=0.)
    document['provenance'] = imported_provenance(payload, document['cable_types'][0])
    structure_context(document)
    return document


def checked_type_document(document):
    """Incomplete drafts use a separate tag; strict solver input remains unchanged."""
    document = deepcopy(document)
    cables = document.get('cable_types', [])
    if len(cables) != 1:
        raise HTTPException(422, {'field': '/cable_types', 'message': '一个型号设计须包含一个电缆型号。'})
    if document.get('schema_version') == 'cablesim.domain/1':
        return DomainDocument.model_validate(document).model_dump(mode='json')
    from cablesim_sdk.type_design import type_draft_schema
    try:
        schema = type_draft_schema(document.get('schema_version'))
    except ValueError as error:
        raise HTTPException(422, str(error)) from None
    errors = sorted(Draft202012Validator(schema).iter_errors(document), key=lambda e: str(list(e.path)))
    if errors:
        error = errors[0]
        raise HTTPException(422, {'field': '/'+ '/'.join(map(str, error.path)), 'message': '请核对该字段的范围、单位或结构：'+error.message})
    cable = document['cable_types'][0]
    cable.setdefault('common_layers', [])
    for core in cable['cores']:
        core.setdefault('x', None)
        core.setdefault('z', None)
        core.setdefault('layers', [])
    count = len(cable['cores'])
    if (cable['construction'] == 'single_core' and count != 1 or cable['construction'] == 'three_core' and count != 3 or cable['construction'] == 'multi_core' and not 2 <= count <= 16):
        raise HTTPException(422, {'field': '/cable_types/0/cores', 'message': '芯数须与所选结构一致；多芯须提供各芯独立截面与位置。'})
    materials = [m['id'] for m in document['materials']]
    if len(set(materials)) != len(materials) or len({c['id'] for c in cable['cores']}) != len(cable['cores']):
        raise HTTPException(422, '材料或芯身份重复。')
    refs = [c['conductor']['material'] for c in cable['cores']] + [l['material'] for c in cable['cores'] for l in c['layers']] + [l['material'] for l in cable['common_layers']]
    if any(ref not in materials for ref in refs):
        raise HTTPException(422, {'field': '/materials', 'message': '结构引用的材料未定义，请选择已存在的材料。'})
    missing = cable['rating']['u0'] is None or any(c['conductor']['nominal_area'] is None or c['conductor']['diameter'] is None or c['x'] is None or c['z'] is None or any(l['thickness'] is None for l in c['layers']) for c in cable['cores']) or any(l['thickness'] is None for l in cable['common_layers'])
    if missing:
        document.setdefault('provenance', {})
        return document
    document['schema_version'] = 'cablesim.domain/1'
    return DomainDocument.model_validate(document).model_dump(mode='json')


def commit_type_document(store, db, row, state, document):
    if document['cable_types'][0]['id'] != state['domain']['cable_types'][0]['id']:
        raise HTTPException(422, '不能更换型号身份。')
    state['domain'] = document
    state['scenario']['name'] = document['name']
    return store.commit(db, row, state, '保存新建型号草稿')


def source_identity(source):
    """Structured saved identity only; a display name is never a resource key."""
    try:
        value = json.loads(source.get('reference', ''))
        return value if isinstance(value, dict) else {}
    except (ValueError, TypeError):
        return {}


def declared_execution_standards(document):
    """An explicit edition declaration is distinct from approving any limits.

    The saved source record is written by the ordinary document/CAS workflow.
    Arbitrary reference prose and unaudited declarations never become bindings.
    """
    source = document.get('provenance', {}).get('/execution_standards', {})
    declaration = source_identity(source)
    if (source.get('kind') != 'standard' or source.get('reviewed') is not True
            or declaration.get('schema') != 'cablesim.execution-standards/1'):
        return []
    items = declaration.get('items')
    if not isinstance(items, list) or len(items) > 64:
        return []
    return [{'standard': item['standard'].strip(), 'source_digest': item['source_digest']}
            for item in items if isinstance(item, dict) and isinstance(item.get('standard'), str)
            and 0 < len(item['standard'].strip()) <= 128
            and isinstance(item.get('source_digest'), str)
            and re.fullmatch(r'[a-f0-9]{64}', item['source_digest'])]


MATERIAL_PROPERTIES = {
    'thermal_resistivity': ('热阻率', 'K.m/W'),
    'electrical_resistivity_20': ('20 °C 电阻率', 'ohm.m'),
    'temperature_coefficient_20': ('20 °C 温度系数', 'K^-1'),
    'relative_permittivity': ('相对介电常数', '1'), 'loss_tangent': ('损耗角正切', '1'),
    'density': ('密度', 'kg/m³'), 'volumetric_heat_capacity': ('体积热容', 'J/(m³.K)'),
    'relative_permeability': ('相对磁导率', '1'), 'emissivity': ('发射率', '1'),
    'solar_absorptivity': ('太阳吸收率', '1'), 'dry_thermal_resistivity': ('干态热阻率', 'K.m/W'),
    'critical_temperature_rise': ('临界温升', 'K'),
}


def material_condition(document, material, reference):
    """Conservative matching of the controlled reference vocabulary, never names.

    Unknown wording, unknown formulation, mixed uses or missing voltage refuse
    comparison. A reviewed explicit resource identity may identify formulation;
    a hand-bound resource name alone does not establish it.
    """
    cable = document['cable_types'][0]
    uses = [l for core in cable['cores'] for l in [dict(core['conductor'], role='conductor'), *core['layers']]] + cable['common_layers']
    uses = [l for l in uses if l['material'] == material['id']]
    roles = {l['role'] for l in uses}
    condition = reference.get('condition', '')
    if not isinstance(condition, str) or not condition:
        return '资源未声明可核对的适用条件。'
    if not roles:
        return '材料已不用于当前结构。'
    protective = {'oversheath', 'bedding', 'binder', 'separator'}
    required = {'导体': {'conductor'}, '护套与铠装': {'metallic_sheath', 'armour'},
                '保护护层': protective, '半导电': {'conductor_screen', 'insulation_screen'},
                '波纹铝护套上的': protective, '绝缘': {'insulation'}}
    match = next((allowed for word, allowed in required.items() if condition.startswith(word)), None)
    if match is None and re.match(r'^(?:未填充|填充)?(?:XLPE|EPR|PVC)', condition):
        match = {'insulation'}
    if match is None or not roles <= match:
        return '材料用途与资源条件不符；混合用途不能共用一个参考值。'
    index = document['materials'].index(material)
    source = document.get('provenance', {}).get('/materials/'+str(index), {})
    identity = source_identity(source)
    # A reviewed source identity establishes composition; a display label or
    # manual pin cannot. Reject an explicit conflicting material class as well.
    families = {'导体铜': {'copper-conductor'}, '导体铝': {'aluminium-conductor'},
                '护套与铠装铝': {'aluminium-sheath'}, '护套与铠装铅': {'lead-sheath'},
                '护套与铠装钢': {'steel-armour'}, '保护护层PVC': {'pvc-reference', 'pvc-covering-mv', 'pvc-covering-hv'}}
    expected = next((values for word, values in families.items() if condition.startswith(word)), None)
    if condition.startswith(('XLPE', '未填充XLPE', '填充XLPE')):
        expected = {'xlpe-mv', 'xlpe-hv', 'xlpe-filled-hv'}
    elif condition.startswith('EPR'):
        expected = {'epr-lv', 'epr-mv', 'epr-hv'}
    elif condition.startswith('PVC绝缘'):
        expected = {'pvc-reference', 'pvc-insulation-lv', 'pvc-insulation-mv'}
    if expected and (source.get('reviewed') is not True or identity.get('asset_id') not in {'material/'+key for key in expected}):
        return '型号未核对资源要求的材料组成身份。'
    kinds = {'copper-conductor': {'copper_bare', 'copper_coated'}, 'aluminium-conductor': {'aluminium'},
             'aluminium-sheath': {'aluminium'}, 'lead-sheath': {'lead'}, 'steel-armour': {'steel_galvanized'},
             'xlpe-mv': {'XLPE'}, 'xlpe-hv': {'XLPE'}, 'xlpe-filled-hv': {'XLPE'},
             'epr-lv': {'EPR'}, 'epr-mv': {'EPR'}, 'epr-hv': {'EPR'}, 'pvc-reference': {'PVC'},
             'pvc-covering-mv': {'PVC'}, 'pvc-covering-hv': {'PVC'}, 'pvc-insulation-lv': {'PVC'}, 'pvc-insulation-mv': {'PVC'}}
    actual_kind = material.get('standard_kind')
    declared_kinds = kinds.get(identity.get('asset_id', '').removeprefix('material/'))
    if actual_kind is not None and declared_kinds and actual_kind not in declared_kinds:
        return '型号材料类别与已核对的资源组成身份冲突。'
    if condition.startswith(('半导电', '保护护层PE', '波纹铝护套上的')):
        index = document['materials'].index(material)
        source = document.get('provenance', {}).get('/materials/'+str(index), {})
        identity = source_identity(source)
        suffix = 'semiconductor-epr' if condition.startswith('半导电EPR') else 'semiconductor-pe' if condition.startswith('半导电') else 'pe-covering' if condition.startswith('保护护层PE') else 'corrugated-covering'
        if source.get('reviewed') is not True or identity.get('asset_id') != 'material/'+suffix:
            return '型号未核对资源要求的聚合物 / 构造材料身份。'
    if condition.startswith('未填充') or condition.startswith('填充'):
        index = document['materials'].index(material)
        identity = source_identity(document.get('provenance', {}).get('/materials/'+str(index), {}))
        source = document.get('provenance', {}).get('/materials/'+str(index), {})
        suffix = 'xlpe-filled-hv' if condition.startswith('填充') else 'xlpe-mv' if '≤18/30' in condition else 'xlpe-hv'
        if source.get('reviewed') is not True or identity.get('asset_id') != 'material/'+suffix:
            return '型号未核对填充 / 未填充配方条件。'
    voltage = re.search(r'(≤|>)\s*(3|35) kV', condition)
    pair = re.search(r'(≤|>)18/30', condition)
    rating = cable.get('rating', {})
    if voltage or pair:
        u, u0 = rating.get('u'), rating.get('u0')
        if u is None or pair and u0 is None:
            return '型号电压未给齐，不能核对资源电压条件。'
        if voltage:
            op, bound = voltage.groups()
            valid = u <= float(bound)*1000 if op == '≤' else u > float(bound)*1000
        else:
            valid = u <= 30000 and u0 <= 18000 if pair[1] == '≤' else u > 30000 and u0 > 18000
        if not valid:
            return '型号额定电压与资源适用电压不符。'
    if '工频' in condition:
        circuits = document.get('circuits', [])
        if not circuits or any(c.get('system', {}).get('kind') not in ('ac_three_phase', 'ac_single_phase') or c.get('system', {}).get('frequency') not in (50, 60) for c in circuits):
            return '型号未声明与资源一致的工频交流条件。'
    if condition.startswith('波纹铝护套上的') and not any(l['role'] == 'metallic_sheath' and l.get('form') == 'corrugated' and
            any(source_identity(document.get('provenance', {}).get('/materials/'+str(i), {})).get('asset_id') == 'material/aluminium-sheath'
                and document.get('provenance', {}).get('/materials/'+str(i), {}).get('reviewed') is True
                for i, m in enumerate(document['materials']) if m['id'] == l['material']) for l in cable['common_layers']):
        return '型号未声明波纹铝护套构造。'
    return None


def compare_material(document, material, resource):
    from ..domain.guards import pointer
    def finite_record(record):
        try:
            json.dumps(record, allow_nan=False)
            return True
        except (ValueError, TypeError):
            return False
    records = [source_identity(source) for source in resource['release']['sources']]
    records = [r for r in records if r.get('schema') == 'cablesim.reference-data/1']
    provenance = document.get('provenance', {})
    rows = []
    aliases = {'Ω·m': 'ohm.m', 'Ω.m': 'ohm.m', 'K·m/W': 'K.m/W', '1/K': 'K^-1'}
    for prop, (label, unit) in MATERIAL_PROPERTIES.items():
        candidates = [r for r in records if r.get('property') == prop or prop == 'thermal_resistivity' and str(r.get('property', '')).startswith('thermal_resistivity_')]
        checked = [(r, material_condition(document, material, r)) for r in candidates]
        applicable = [r for r, reason in checked if reason is None and r.get('basis') == 'standard_reference' and finite_record(r)
                      and all(isinstance(r.get(k), str) and r[k].strip() for k in ('standard', 'table'))
                      and all(isinstance(r.get(k), int) and not isinstance(r[k], bool) and r[k] > 0 for k in ('printed_page', 'pdf_page'))
                      and isinstance(r.get('source_digest'), str) and re.fullmatch(r'[a-f0-9]{64}', r['source_digest'])
                      and aliases.get(r.get('unit'), r.get('unit')) == unit
                      and isinstance(r.get('value'), (int, float)) and not isinstance(r['value'], bool) and isfinite(r['value'])]
        reference = applicable[0] if len(applicable) == 1 else None
        actual = material.get(prop)
        path = pointer('materials', material['id'], prop)
        source = next((provenance[p] for p in (path, '/materials/'+str(document['materials'].index(material))+'/'+prop,
                       pointer('materials', material['id']), '/materials/'+str(document['materials'].index(material)), '/materials') if p in provenance),
                      {'kind': 'unknown', 'reference': '型号未记录该物性出处。'})
        reason = ''
        if not candidates:
            status = 'resource_missing'
            reason = next((r.get('reason', '') for r in records if prop in r.get('missing', [])), '固定资源未提供该物性及条件。')
        elif not reference:
            status = 'condition_mismatch'
            reason = '存在多个适用参考值，需核对后选择。' if len(applicable) > 1 else next((reason for _, reason in checked if reason), '资源单位、数值、出处或条件无法核对；不作换算猜测。')
        elif actual is None:
            status = 'design_missing'
            reason = '型号未给此项。'
        else:
            status = 'same' if actual == reference['value'] else 'different'  # numerical equality, no engineering tolerance
        delta = actual-reference['value'] if reference and actual is not None else None
        percent = delta/reference['value']*100 if delta is not None and reference['value'] != 0 else None
        if delta is not None and not isfinite(delta) or percent is not None and not isfinite(percent):
            reason = '差值或百分比超出有限数值范围；请核对保存值的 SI 单位与数量级。'
            delta = delta if delta is not None and isfinite(delta) else None
            percent = None
        rows.append({'id': prop, 'label': label, 'unit': unit, 'path': path, 'actual': actual,
                     'reference': reference, 'reference_candidates': [r for r in candidates if isinstance(r.get('value'), (int, float))
                         and not isinstance(r['value'], bool) and isfinite(r['value']) and finite_record(r)], 'status': status, 'reason': reason,
                     'delta': delta, 'percent': percent,
                     'design_source': source, 'adoptable': reference is not None and status in ('different', 'design_missing')})
    if resource['release'].get('reference_evidence'):
        from .material_references import evidence_rows
        references = evidence_rows(document, material, resource)
        rows = [references.get(row['id'], row) for row in rows]
    return rows


class Submit(Adopt):
    specification_digest: str = Field(pattern=r'^[a-f0-9]{64}$')
    acknowledge_checks: bool = Field(strict=True)
    change_summary: str | None = Field(default=None, min_length=1, max_length=500)
    author: str | None = Field(default=None, min_length=1, max_length=120)


class Approval(StrictModel):
    request_id: UUID
    submission_id: UUID
    specification_digest: str = Field(pattern=r'^[a-f0-9]{64}$')
    human_confirmed: Literal[True]

    @field_validator('human_confirmed', mode='before')
    @classmethod
    def human(cls, value):
        if value is not True:
            raise ValueError('必须由人工明确确认。')
        return value


class ReleaseExclusion(StrictModel):
    check_id: str = Field(min_length=1, max_length=300)
    reason: str = Field(min_length=5, max_length=500)

    @field_validator('reason')
    @classmethod
    def reason_required(cls, value):
        if len(value.strip()) < 5:
            raise ValueError('请说明本次发布不含此项的具体原因。')
        return value.strip()


class ReleaseScope(Adopt):
    specification_digest: str = Field(pattern=r'^[a-f0-9]{64}$')
    human_confirmed: Literal[True]
    exclusions: list[ReleaseExclusion] = Field(max_length=100)

    @field_validator('human_confirmed', mode='before')
    @classmethod
    def human(cls, value):
        if value is not True:
            raise ValueError('必须由人工明确确认。')
        return value

    @model_validator(mode='after')
    def unique_items(self):
        if len({item.check_id for item in self.exclusions}) != len(self.exclusions):
            raise ValueError('同一发布项不能重复声明。')
        return self


class AnalysisBasis(Adopt):
    parameters: dict


class Publish(StrictModel):
    request_id: UUID
    submission_id: UUID
    specification_digest: str = Field(pattern=r'^[a-f0-9]{64}$')


class Types:
    def __init__(self, research, assets):
        self.research, self.store, self.assets = research, research.store, assets
        self.generation_lock = Lock()
        self.creation_lock = Lock()

    def creation_options(self):
        methods = []
        for plugin in self.research.registry().plugins.values():
            for cap in plugin.manifest.capabilities:
                if any(a.type == 'x-cablesim.cable-design-proposal' for a in cap.artifacts):
                    methods.append({'method': {**self.research.pin(plugin), 'capability': cap.id},
                        'title': cap.title, 'schema': cap.input_contract.standalone_schema.model_dump(mode='json', by_alias=True, exclude_none=True)})
        with self.store.db() as db:
            imports = [{'id': r['id'], 'name': json.loads(r['payload'])['draft']['name'], 'version': json.loads(r['payload'])['draft']['version'],
                        'content_sha256': r['digest'], 'document_id': r['document']} for r in db.execute("SELECT * FROM document_proposals WHERE status='approved' ORDER BY rowid DESC")]
            from .candidates import initialize, read
            initialize(db)
            catalogue = [read(db, row['id']) for row in db.execute('SELECT id FROM domain_cable_models ORDER BY created DESC')]
        references = [{'id': model['id'], 'name': model['payload']['name'], 'version': model['payload']['version'],
                       'content_sha256': model['digest'], 'source': 'manufacturer' if model['payload'].get('specification') else 'catalogue',
                       'status': model['display_status']} for model in catalogue]
        return {'library': self.library()['items'] + references, 'imports': imports, 'generation': methods}

    def _proposal_method(self, artifact):
        choices = [(plugin, cap) for plugin in self.research.registry().plugins.values() for cap in plugin.manifest.capabilities if any(a.type == artifact for a in cap.artifacts)]
        if len(choices) != 1:
            raise HTTPException(501, {'code': 'PROPOSAL_METHOD_UNAVAILABLE', 'message': '没有唯一的已安装结构提案方法；请检查插件安装。'})
        plugin, cap = choices[0]
        method = {**self.research.pin(plugin), 'capability': cap.id}
        self.research.resolve(method)
        return plugin, cap, method

    def _invoke_proposal(self, artifact, values, parameters=None):
        plugin, cap, method = self._proposal_method(artifact)
        # Algebraic proposals must not wait for the resident CAD worker's OCCT
        # warmup. Keep the same seal checks and process/time limits.
        from .verified_executor import VerifiedExecutor
        executor = VerifiedExecutor(registry=self.research.registry()) if plugin.manifest.id == 'cablesim.cable-geometry' and self.research.resident_runner is not None else self.research.executor
        result = executor.run(plugin.manifest.id, cap.id, [{'case_id': 'design', 'input': values, 'parameters': parameters or {}}], timeout_s=10, expected_manifest=plugin.manifest)
        case = result.cases[0]
        if case.status != 'succeeded' or artifact not in case.artifacts:
            raise HTTPException(422, case.error or {'code': 'PROPOSAL_MISSING', 'message': '方法未提供结构提案，未创建草稿。'})
        return case.artifacts[artifact], {'method': method, 'input_digest': result.request_sha256, 'output_digest': case.artifact_digests[artifact]}

    def propose_type(self, body):
        digest = fingerprint(body.model_dump(mode='json'))
        with self.creation_lock:
            with self.store.db() as db:
                prior = db.execute('SELECT * FROM type_creation_proposals WHERE request_id=?', (str(body.request_id),)).fetchone()
                if prior:
                    if prior['request_digest'] != digest:
                        raise HTTPException(409, '提案请求标识已用于其他输入。')
                    return json.loads(prior['payload'])
            proposal, standard = self._invoke_proposal('x-cablesim.cable-design-proposal', body.input)
            references, missing = {}, []
            for _ in range(24):
                if proposal.get('status') != 'basis_required':
                    break
                from .requirements import lookup_references
                additions, absent = lookup_references(self.research, proposal['basis_queries'])
                references.update(additions)
                references.update({item['key']:{'uncovered':True,'query':proposal['basis_queries'][item['key']]} for item in absent})
                missing.extend(absent)
                proposal, standard = self._invoke_proposal('x-cablesim.cable-design-proposal', body.input, {'basis_references':references})
                standard['basis_missing'] = missing
            if proposal.get('status') == 'basis_required':
                raise HTTPException(422, '依据查询未完成，请核对插件声明的护层条件。')
            geometry, layout = self._invoke_proposal('x-cablesim.core-layout-proposal', proposal['next_input'])
            document = deepcopy(proposal['document'])
            for change in geometry['changes']:
                target = document
                parts = change['path'].strip('/').split('/')
                for part in parts[:-1]:
                    target = target[int(part)] if isinstance(target, list) else target[part]
                target[parts[-1]] = change['value']
            from backend.domain.guards import pointer
            for core in document['cable_types'][0]['cores']:
                for key in ('conductor/diameter', 'conductor/form', 'x', 'z'):
                    path = pointer('cable_types', document['cable_types'][0]['id'], 'cores', core['id'])+'/'+key
                    document['provenance'][path] = {'kind': 'derived' if body.input['form'] == 'solid_round' or key in ('x', 'z') else 'user',
                        'reference': json.dumps({'method': layout['method'], 'output_digest': layout['output_digest'], 'limitations': geometry['limitations']}, ensure_ascii=False), 'reviewed': False}
            for key in ('rating/u0', 'rating/u', 'construction'):
                document['provenance']['/cable_types/cable_type~1design/'+key] = {'kind': 'user', 'reference': '工程师在新建型号对话框选择', 'reviewed': False}
            structure_context(document)
            document = checked_type_document(document)
            payload = {'document': document, 'design_request': deepcopy(body.input), 'rows': proposal['rows'] + geometry['rows'], 'limitations': proposal['limitations'] + geometry['limitations'], 'methods': [standard, layout]}
            pid = str(uuid4())
            result = {'id': pid, 'content_sha256': fingerprint(payload), **payload}
            with self.store.db(True) as db:
                db.execute('INSERT INTO type_creation_proposals VALUES (?,?,?,?,?,?)', (pid, str(body.request_id), digest, json.dumps(result, ensure_ascii=False), result['content_sha256'], stamp()))
            return result

    def create_type(self, body, actor, *, connection=None):
        digest = fingerprint(body.model_dump(mode='json'))
        with (self.store.db(True) if connection is None else nullcontext(connection)) as db:
            prior = db.execute('SELECT * FROM type_create_requests WHERE request_id=?', (str(body.request_id),)).fetchone()
            if prior:
                if prior['request_digest'] != digest:
                    raise HTTPException(409, '新建请求标识已用于其他输入。')
                return self.store.snapshot(prior['workspace'], db)
            source, bindings = None, {}
            if body.origin == 'library':
                row = db.execute('SELECT a.*,t.payload,t.digest,t.receipt FROM engineering_type_releases t JOIN engineering_assets a ON a.id=t.asset WHERE a.id=?', (str(body.resource_id),)).fetchone()
                if row is None:
                    from .candidates import read
                    model = read(db, str(body.resource_id))
                    if model['digest'] != body.content_sha256:
                        raise HTTPException(409, '资料版本已变化，请重新选择型号。')
                    payload = model['payload']
                    document = candidate_design_document(payload, body.name)
                    source = {'id': model['id'], 'name': payload['name'], 'version': payload['version'], 'content_sha256': model['digest'],
                              'source': 'manufacturer' if payload.get('specification') else 'catalogue', 'references': payload['sources'],
                              'declared_specification': deepcopy(payload.get('specification'))}
                elif row['status'] != 'published' or row['content_sha256'] != body.content_sha256:
                    raise HTTPException(409, '请重新选择已发布的固定型号版本及摘要。')
                else:
                    self.assets._detail(db, self.assets._load(db, row['id']))
                    self._receipt(row['receipt'])
                    saved = json.loads(row['payload'])
                    if fingerprint(saved) != row['digest']:
                        raise HTTPException(409, '发布记录摘要不一致。')
                    document = deepcopy(saved['document'])
                    bindings = deepcopy(saved.get('resource_bindings', {}))
                    source = {'id': row['id'], 'asset_id': row['asset_id'], 'name': row['name'], 'version': row['version'], 'content_sha256': row['content_sha256'], 'source': 'published_type'}
            elif body.origin == 'standard':
                reviewer = self._human(actor)
                if not body.human_confirmed:
                    raise HTTPException(409, '请人工确认标准值、推导条件与缺项后建立草稿。')
                row = db.execute('SELECT * FROM type_creation_proposals WHERE id=?', (str(body.proposal_id),)).fetchone()
                if not row or row['digest'] != body.content_sha256:
                    raise HTTPException(409, '结构提案不存在或摘要不一致。')
                saved = json.loads(row['payload'])
                if fingerprint({k:v for k,v in saved.items() if k not in ('id', 'content_sha256')}) != row['digest']:
                    raise HTTPException(409, '结构提案正文摘要不一致。')
                for method in saved['methods']:
                    self.research.resolve(method['method'])
                document = deepcopy(saved['document'])
                # The engineer confirms the displayed fixed standard versions
                # at this creation gate. This declares editions only; it does
                # not approve requirements, calculation results or publication.
                declared = {}
                for item in saved['rows']:
                    reference = item.get('source', {})
                    record = reference.get('record', {}) if isinstance(reference, dict) else {}
                    if (item.get('basis') == 'standard_value' and record.get('standard')
                            and record.get('edition') and record.get('source_sha256')):
                        name = record['standard'] + '—' + record['edition']
                        declared[name] = {'standard': name, 'source_digest': record['source_sha256']}
                if declared:
                    document.setdefault('provenance', {})['/execution_standards'] = {
                        'kind': 'standard', 'reviewed': True,
                        'reference': json.dumps({'schema': 'cablesim.execution-standards/1',
                            'items': list(declared.values()), 'reviewer': reviewer,
                            'confirmed_at': stamp()}, ensure_ascii=False)}
                source = {'proposal_id': saved['id'], 'content_sha256': row['digest'], 'design_request': saved.get('design_request'), 'methods': saved['methods'], 'rows': saved['rows'], 'limitations': saved['limitations'], 'reviewer': reviewer, 'confirmed_at': stamp()}
            elif body.origin == 'import':
                row = db.execute("SELECT * FROM document_proposals WHERE id=? AND status='approved'", (str(body.proposal_id),)).fetchone()
                if not row or row['digest'] != body.content_sha256 or not row['new_model']:
                    raise HTTPException(409, '资料提案须已批准，且引用其固定摘要。')
                saved = json.loads(row['payload']); approval = json.loads(row['approval'])
                original = db.execute('SELECT * FROM source_documents WHERE id=?', (row['document'],)).fetchone()
                if fingerprint(saved) != row['digest'] or approval['proposal_sha256'] != row['digest'] or not original or sha256(bytes(original['original'])).hexdigest() != original['sha256']:
                    raise HTTPException(409, '资料原件、提案或批准摘要不一致。')
                from .candidates import read
                model = read(db, row['new_model'])
                if model['payload'] != saved['draft']:
                    raise HTTPException(409, '已批准资料版本与提案不一致。')
                payload = model['payload']
                if payload.get('cable_type'):
                    document = skeleton(payload['cable_type']['construction'], body.name)
                    document['cable_types'] = [deepcopy(payload['cable_type'])]
                    document['materials'] = deepcopy(payload['materials'])
                else:
                    spec = payload['specification']
                    if spec['cores'] not in (1, 3):
                        raise HTTPException(422, '当前新建入口只覆盖单芯 / 三芯；资料中的其他结构未覆盖。')
                    document = skeleton('single_core' if spec['cores'] == 1 else 'three_core', body.name)
                    cable = document['cable_types'][0]
                    cable['rating'].update(u0=spec['u0_v'], u=spec['voltage_v'])
                    document['materials'][0].update(label='铜' if spec['conductor'].startswith('copper') else '铝', standard_kind=spec['conductor'])
                    for core in cable['cores']:
                        core['conductor']['nominal_area'] = spec['area_m2']
                        for name, target, key in [('conductor_diameter', core['conductor'], 'diameter'), ('insulation_thickness', core['layers'][0], 'thickness')]:
                            if name in spec['values']:
                                target[key] = spec['values'][name]['value']
                        if 'r20' in spec['values']:
                            fact = spec['values']['r20']
                            # A declared catalogue limit is retained as a limit;
                            # it must not silently become a measured resistance.
                            core['conductor']['r20'] = fact['value']
                            core['conductor']['r20_basis'] = 'manufacturer_limit' if fact['basis'] in ('manufacturer', 'standard_limit') else 'design'
                    if spec['cores'] == 1:
                        cable['cores'][0].update(x=0., z=0.)
                document['provenance'] = imported_provenance(payload, document['cable_types'][0])
                source = {'id': model['id'], 'version': payload['version'], 'name': payload['name'], 'content_sha256': model['digest'], 'source': 'manufacturer', 'document_id': row['document'], 'proposal_id': row['id'], 'references': payload['sources']}
                source['declared_specification'] = deepcopy(payload.get('specification'))
                structure_context(document)
            else:
                document = skeleton(body.construction, body.name)
                structure_context(document)
            document['name'] = body.name
            document['cable_types'][0]['label'] = body.name
            document = checked_type_document(document)
            wid, now = str(uuid4()), stamp()
            state = {'scenario': {'name': body.name}, 'domain': document, 'locks': [], 'sources': [],
                     'type_creation': {'id': wid, 'kind': body.origin, 'source': source, 'initial_document_sha256': fingerprint(document), 'created': now}}
            if body.origin in ('library', 'import'):
                state['type_origin_reference'] = deepcopy(source)
            if bindings:
                state['type_resource_bindings'] = bindings
            encoded = json.dumps(state, ensure_ascii=False, allow_nan=False)
            db.execute('INSERT INTO workspaces VALUES (?,?,?,?,?,?)', (wid, 1, 0, encoded, now, now))
            db.execute('INSERT INTO workspace_history VALUES (?,?,?,?)', (wid, 0, encoded, '新建型号设计'))
            self.store.archive(db, wid, 1, state)
            self.store.audit(db, wid, 1, '新建型号设计', json.dumps(state['type_creation'], ensure_ascii=False))
            self._register(db, wid, state)
            db.execute('INSERT INTO type_create_requests VALUES (?,?,?)', (str(body.request_id), digest, wid))
            return self.store.snapshot(wid, db)

    def save_document(self, wid, body):
        with self.store.db(True) as db:
            replay = self._replay(db, wid, body)
            if replay:
                return replay
            row, state = self._type(db, wid, body.expected_revision)
            if not state.get('type_creation'):
                raise HTTPException(422, '既有型号请使用完整领域文档保存接口。')
            document = checked_type_document(body.document)
            commit_type_document(self.store, db, row, state, document)
            result = self.store.snapshot(wid, db)
            self._remember(db, wid, body, result)
            return result

    def _resource_targets(self, db, wid, state):
        used = {layer['material'] for cable in state['domain']['cable_types'] for layer in
                [*cable['common_layers'], *(layer for core in cable['cores'] for layer in [core['conductor'], *core['layers']])]}
        materials = [{'role': 'material', 'id': m['id'], 'name': m['label'], 'input_digest': fingerprint(m),
                      'identity': source_identity(state['domain'].get('provenance', {}).get('/materials/'+str(i), {})) or {'asset_id': m['id']}}
                     for i, m in enumerate(state['domain']['materials']) if m['id'] in used]
        standards = {}
        for item in declared_execution_standards(state['domain']):
            key = fingerprint(item)
            standards[key] = {'role': 'standard', 'id': key, 'name': item['standard'], 'input_digest': key,
                              'identity': {'source_digest': item['source_digest']}, 'declaration': True}
        latest = {item['id']: item for review in self._requirement_reviews(db, wid) for item in review['receipt']['items']}
        for item in latest.values():
            definition = item['definition']
            digest = definition.get('source_digest')
            if definition.get('source_status') != 'original-verified' or not digest:
                continue
            key = fingerprint({'standard': definition['standard'], 'source_digest': digest})
            standards[key] = {'role': 'standard', 'id': key, 'name': definition['standard'], 'input_digest': key,
                              'identity': {'source_digest': digest}}
        targets = materials + list(standards.values())
        for role in ('material', 'standard'):
            for key, pin in state.get('type_resource_bindings', {}).get(role, {}).items():
                if not any(t['role'] == role and t['id'] == key for t in targets):
                    targets.append({'role': role, 'id': key, 'name': pin['name'], 'input_digest': None, 'identity': {}})
        return targets

    def _resource_catalog(self, db):
        resources = [self.assets._detail(db, r) for r in db.execute(
            "SELECT * FROM engineering_assets WHERE kind IN ('material','rule') AND status='published' ORDER BY asset_id,version")]
        return [r for r in resources if not r['issues'] and r['reviewed_sha256'] == r['content_sha256']]

    def _resources(self, db, wid, row, state):
        catalog = self._resource_catalog(db)
        bindings = state.get('type_resource_bindings', {})
        targets = self._resource_targets(db, wid, state)
        for target in targets:
            pin = bindings.get(target['role'], {}).get(target['id'])
            resource = next((r for r in catalog if pin and r['id'] == pin['resource_id']
                             and all(r[k] == pin[k] for k in ('asset_id', 'version', 'content_sha256'))), None)
            target['binding'] = pin
            target['state'] = 'unbound' if not pin else 'current' if resource and pin['input_digest'] == target['input_digest'] else 'outdated'
            target['reason'] = {'unbound': '未绑定资源；选择已发布的资源版本或核对唯一匹配。',
                                'current': '已固定资源版本与内容摘要。', 'outdated': '输入或资源状态已变化；请重新核对绑定。'}[target['state']]
            if target['input_digest'] is None:
                target['reason'] = '目标已不属于当前型号或已批准标准，请解除该引用。'
            identity = target.pop('identity')
            def matches(resource):
                if resource['kind'] != ('material' if target['role'] == 'material' else 'rule'):
                    return False
                if identity.get('source_digest'):
                    return any(source_identity(s).get('source_digest') == identity['source_digest']
                               for s in resource['release']['sources'])
                return bool(identity.get('asset_id')) and resource['asset_id'] == identity['asset_id'] and all(
                    not identity.get(k) or resource[k] == identity[k] for k in ('version', 'content_sha256'))
            candidates = [r['id'] for r in catalog if matches(r)]
            target['unique_match'] = candidates[0] if len(candidates) == 1 else None
            target['match_reason'] = '唯一身份匹配' if len(candidates) == 1 else '资源身份有多个版本，需人工选择。' if candidates else '没有明确的资源身份匹配；不会按名称猜测。'
            if target['role'] == 'material':
                material = next((m for m in state['domain']['materials'] if m['id'] == target['id']), {})
                target['category'] = material.get('category')
                # Explicit resource metadata only. Never infer a material class
                # from a chemical name, a property or an asset-id suffix.
                exact = [r for r in catalog if r['kind'] == 'material' and r['name'] == target['name']
                         and target['category'] and self._material_category(r) == target['category']]
                target['exact_name_match'] = exact[0]['id'] if len(exact) == 1 else None
                target['exact_name_reason'] = '名称与材料类别精确匹配' if len(exact) == 1 else '同名同类有多个已发布版本，请选择固定版本。' if exact else '没有同名同类的唯一已发布版本；类别未声明的资源不自动匹配。'
        return {'workspace_id': wid, 'revision': row['revision'], 'targets': targets,
                'resources': [{k: r[k] for k in ('id', 'asset_id', 'version', 'kind', 'name', 'content_sha256')} for r in catalog]}

    @staticmethod
    def _material_category(resource):
        categories = {record.get('category') for source in resource['release']['sources']
                      if (record := source_identity(source)).get('schema') == 'cablesim.material-identity/1'
                      and isinstance(record.get('category'), str)}
        return next(iter(categories)) if len(categories) == 1 else None

    def resources(self, wid):
        with self.store.db() as db:
            row, state = self._type(db, wid)
            return self._resources(db, wid, row, state)

    def _material_binding_preview(self, db, wid, row, state, items):
        from ..domain.guards import pointer
        view = self._resources(db, wid, row, state)
        catalog = self._resource_catalog(db)
        rows = []
        for item in items:
            target = next((t for t in view['targets'] if t['role'] == 'material' and t['id'] == item.target_id), None)
            resource = next((r for r in catalog if r['id'] == str(item.resource_id) and r['kind'] == 'material'), None)
            if not target or target['input_digest'] is None or not resource:
                raise HTTPException(422, {'field': item.target_id, 'message': '材料已移除或资源不再是可引用的已发布材料版本；请重新选择。'})
            material = next(m for m in state['domain']['materials'] if m['id'] == item.target_id)
            previous = None
            previous_domain = None
            if target['binding']:
                for archived in db.execute('SELECT state FROM workspace_revisions WHERE workspace=? ORDER BY revision DESC', (wid,)):
                    domain = json.loads(archived['state']).get('domain', {})
                    candidate = next((m for m in domain.get('materials', []) if m['id'] == item.target_id), None)
                    if candidate and fingerprint(candidate) == target['binding']['input_digest']:
                        previous, previous_domain = candidate, domain
                        break
                if previous is None:
                    raise HTTPException(409, '无法读取上次绑定时的材料事实；请逐项核对来源后重新绑定。')
            def source(domain, key):
                if domain is None:
                    return None
                index = next(i for i, m in enumerate(domain['materials']) if m['id'] == item.target_id)
                provenance = domain.get('provenance', {})
                return (provenance.get(pointer('materials', item.target_id, key)) or provenance.get('/materials/'+str(index)+'/'+key)
                        or provenance.get(pointer('materials', item.target_id)) or provenance.get('/materials/'+str(index)))
            differences = [{'field': key, 'label': MATERIAL_PROPERTIES.get(key, ({'label':'材料名称', 'category':'材料类别', 'standard_kind':'标准材料类别'}.get(key, '材料参数'), ''))[0],
                            'unit': MATERIAL_PROPERTIES.get(key, ('', ''))[1], 'before': previous.get(key) if previous else None,
                            'after': material.get(key), 'before_source': source(previous_domain, key), 'after_source': source(state['domain'], key)}
                           for key in sorted(set(material) | set(previous or {})) if key != 'id' and (previous is not None or material.get(key) is not None) and (previous is None or previous.get(key) != material.get(key) or source(previous_domain, key) != source(state['domain'], key))]
            uses = [l for c in state['domain']['cable_types'] for l in [*c['common_layers'], *(l for core in c['cores'] for l in [core['conductor'], *core['layers']])] ]
            pin = {k: resource[k] for k in ('id', 'asset_id', 'version', 'kind', 'name', 'content_sha256')}
            rows.append({'id': item.target_id, 'name': target['name'], 'layer_count': sum(l['material'] == item.target_id for l in uses),
                         'input_digest': target['input_digest'], 'before_resource': target['binding'], 'after_resource': pin,
                         'differences': differences})
        payload = {'workspace_id': wid, 'revision': row['revision'], 'rows': rows}
        return {**payload, 'digest': fingerprint(payload)}

    def preview_material_bindings(self, wid, body):
        with self.store.db() as db:
            row, state = self._type(db, wid, body.expected_revision)
            return self._material_binding_preview(db, wid, row, state, body.items)

    def confirm_material_bindings(self, wid, body):
        with self.store.db(True) as db:
            replay = self._replay(db, wid, body)
            if replay:
                return replay
            row, state = self._type(db, wid, body.expected_revision)
            self.store.assert_mutable(db, wid)
            preview = self._material_binding_preview(db, wid, row, state, body.items)
            ids = [r['id'] for r in preview['rows']]
            if preview['digest'] != body.preview_digest or sorted(body.reviewed_targets) != sorted(ids):
                raise HTTPException(409, '差异预览已变化或尚未查看全部材料；请重新预览后确认。')
            bindings = state.setdefault('type_resource_bindings', {'schema': 'cablesim.type-resource-bindings/1', 'material': {}, 'standard': {}})
            changed = []
            for item in preview['rows']:
                resource = item['after_resource']
                pin = {**resource, 'resource_id': resource['id'], 'input_digest': item['input_digest']}
                if pin != bindings['material'].get(item['id']):
                    bindings['material'][item['id']] = pin
                    changed.append(item['id'])
            if changed:
                self.store.commit(db, row, state, '逐项查看差异后批量绑定材料版本')
            row, state = self._type(db, wid)
            result = {**self._resources(db, wid, row, state), 'changed': changed}
            self._remember(db, wid, body, result)
            return result

    def material_comparison(self, wid, revision=None):
        with self.store.db() as db:
            row, state = self._type(db, wid)
            if revision is not None:
                archived = db.execute('SELECT state,digest FROM workspace_revisions WHERE workspace=? AND revision=?', (wid, revision)).fetchone()
                if not archived:
                    raise HTTPException(404, '所选型号输入修订不存在。')
                state = json.loads(archived['state'])
                if fingerprint(state) != archived['digest']:
                    raise HTTPException(409, '型号历史修订摘要不一致。')
            materials = []
            for mid, pin in state.get('type_resource_bindings', {}).get('material', {}).items():
                material = next((m for m in state['domain']['materials'] if m['id'] == mid), None)
                if not material:
                    continue
                asset = db.execute('SELECT * FROM engineering_assets WHERE id=?', (pin['resource_id'],)).fetchone()
                if not asset:
                    materials.append({'id': mid, 'name': material['label'], 'resource': pin, 'rows': [], 'reason': '固定资源不可用；请核对绑定。'})
                    continue
                resource = self.assets._detail(db, asset)
                if any(resource[key] != pin[key] for key in ('asset_id', 'version', 'content_sha256')):
                    raise HTTPException(409, '固定材料资源版本或摘要不一致，停止核对。')
                rows = compare_material(state['domain'], material, resource)
                for item in rows:
                    item['adoptable'] = item['adoptable'] and revision is None and resource['status'] == 'published' and not resource['issues']
                materials.append({'id': mid, 'name': material['label'], 'resource': pin, 'rows': rows, 'reason': None})
            return {'workspace_id': wid, 'revision': revision or row['revision'], 'historical': revision is not None, 'materials': materials}

    def save_measurements(self, wid, body):
        """A measured receipt is a new fact revision, never a design-size overwrite.

        Legacy SI measurements remain readable. Dimensionless tape overlap uses an
        explicit provenance receipt because the existing domain/1 measurement enum
        has no ratio quantity; only the method plugin interprets that receipt.
        """
        from ..domain.guards import check_locks
        with self.store.db(True) as db:
            previous = self._replay(db, wid, body)
            if previous:
                return previous
            row, state = self._type(db, wid, body.expected_revision)
            self.store.assert_mutable(db, wid)
            document = deepcopy(state['domain'])
            cable = document['cable_types'][0]
            metadata = {'schema': 'cablesim.factory-measurement/1', 'origin': body.origin,
                        'label': '教学示例实测' if body.origin == 'teaching' else '厂家实测',
                        'sample_id': body.sample_id.strip(), 'measured_on': body.measured_on.isoformat(),
                        'method': body.method.strip(), 'reference': body.reference.strip()}
            if body.report:
                try:
                    data = base64.b64decode(body.report.content_base64, validate=True)
                except ValueError:
                    raise HTTPException(422, {'field': 'report', 'message': '报告文件无效，请重新选择 PDF 或图片。'}) from None
                media = 'application/pdf' if data.startswith(b'%PDF-') else 'image/png' if data.startswith(b'\x89PNG\r\n\x1a\n') else 'image/jpeg' if data.startswith(b'\xff\xd8\xff') else None
                if not media or len(data) > 8 * 1024 * 1024:
                    raise HTTPException(422, {'field': 'report', 'message': '仅支持不超过 8 MB 的 PDF、PNG 或 JPEG 报告。'})
                rid = str(uuid4())
                db.execute('CREATE TABLE IF NOT EXISTS type_measurement_reports (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, filename TEXT NOT NULL, media TEXT NOT NULL, digest TEXT NOT NULL, content BLOB NOT NULL)')
                filename = re.split(r'[/\\]', body.report.filename)[-1]
                db.execute('INSERT INTO type_measurement_reports VALUES (?,?,?,?,?,?)', (rid, wid, filename, media, sha256(data).hexdigest(), data))
                metadata['report'] = {'id': rid, 'filename': filename, 'sha256': sha256(data).hexdigest()}
            source = {'kind': 'measurement' if body.origin == 'teaching' else 'manufacturer',
                      'reference': json.dumps(metadata, ensure_ascii=False, sort_keys=True), 'reviewed': False}
            observations = document.setdefault('measurements', [])
            provenance = document.setdefault('provenance', {})
            for value in body.values:
                core = next((c for c in cable['cores'] if c['id'] == value.core), None) if value.core else None
                layers = core['layers'] if core else cable['common_layers']
                if value.core and core is None or value.role != 'conductor' and not any(l['role'] == value.role for l in layers) or value.role == 'conductor' and core is None:
                    raise HTTPException(422, {'field': 'values', 'message': '所选芯或结构层已变化，请刷新后重新录入。'})
                if value.quantity == 'minimum_overlap' and value.role not in ('metallic_screen', 'armour'):
                    raise HTTPException(422, {'field': 'values', 'message': '搭盖率只能录入金属屏蔽或铠装层。'})
                key = (cable['id'], value.core, value.role, value.quantity)
                si = value.value / {'mm': 1000, 'mm2': 1e6, 'ohm/km': 1000, '%': 100}[value.unit]
                receipt = {'id': 'measurement/' + str(uuid4()), 'cable_type': cable['id'], 'core': value.core,
                           'role': value.role, 'quantity': value.quantity, 'value': si,
                           'unit': {'mm': 'm', 'mm2': 'm2', 'ohm/km': 'ohm/m', '%': '1'}[value.unit],
                           'basis': 'measurement', 'source': source}
                if value.quantity == 'minimum_overlap':
                    stable = '/factory_measurements/' + '/'.join(str(k or 'common').replace('/', '~1') for k in key)
                    provenance[stable] = {**source, 'reference': json.dumps({**metadata, 'observation': receipt}, ensure_ascii=False, sort_keys=True)}
                else:
                    observations[:] = [o for o in observations if (o['cable_type'], o.get('core'), o['role'], o['quantity']) != key]
                    observations.append(receipt)
            if body.origin == 'teaching':
                provenance['/measurement_examples/' + str(body.request_id)] = {'kind': 'demo', 'reference': '教学示例实测：' + body.sample_id.strip() + '；不能作为厂家检验报告或客户交付依据。', 'reviewed': False}
            document = checked_type_document(document)
            check_locks(state, document)
            state['domain'] = document
            self.store.commit(db, row, state, '录入' + metadata['label'] + '：' + body.sample_id.strip())
            result = self.store.snapshot(wid, db)
            self._remember(db, wid, body, result)
            return result

    def standards_summary(self, wid):
        return self.standards_summaries([wid])[wid]

    def standards_summaries(self, wids):
        """Read approved standards for several type workspaces with one run-index query."""
        from .requirements import Requirements
        identities = tuple(dict.fromkeys(wids))
        if not identities:
            return {}
        rows = {}
        run_ids = {wid: [] for wid in identities}
        with self.store.db() as db:
            for wid in identities:
                rows[wid], _ = self._type(db, wid)
            placeholders = ','.join('?' for _ in identities)
            recent = db.execute(
                f"""SELECT workspace,id FROM study_runs
                    WHERE workspace IN ({placeholders})
                      AND status IN ('succeeded','partial')
                      AND json_extract(snapshot,'$.definition.method.plugin_id')='cablesim.standard-check'
                      AND json_extract(snapshot,'$.definition.method.capability')='dimensions'
                    ORDER BY workspace,sequence DESC""",
                identities,
            ).fetchall()
            for run in recent:
                run_ids[run['workspace']].append(run['id'])

        requirements = Requirements(self.research)
        summaries = {}
        for wid in identities:
            row = rows[wid]
            for rid in run_ids[wid]:
                ledger = requirements.read(wid, rid)
                if not ledger['source_current']:
                    continue
                names = list(dict.fromkeys(
                    item['definition']['standard']
                    for item in ledger['items']
                    if item['state'] == 'approved' and item['bindable']
                ))
                summaries[wid] = {
                    'revision': row['revision'],
                    'standards': names,
                    'reason': '当前已批准执行标准；条款与批准记录见要求与标准。' if names else '在要求与标准里添加并批准',
                }
                break
            else:
                summaries[wid] = {
                    'revision': row['revision'],
                    'standards': [],
                    'reason': '在要求与标准里添加并批准',
                }
        return summaries

    def display_runs(self, wid, after, limit, recent=False, module=None):
        """Verified display evidence; full immutable archives retain their inputs."""
        from .run_details import detail
        from .verified_executor import verification_scope
        with self.store.db() as db:
            self._type(db, wid)
            if recent:
                identities=db.execute('''SELECT id,study,sequence FROM (
                    SELECT id,study,sequence,ROW_NUMBER() OVER (
                        PARTITION BY json_extract(snapshot,'$.definition.method.plugin_id'),
                                     json_extract(snapshot,'$.definition.method.capability'),
                                     json_extract(snapshot,'$.module'),status IN ('succeeded','partial')
                        ORDER BY sequence DESC) AS position
                    FROM study_runs WHERE workspace=?)
                    WHERE position=1 AND sequence>? ORDER BY sequence LIMIT ?''',(wid,after,limit+1)).fetchall()
            else:
                identities = db.execute('SELECT id,study,sequence FROM study_runs WHERE workspace=? AND sequence>? ORDER BY sequence LIMIT ?', (wid, after, limit+1)).fetchall()
        page=identities[:limit]
        with verification_scope():
            items=[detail(self.research,wid,row['study'],row['id']) for row in page]
        for item in items:
            snapshot=item.get('snapshot')
            if isinstance(snapshot,dict):
                archive=f'/api/workspaces/{wid}/studies/{item["study"]}/runs/{item["id"]}?view=full'
                for key in ('workspace_state',):
                    if key in snapshot:
                        value=snapshot.pop(key)
                        snapshot[key+'_ref']={'url':archive,'sha256':fingerprint(value)}
                if recent:
                    # Exact queried records remain in the verified run archive.
                    # The ordinary table needs citations and quantities, not
                    # identical record snapshots repeated on every result row.
                    project_basis_records(snapshot.get('definition', {}).get('parameters', {}), archive)
                    project_basis_records(item.get('output') or {}, archive)
                    # The condition table reads identities, parameters and saved
                    # condition metadata. Its full per-case domain documents are
                    # fetched only when following the immutable input trace.
                    definition = snapshot.get('definition', {})
                    if definition.get('driver', {}).get('kind') == 'batch':
                        for owner in [definition, *definition['driver'].get('cases', [])]:
                            key = 'method_input' if owner is definition else 'input'
                            if key in owner:
                                value = owner.pop(key)
                                owner[key+'_ref'] = {'url': archive, 'sha256': fingerprint(value)}
                    # Tables and result badges need quantities, not megabytes
                    # of exact BRep and display mesh. Keep all quantities and
                    # sources; link the untouched, verified original artifact.
                    for case in (item.get('output') or {}).get('cases',[]):
                        for artifact in case.get('artifacts',{}).values():
                            if not isinstance(artifact,dict) or artifact.get('schema')!='cablesim.cad-model/1':
                                continue
                            artifact['exact_geometry_ref']={'url':archive,'sha256':fingerprint(artifact)}
                            artifact.pop('step_text',None)
                            for layer in artifact.get('layers',[]):
                                for key in ('brep_text','display_mesh','section_outline_brep'):
                                    layer.pop(key,None)
                    if module:
                        selected = {
                            'electrical': 'electrical', 'short-circuit': 'short-circuit',
                            'requirements': 'dimensions', 'standard-check': 'dimensions',
                        }.get(module)
                        pin = definition.get('method', {})
                        row_plugin = pin.get('plugin_id') in ('cablesim.type-electrical','cablesim.standard-check')
                        if row_plugin and pin.get('capability') != selected:
                            # The explorer only needs this peer module's actual
                            # identity/currentness/headline. Following that module
                            # reads its full rows; immutable archives stay intact.
                            if 'parameters' in definition:
                                definition.pop('parameters')
                                definition['parameters_ref']={'url':archive,'input_sha256':item['input_digest']}
                            for case in (item.get('output') or {}).get('cases',[]):
                                for artifact in case.get('artifacts',{}).values():
                                    if not isinstance(artifact,dict):continue
                                    artifact['rows_ref']={'url':archive,'output_sha256':item['output_digest']}
                                    artifact['display_status_only']=True
                                    for key in ('rows','curve','basis_queries','fictitious_diameter_trace'):
                                        artifact.pop(key,None)
        return {'items':items,'next_cursor':page[-1]['sequence'] if len(identities)>limit else None,'history_complete':not recent}

    def measurement_report(self, wid, report_id):
        with self.store.db() as db:
            self._type(db, wid)
            exists = db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='type_measurement_reports'").fetchone()
            row = db.execute('SELECT * FROM type_measurement_reports WHERE workspace=? AND id=?', (wid, report_id)).fetchone() if exists else None
            if not row:
                raise HTTPException(404, '报告文件不存在，请核对实测记录。')
            if sha256(row['content']).hexdigest() != row['digest']:
                raise HTTPException(409, '报告文件摘要不一致，停止下载。')
            return Response(row['content'], media_type=row['media'], headers={'Content-Disposition': 'attachment; filename="measurement-report"', 'X-Artifact-SHA256': row['digest'], 'Cache-Control': 'no-store'})

    def adopt_material_value(self, wid, body):
        from ..domain.guards import check_locks
        with self.store.db(True) as db:
            replay = self._replay(db, wid, body)
            if replay:
                return replay
            row, state = self._type(db, wid, body.expected_revision)
            self.store.assert_mutable(db, wid)
            pin = state.get('type_resource_bindings', {}).get('material', {}).get(body.material_id)
            if not pin or pin['resource_id'] != str(body.resource_id) or pin['content_sha256'] != body.content_sha256:
                raise HTTPException(409, '材料绑定已变化；请重新读取并确认固定资源版本。')
            resource = self.assets._detail(db, self.assets._load(db, pin['resource_id']))
            if resource['status'] != 'published' or resource['issues'] or any(resource[k] != pin[k] for k in ('asset_id', 'version', 'content_sha256')):
                raise HTTPException(409, '资源版本不可新引用；请核对资源状态。')
            material = next((m for m in state['domain']['materials'] if m['id'] == body.material_id), None)
            item = next((r for r in compare_material(state['domain'], material, resource) if r['id'] == body.property), None) if material else None
            if not item or not item['adoptable']:
                raise HTTPException(422, {'field': item['path'] if item else body.material_id, 'message': item['reason'] or '该值已一致，无需新建修订。' if item else '请选择可核对的物性；不替换缺项或条件不符的值。'})
            if item['reference'].get('resource_reference'):
                from .material_references import verify_material_adoption
                verify_material_adoption(self, db, row, state, body)
            document = deepcopy(state['domain'])
            saved = next(m for m in document['materials'] if m['id'] == body.material_id)
            saved[body.property] = item['reference']['value']
            document.setdefault('provenance', {})[item['path']] = {'kind': 'asset', 'reviewed': False, 'reference': json.dumps({
                'schema': 'cablesim.adopted-material-value/1', 'asset_id': pin['asset_id'], 'version': pin['version'],
                'content_sha256': pin['content_sha256'], 'resource_id': pin['resource_id'], 'property': body.property,
                'reference_value': item['reference'], 'previous_value': item['actual'], 'previous_source': item['design_source']}, ensure_ascii=False)}
            document = checked_type_document(document)
            check_locks(state, document)
            state['domain'] = document
            # Explicitly re-confirm the same fixed resource against the new fact.
            state['type_resource_bindings']['material'][body.material_id]['input_digest'] = fingerprint(next(m for m in document['materials'] if m['id'] == body.material_id))
            self.store.commit(db, row, state, '采用材料资源值：'+material['label']+' · '+item['label'])
            result = self.store.snapshot(wid, db)
            self._remember(db, wid, body, result)
            return result

    def bind_resources(self, wid, body, *, migrate=False):
        with self.store.db(True) as db:
            replay = self._replay(db, wid, body)
            if replay:
                return replay
            row, state = self._type(db, wid, body.expected_revision)
            self.store.assert_mutable(db, wid)
            view = self._resources(db, wid, row, state)
            targets = view['targets'] if migrate else [t for t in view['targets'] if t['role'] == body.role and t['id'] == body.target_id]
            if not targets and not migrate:
                raise HTTPException(422, {'field': body.target_id, 'message': '材料或已批准标准不存在，请刷新后重新选择。'})
            bindings = state.setdefault('type_resource_bindings', {'schema': 'cablesim.type-resource-bindings/1', 'material': {}, 'standard': {}})
            changed = []
            for target in targets:
                if migrate and target['binding']:
                    continue  # migration never overwrites an explicit choice
                resource_id = target['unique_match'] if migrate else str(body.resource_id) if body.resource_id else None
                if migrate and not resource_id:
                    continue
                before = bindings.setdefault(target['role'], {}).get(target['id'])
                if resource_id is None:
                    bindings[target['role']].pop(target['id'], None)
                    if before:
                        changed.append(target['id'])
                    continue
                if target['input_digest'] is None:
                    raise HTTPException(422, {'field': target['id'], 'message': '目标已移除；请解除引用，不能重新绑定。'})
                resource = next((r for r in view['resources'] if r['id'] == resource_id and r['kind'] == ('material' if target['role'] == 'material' else 'rule')), None)
                if not resource:
                    raise HTTPException(422, {'field': target['id'], 'message': '请选择对应类别的已发布资源版本。'})
                pin = {**resource, 'resource_id': resource['id'], 'input_digest': target['input_digest']}
                if pin != before:
                    bindings[target['role']][target['id']] = pin
                    changed.append(target['id'])
            if changed:
                self.store.commit(db, row, state, '核对唯一资源绑定' if migrate else '绑定资源版本')
            row, state = self._type(db, wid)
            result = {**self._resources(db, wid, row, state), 'changed': changed}
            self._remember(db, wid, body, result)
            return result

    def initialize(self):
        with self.store.db(True) as db:
            for sql in (
                '''CREATE TABLE IF NOT EXISTS type_release_scope (
                  workspace TEXT PRIMARY KEY, revision INTEGER NOT NULL, declarations TEXT NOT NULL)''',
                '''CREATE TABLE IF NOT EXISTS type_create_requests (request_id TEXT PRIMARY KEY, request_digest TEXT NOT NULL, workspace TEXT NOT NULL)''',
                '''CREATE TABLE IF NOT EXISTS type_creation_proposals (id TEXT PRIMARY KEY, request_id TEXT UNIQUE NOT NULL, request_digest TEXT NOT NULL, payload TEXT NOT NULL, digest TEXT NOT NULL, created TEXT NOT NULL)''',
                '''CREATE TABLE IF NOT EXISTS type_families (
                  id TEXT PRIMARY KEY, name TEXT NOT NULL, base_reference TEXT NOT NULL,
                  base_document TEXT NOT NULL, head INTEGER NOT NULL DEFAULT 0)''',
                '''CREATE TABLE IF NOT EXISTS type_plans (
                  workspace TEXT PRIMARY KEY, family TEXT NOT NULL, name TEXT NOT NULL,
                  base_reference TEXT NOT NULL, status TEXT NOT NULL, created TEXT NOT NULL,
                  adopted_revision INTEGER, adopted_digest TEXT)''',
                '''CREATE TABLE IF NOT EXISTS type_submissions (
                  id TEXT PRIMARY KEY, workspace TEXT NOT NULL, payload TEXT NOT NULL,
                  digest TEXT NOT NULL, status TEXT NOT NULL, receipt TEXT, created TEXT NOT NULL,
                  asset TEXT)''',
                '''CREATE TABLE IF NOT EXISTS type_requests (
                  workspace TEXT NOT NULL, request_id TEXT NOT NULL, request_digest TEXT NOT NULL,
                  result TEXT NOT NULL, PRIMARY KEY(workspace,request_id))''',
                '''CREATE TABLE IF NOT EXISTS engineering_type_releases (
                  asset TEXT PRIMARY KEY, family TEXT NOT NULL, sequence INTEGER NOT NULL,
                  workspace TEXT NOT NULL UNIQUE, submission TEXT NOT NULL UNIQUE,
                  payload TEXT NOT NULL, digest TEXT NOT NULL, receipt TEXT NOT NULL,
                  UNIQUE(family,sequence))''',
                '''CREATE TABLE IF NOT EXISTS type_document_revisions (
                  id TEXT PRIMARY KEY, workspace TEXT NOT NULL, submission TEXT NOT NULL UNIQUE,
                  version TEXT NOT NULL, summary TEXT NOT NULL, author TEXT NOT NULL, created TEXT NOT NULL,
                  UNIQUE(workspace,version))'''):
                db.execute(sql)

    def _type(self, db, wid, expected=None):
        row, state = self.store.load(db, wid, expected, allow_domain=True)
        if not state.get('domain') or state.get('study_cable_reference') or len(state['domain']['cable_types']) != 1:
            raise HTTPException(422, '需要独立的单型号文档。')
        return row, state

    @staticmethod
    def _base(state):
        base = state.get('type_origin_reference')
        if not base and state.get('type_creation'):
            creation = state['type_creation']
            return {'id': creation['id'], 'name': state['domain']['name'], 'version': '0.1.0-draft', 'content_sha256': creation['initial_document_sha256'], 'source': creation['kind']}
        if not base or not base.get('id') or not base.get('version') or not base.get('content_sha256'):
            raise HTTPException(422, '方案须基于带内容摘要的明确型号版本。')
        return base

    @classmethod
    def _family_id(cls, state):
        base, cable = cls._base(state), state['domain']['cable_types'][0]
        if state.get('type_creation'):
            return 'type/'+state['type_creation']['id']
        if base.get('source') == 'published_type':
            return base['id']
        # Imported manufacturer documents can originate from the same UI scaffold.
        # Construction/rating/conductor identity keeps different types independent.
        return 'type/'+fingerprint({'origin': base['id'], 'type': cable['id'],
            'construction': cable['construction'], 'u0': cable['rating']['u0'],
            'u': cable['rating'].get('u'), 'cores': [(
                c['conductor'].get('nominal_area') or c['conductor']['area'],
                c['conductor']['material'],
            ) for c in cable['cores']]})[:24]

    def _register(self, db, wid, state):
        plan = db.execute('SELECT * FROM type_plans WHERE workspace=?', (wid,)).fetchone()
        if plan:
            return dict(plan)
        base = self._base(state)
        fid = self._family_id(state)
        db.execute('INSERT OR IGNORE INTO type_families VALUES (?,?,?,?,0)',
                   (fid, clean_name(state['domain']['cable_types'][0]['label']),
                    json.dumps(base, ensure_ascii=False), json.dumps(state['domain'], ensure_ascii=False)))
        db.execute('INSERT INTO type_plans VALUES (?,?,?,?,?,?,?,?)',
                   (wid, fid, '基准方案', json.dumps(base, ensure_ascii=False), 'draft', stamp(), None, None))
        return dict(db.execute('SELECT * FROM type_plans WHERE workspace=?', (wid,)).fetchone())

    @staticmethod
    def _replay(db, wid, body):
        row = db.execute('SELECT * FROM type_requests WHERE workspace=? AND request_id=?', (wid, str(body.request_id))).fetchone()
        if row:
            if row['request_digest'] != fingerprint(body.model_dump(mode='json')):
                raise HTTPException(409, '请求标识已用于其他操作。')
            return json.loads(row['result'])

    @staticmethod
    def _remember(db, wid, body, result):
        db.execute('INSERT INTO type_requests VALUES (?,?,?,?)',
                   (wid, str(body.request_id), fingerprint(body.model_dump(mode='json')), json.dumps(result, ensure_ascii=False)))

    def branch(self, wid, body, *, connection=None):
        with (self.store.db(True) if connection is None else nullcontext(connection)) as db:
            previous = self._replay(db, wid, body)
            if previous:
                return previous
            row, state = self._type(db, wid, body.expected_revision)
            plan = self._register(db, wid, state)
            source = db.execute((
                'SELECT a.id,a.asset_id,a.version,a.content_sha256,t.payload,t.digest,t.receipt FROM '
                'engineering_type_releases t JOIN engineering_assets a ON a.id=t.asset WHERE t.workspace=?'
            ), (wid,)).fetchone()
            if source:
                frozen = json.loads(source['payload'])
                self.assets._detail(db, self.assets._load(db, source['id']))
                self._receipt(source['receipt'])
                if fingerprint(frozen) != source['digest'] or fingerprint(frozen['document']) != fingerprint(state['domain']):
                    raise HTTPException(409, '已发布型号与冻结记录不一致。')
            base = ({'id': source['asset_id'], 'version': source['version'], 'content_sha256': source['content_sha256'],
                     'name': clean_name(state['domain']['cable_types'][0]['label']), 'source': 'published_type'}
                    if source else json.loads(plan['base_reference']))
            cloned = deepcopy(state)
            cloned.pop('type_release', None)
            cloned['type_origin_reference'] = base
            cloned['type_plan_source'] = {'workspace': wid, 'revision': row['revision'], 'document_sha256': fingerprint(state['domain'])}
            if body.document:
                cloned['domain'] = body.document.model_dump(mode='json')
                if cloned['domain']['cable_types'][0]['id'] != state['domain']['cable_types'][0]['id']:
                    raise HTTPException(422, '方案须保留同一型号标识。')
            new_id, now = str(uuid4()), stamp()
            encoded = json.dumps(cloned, ensure_ascii=False, allow_nan=False)
            db.execute('INSERT INTO workspaces VALUES (?,?,?,?,?,?)', (new_id, 1, 0, encoded, now, now))
            db.execute('INSERT INTO workspace_history VALUES (?,?,?,?)', (new_id, 0, encoded, '建立型号方案'))
            self.store.archive(db, new_id, 1, cloned)
            db.execute('INSERT INTO type_plans VALUES (?,?,?,?,?,?,?,?)',
                       (new_id, plan['family'], body.name, json.dumps(base, ensure_ascii=False), 'draft', now, None, None))
            self.store.audit(db, new_id, 1, '建立型号方案', json.dumps(cloned['type_plan_source']))
            result = {'workspace_id': new_id, 'family_id': plan['family'], 'base_reference': base, 'name': body.name}
            self._remember(db, wid, body, result)
            return result

    def adopt(self, wid, body, *, connection=None):
        with (self.store.db(True) if connection is None else nullcontext(connection)) as db:
            previous = self._replay(db, wid, body)
            if previous:
                return previous
            row, state = self._type(db, wid, body.expected_revision)
            self.store.assert_mutable(db, wid)
            plan = self._register(db, wid, state)
            if plan['status'] == 'version_draft':
                raise HTTPException(409, '此方案已采纳为版本草稿。')
            db.execute("UPDATE type_plans SET status='version_draft',adopted_revision=?,adopted_digest=? WHERE workspace=?",
                       (row['revision'], fingerprint(state['domain']), wid))
            self.store.audit(db, wid, row['revision'], '采纳为新版本草稿', plan['name'])
            result = {'workspace_id': wid, 'status': 'version_draft', 'adopted_revision': row['revision']}
            self._remember(db, wid, body, result)
            return result

    def evidence(self, wid):
        with self.store.db() as db:
            row, state = self._type(db, wid)
            identities = db.execute('''SELECT id,status,
                json_extract(snapshot,'$.definition.method.plugin_id') AS plugin,
                json_extract(snapshot,'$.definition.method.capability') AS capability,
                json_extract(snapshot,'$.module') AS module,
                instr(output,'"x-cablesim.cad-model":')>0 AS geometry,
                instr(output,'"x-cablesim.type-electrical":')>0 AS electrical,
                instr(output,'"x-cablesim.type-short-circuit":')>0 AS short_circuit,
                instr(output,'"x-cablesim.standard-check":')>0 AS standards,
                json_extract(snapshot,'$.definition.driver.kind')='batch' AS batch
                FROM study_runs WHERE workspace=? ORDER BY sequence DESC LIMIT 100''', (wid,)).fetchall()
            # Current report evidence normally uses one revision. Do not load
            # every historical domain (including embedded provenance snapshots)
            # before presenting the current work surface.
            versions = {row['revision']: state.get('domain')}
        channels, failures, seen_methods, completed_methods = {}, [], set(), set()
        for identity in identities:
            rid=identity['id']
            key=tuple(identity[field] for field in ('plugin','capability','module','geometry','electrical','short_circuit','standards','batch'))
            # Once a verified, matching saved output supplies this method's
            # channels, older successes are history, not report dependencies.
            # Their archives remain fully validated when explicitly opened.
            if identity['status'] in ('succeeded','partial') and key in completed_methods:
                continue
            run = self.research.get_run(wid, rid)
            method = run.get('snapshot', {}).get('definition', {}).get('method', {})
            method_key = (method.get('plugin_id'), method.get('capability'), run.get('snapshot', {}).get('module'))
            if run.get('integrity') != 'verified':
                failures.append({'id': rid, 'message': '运行完整性校验失败。', 'blocking': True})
                continue
            if run.get('status') not in ('succeeded', 'partial'):
                if method_key in seen_methods:
                    continue
                seen_methods.add(method_key)
                reason = (run.get('error') or {}).get('message') or next(
                    ((c.get('error') or {}).get('message') for c in (run.get('output') or {}).get('cases', []) if c.get('error')),
                    '运行未完成。',
                )
                failures.append({'id': rid, 'message': reason, 'blocking': True})
                if is_rating_table(run) and 'rating' not in channels:
                    rows = rating_rows(run)
                    for result in rows:
                        result['value_a'] = None
                        result['reason'] = result['reason'] or reason
                    channels['rating'] = {
                        'run': run, 'rows': rows,
                        'parameters': deepcopy(run['snapshot']['definition']['parameters']),
                    }
                continue
            seen_methods.add(method_key)
            source_revision=run['snapshot']['workspace_revision']
            if source_revision not in versions:
                with self.store.db() as db:
                    historical=db.execute("SELECT json_extract(state,'$.domain') AS domain FROM workspace_revisions WHERE workspace=? AND revision=?",(wid,source_revision)).fetchone()
                versions[source_revision]=json.loads(historical['domain']) if historical and historical['domain'] else None
            version_document = versions[source_revision]
            if not version_document or not self._matches_type(run, version_document):
                failures.append({'id': rid, 'message': '运行的型号输入与当前版本不同。', 'blocking': True})
                continue
            previous_channels=set(channels)
            for case in (run.get('output') or {}).get('cases', []):
                for channel, artifact_key in CHANNELS.items():
                    if artifact_key in case.get('artifacts', {}) and channel not in channels:
                        channels[channel] = {'run': run, 'artifact': deepcopy(case['artifacts'][artifact_key]), 'case_id': case['case_id']}
            if run['snapshot']['definition']['driver']['kind'] == 'batch' and is_rating_table(run) and 'rating' not in channels:
                channels['rating'] = {
                    'run': run, 'rows': rating_rows(run),
                    'parameters': deepcopy(run['snapshot']['definition']['parameters']),
                }
            if set(channels)!=previous_channels and any(identity[field] for field in ('geometry','electrical','short_circuit','standards','batch')):
                completed_methods.add(key)
        return row, state, channels, failures

    @staticmethod
    def _matches_type(run, document):
        target = CableType.model_validate(document['cable_types'][0]).model_dump(mode='json')
        rating = is_rating_table(run)
        if rating:
            for core in target['cores']:
                observed = next((m for m in document.get('measurements', []) if m['cable_type']==target['id']
                                 and m.get('core')==core['id'] and m['quantity']=='r20' and m['basis']=='measurement'), None)
                if observed:
                    core['conductor'].update(r20=observed['value'], r20_basis='measurement')
        inputs = run['snapshot'].get('cases', [])
        def normalized(value):
            try:
                return fingerprint(CableType.model_validate(value).model_dump(mode='json'))
            except ValueError:
                return None
        expected = fingerprint(target)
        return bool(inputs) and all(any(normalized(c)==expected for c in case.get('input',{}).get('cable_types',[])) for case in inputs)

    @staticmethod
    def _source(channel, data):
        run = data['run']
        return {'channel': channel, 'run_id': run['id'], 'study_id': run['study'],
                'input_digest': run['input_digest'], 'output_digest': run['output_digest'],
                'workspace_revision': run['snapshot']['workspace_revision'],
                'study_revision': run['snapshot']['study_revision'], 'method': run['snapshot']['definition']['method'],
                'freshness': run['freshness'], 'status': run['status'], 'version_status': run.get('version_status')}

    def published_specification(self, wid, *, connection=None):
        """Read the original frozen document and verify its actual saved runs.

        Shared by document rendering and portable input evidence. This does not
        rebuild requirements, replace historical methods, or execute a study.
        """
        with (self.store.db() if connection is None else nullcontext(connection)) as db:
            self._type(db,wid)
            published=db.execute('SELECT * FROM engineering_type_releases WHERE workspace=?',(wid,)).fetchone()
        if published is None:
            return None
        payload=json.loads(published['payload'])
        digest=published['digest']
        if fingerprint(payload)!=digest or payload.get('workspace_id')!=wid:
            raise HTTPException(409,'已发布规格书完整性异常。')
        runs=[]
        for source in payload['sources']:
            run=self.research.get_run(wid,source['run_id'])
            if run.get('integrity')!='verified' or any(run.get(key)!=source.get(key) for key in ('input_digest','output_digest')):
                raise HTTPException(409,'已发布规格书来源完整性异常，请核对保存运行。')
            runs.append(run)
        from .version_status import cover_status
        lifecycle={'status':'published','submission_id':published['submission'],
                   'approval':self._receipt(published['receipt']),'asset_id':published['asset'],
                   'stale':False,'operator':{'username':getpass.getuser(),'authority':'local_manual_confirmation'},
                   'version_status':cover_status(runs)}
        return {'record': dict(published), 'payload': payload, 'digest': digest,
                'lifecycle': lifecycle, 'runs': runs}

    def specification(self, wid, audience='customer'):
        published = self.published_specification(wid)
        if published:
            payload, digest, lifecycle = (published[key] for key in ('payload', 'digest', 'lifecycle'))
            return {'payload':payload,'digest':digest,'lifecycle':lifecycle,
                    'ready':not any(c['blocking'] for c in payload['checks']),
                    'html':render_specification(payload,digest,lifecycle,audience),'audience':audience,
                    'revision_draft':self.revision_draft(wid,payload),
                    'generation_endpoint':'/api/types/'+wid+'/specification/generate',
                    'export':{'endpoint':'/api/types/'+wid+'/specification/file','format':'pdf'}}
        row, state, channels, checks = self.evidence(wid)
        d, t = state['domain'], state['domain']['cable_types'][0]
        sources = [self._source(key, data) for key, data in channels.items()]
        check_results(channels, checks)
        data = {key: {k: deepcopy(v) for k, v in item.items() if k != 'run'} for key, item in channels.items()}
        with self.store.db() as db:
            history = self._revisions(db, wid)
            requirement_reviews = self._requirement_reviews(db, wid)
            resource_view = self._resources(db, wid, row, state)
            submitted = db.execute('SELECT * FROM type_submissions WHERE workspace=? ORDER BY rowid DESC LIMIT 1', (wid,)).fetchone()
            plan = db.execute('SELECT * FROM type_plans WHERE workspace=?', (wid,)).fetchone()
            exclusions = self._scope(db, wid, row['revision'])
        payload = {'schema': 'cablesim.type-specification/1', 'renderer': 'type-specification/3',
                   'workspace_id': wid, 'revision': row['revision'], 'name': clean_name(t['label']),
                   'purpose': 'demo' if '演示' in t['label'] or '合成验收数据' in t['label'] or any(s.get('kind')=='demo' for s in d.get(
                       'provenance',
                       {},
                   ).values()) else 'engineering',
                   'base_reference': self._base(state), 'document': deepcopy(d), 'chapters': CHAPTERS,
                   'sources': sources, 'results': data, 'checks': checks, 'revisions': history,
                   'requirement_reviews': requirement_reviews,
                   'source_design': {'id': wid, 'revision': row['revision']},
                   'creation_source': deepcopy(state.get('type_creation', {})),
                   'plan_reference': ({'name': plan['name'], 'status': plan['status'],
                                       'adopted_revision': plan['adopted_revision'],
                                       'source': deepcopy(state.get('type_plan_source', {}))} if plan else None),
                   'resource_bindings': deepcopy(state.get('type_resource_bindings', {}))}
        payload['release_exclusions'] = []
        for check in checks:
            declaration = next((item for item in exclusions if item['check_id'] == check['id'] and
                                item['evidence_digest'] == scope_evidence(check)), None)
            if declaration and can_exclude(check):
                check['blocking'] = False
                check['excluded'] = True
                check['exclusion_reason'] = declaration['reason']
                payload['release_exclusions'].append(deepcopy(declaration))
        for target in resource_view['targets']:
            if target['state'] == 'outdated':
                checks.append({'id': 'resource/'+target['id'], 'channel': 'resources',
                               'message': target['name']+'：'+target['reason'], 'blocking': True})
        digest = fingerprint(payload)
        lifecycle = {'status': 'draft', 'submission_id': None, 'approval': None, 'stale': False}
        if submitted:
            lifecycle = {'status': submitted['status'], 'submission_id': submitted['id'],
                         'approval': self._receipt(submitted['receipt']) if submitted['receipt'] else None,
                         'stale': submitted['digest'] != digest}
        lifecycle['operator'] = {'username': getpass.getuser(), 'authority': 'local_manual_confirmation'}
        from .version_status import cover_status
        verified_runs={item['run']['id']:item['run'] for item in channels.values()}
        lifecycle['version_status'] = cover_status([verified_runs[s['run_id']] if s['run_id'] in verified_runs else self.research.get_run(wid,s['run_id']) for s in payload['sources']])
        return {
            'payload': payload,
            'digest': digest,
            'lifecycle': lifecycle,
            'ready': not any(c['blocking'] for c in payload['checks']),
            'html': render_specification(payload, digest, lifecycle, audience),
            'audience': audience,
            'revision_draft': self.revision_draft(wid, payload),
            'generation_endpoint': '/api/types/'+wid+'/specification/generate',
            'export': {'endpoint':'/api/types/'+wid+'/specification/file', 'format':'pdf'},
        }

    def _validate_sources(self, db, wid, payload):
        row, state = self._type(db, wid, payload['revision'])
        if fingerprint(state['domain']) != fingerprint(payload['document']):
            raise HTTPException(409, '型号输入已变化，请重新生成规格书。')
        if state.get('type_resource_bindings', {}) != payload.get('resource_bindings', {}):
            raise HTTPException(409, '资源版本绑定已变化，请重新生成规格书。')
        current_scope = self._scope(db, wid, payload['revision'])
        active_scope = [item for item in current_scope if any(check['id']==item['check_id'] and
            scope_evidence(check)==item['evidence_digest'] for check in payload['checks'])]
        if sorted(active_scope, key=lambda item: item['check_id']) != sorted(payload.get('release_exclusions', []), key=lambda item: item['check_id']):
            raise HTTPException(409, '本次发布范围声明已变化，请重新提交。')
        if any(t['state'] == 'outdated' for t in self._resources(db, wid, row, state)['targets']):
            raise HTTPException(409, '资源绑定已过期，请重新核对后提交。')
        if self._revisions(db, wid) != payload['revisions'] or self._requirement_reviews(db, wid) != payload['requirement_reviews']:
            raise HTTPException(409, '修订记录或要求批准状态已变化，请重新提交。')
        for source in payload['sources']:
            saved = db.execute('SELECT * FROM study_runs WHERE workspace=? AND id=?', (wid, source['run_id'])).fetchone()
            if not saved or saved['input_digest'] != source['input_digest'] or saved['output_digest'] != source['output_digest']:
                raise HTTPException(409, '运行来源已变化。')
            if saved['status'] not in ('succeeded', 'partial'):
                raise HTTPException(409, '源运行未完成，不能用于审核发布。')
            snapshot = json.loads(saved['snapshot'])
            if fingerprint(snapshot) != saved['input_digest'] or fingerprint(json.loads(saved['output'])) != saved['output_digest']:
                raise HTTPException(409, '运行来源完整性异常。')
            study = self.research.definition(db, wid, saved['study'])
            selected = self.research.module_definition(study['definition'], snapshot.get('module'))
            if study['revision'] != source['study_revision'] or self.research.lock(db, wid, row['revision'], selected['method']) != snapshot['lock']:
                raise HTTPException(409, '研究或方法版本已变化，请重新提交。')
            self.research.resolve(selected['method'])
        return row

    def _revisions(self, db, wid):
        _, state = self._type(db, wid)
        base, inherited = self._base(state), []
        if base.get('source') == 'published_type':
            prior = db.execute('SELECT t.payload FROM engineering_type_releases t JOIN engineering_assets a ON a.id=t.asset '
                               'WHERE a.asset_id=? AND a.version=? AND a.content_sha256=?',
                               (base['id'], base['version'], base['content_sha256'])).fetchone()
            if prior:
                inherited = [r for r in json.loads(prior['payload']).get('revisions', []) if 'version' in r and 'summary' in r]
        return inherited + [dict(r) for r in db.execute(
            'SELECT version,summary,author,created FROM type_document_revisions WHERE workspace=? ORDER BY rowid', (wid,))]

    def revision_draft(self, wid, payload):
        from .type_specification import LAYER_NAMES, number
        with self.store.db() as db:
            count = db.execute('SELECT COUNT(*) FROM type_document_revisions WHERE workspace=?', (wid,)).fetchone()[0]
            prior = db.execute("SELECT json_extract(payload,'$.document') AS document FROM type_submissions WHERE workspace=? ORDER BY rowid DESC LIMIT 1", (wid,)).fetchone()
            plan = db.execute('SELECT f.base_document FROM type_plans p JOIN type_families f ON f.id=p.family WHERE p.workspace=?', (wid,)).fetchone()
        before = json.loads(prior['document']) if prior else json.loads(plan['base_document']) if plan else None
        changes = []
        if before:
            old, new = before['cable_types'][0], payload['document']['cable_types'][0]
            old_layers = [*old['common_layers'], *(layer for core in old['cores'] for layer in core['layers'])]
            new_layers = [*new['common_layers'], *(layer for core in new['cores'] for layer in core['layers'])]
            for left, right in zip(old_layers, new_layers):
                if left['role'] == right['role'] and left['thickness'] != right['thickness']:
                    changes.append(LAYER_NAMES.get(right['role'], '结构层')+'厚度 '+number(left['thickness'],1,1000)+'→'+number(right['thickness'],1,1000)+' mm')
        return {'version':next_version(payload['base_reference']['version'])+'-r'+str(count+1),
                'summary':'；'.join(changes[:8]) or ('更新型号声明与计算依据' if prior else '首次编制产品规格书'),
                'author':getpass.getuser()}

    @staticmethod
    def _requirement_reviews(db, wid):
        if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='requirement_reviews'").fetchone():
            return []
        result = []
        for row in db.execute('SELECT id,revision,receipt,digest FROM requirement_reviews WHERE workspace=? ORDER BY revision', (wid,)):
            receipt = json.loads(row['receipt'])
            if fingerprint(receipt) != row['digest']:
                raise HTTPException(409, '要求批准记录完整性异常。')
            result.append({'id':row['id'], 'revision':row['revision'], 'digest':row['digest'], 'receipt':receipt})
        return result

    def submit(self, wid, body, *, connection=None):
        with (self.store.db() if connection is None else nullcontext(connection)) as db:
            previous = self._replay(db, wid, body)
            if previous:
                return previous
        spec = self.specification(wid)
        if spec['digest'] != body.specification_digest:
            raise HTTPException(409, '规格书内容已变化，请查看最新清单。')
        if spec['payload']['checks'] and not body.acknowledge_checks:
            raise HTTPException(422, {'message': '请核对提交前清单。', 'checks': spec['payload']['checks']})
        proposed = self.revision_draft(wid, spec['payload'])
        with (self.store.db(True) if connection is None else nullcontext(connection)) as db:
            previous = self._replay(db, wid, body)
            if previous:
                return previous
            self.store.assert_mutable(db, wid)
            row, state = self._type(db, wid, body.expected_revision)
            self._validate_sources(db, wid, spec['payload'])
            plan = self._register(db, wid, state)
            if plan['status'] != 'version_draft':
                raise HTTPException(422, '请先采纳方案为新版本草稿。')
            sid = str(uuid4())
            summary = (body.change_summary or proposed['summary']).strip()
            author = (body.author or proposed['author']).strip()
            if not summary or not author:
                raise HTTPException(422, '请填写文档变更摘要和编制人。')
            created = stamp()
            db.execute('INSERT INTO type_document_revisions VALUES (?,?,?,?,?,?,?)',
                       (str(uuid4()), wid, sid, proposed['version'], summary, author, created))
            spec['payload']['revisions'] = self._revisions(db, wid)
            spec['digest'] = fingerprint(spec['payload'])
            db.execute('INSERT INTO type_submissions VALUES (?,?,?,?,?,?,?,?)',
                       (sid, wid, json.dumps(spec['payload'], ensure_ascii=False), spec['digest'], 'submitted', None, created, None))
            self.store.audit(db, wid, row['revision'], '提交规格书审核', sid)
            result = {'submission_id': sid, 'digest': spec['digest'], 'status': 'submitted', 'checks': spec['payload']['checks']}
            self._remember(db, wid, body, result)
            return result

    @staticmethod
    def _human(actor):
        """Local operator identity; replace this seam for enterprise authentication."""
        if actor != 'human':
            raise HTTPException(403, '此操作限本机人工确认；AI 和插件仅可提交审核。')
        return getpass.getuser()

    def _submission(self, db, wid, sid, digest):
        row = db.execute('SELECT * FROM type_submissions WHERE workspace=? AND id=?', (wid, str(sid))).fetchone()
        if not row:
            raise HTTPException(404, '审核提交不存在。')
        payload = json.loads(row['payload'])
        if fingerprint(payload) != row['digest'] or row['digest'] != digest:
            raise HTTPException(409, '审核内容摘要不一致。')
        return row, payload

    @staticmethod
    def _receipt(encoded):
        try:
            receipt = json.loads(encoded)
            digest = receipt['receipt_digest']
            if fingerprint({k:v for k,v in receipt.items() if k != 'receipt_digest'}) != digest:
                raise ValueError('digest')
            return receipt
        except (ValueError, KeyError, TypeError):
            raise HTTPException(409, '人工批准记录完整性异常。') from None

    def approve(self, wid, body, actor, *, connection=None):
        reviewer = self._human(actor)
        with (self.store.db(True) if connection is None else nullcontext(connection)) as db:
            previous = self._replay(db, wid, body)
            if previous:
                return previous
            submission, payload = self._submission(db, wid, body.submission_id, body.specification_digest)
            if submission['status'] != 'submitted':
                raise HTTPException(409, '当前提交不处于待审核状态。')
            self._validate_sources(db, wid, payload)
            if any(c['blocking'] for c in payload['checks']):
                raise HTTPException(422, {'message': '请解决提交清单中的缺项后重新提交。', 'checks': payload['checks']})
            receipt = {'id': str(uuid4()), 'reviewer': reviewer, 'approved_at': stamp(),
                       'decision': 'approved', 'authority': 'local_manual_confirmation',
                       'submission_id': submission['id'], 'specification_digest': submission['digest'],
                       'workspace_revision': payload['revision'], 'sources': payload['sources']}
            receipt['release_exclusions'] = deepcopy(payload.get('release_exclusions', []))
            receipt['receipt_digest'] = fingerprint(receipt)
            db.execute(
                "UPDATE type_submissions SET status='approved',receipt=? WHERE id=?",
                (json.dumps(receipt, ensure_ascii=False), submission['id']),
            )
            self.store.audit(db, wid, payload['revision'], '人工批准规格书', json.dumps(receipt, ensure_ascii=False))
            self._remember(db, wid, body, receipt)
            return receipt

    @staticmethod
    def _scope(db, wid, revision):
        row = db.execute('SELECT revision,declarations FROM type_release_scope WHERE workspace=?', (wid,)).fetchone()
        return json.loads(row['declarations']) if row and row['revision'] == revision else []

    def declare_scope(self, wid, body, actor):
        reviewer = self._human(actor)
        with self.store.db() as db:
            previous = self._replay(db, wid, body)
            if previous:
                return previous
        spec = self.specification(wid)
        if spec['digest'] != body.specification_digest:
            raise HTTPException(409, '校核证据已变化，请先查看当前发布清单。')
        checks = {item['id']: item for item in spec['payload']['checks']}
        declarations = []
        for item in body.exclusions:
            check = checks.get(item.check_id)
            if not check or not can_exclude(check):
                raise HTTPException(422, '只能声明未计算或适用范围外的结果项；失败、不满足、历史结果及审批关口不能声明掉。')
            declarations.append({'check_id': item.check_id, 'title': (check.get('result') or {}).get('title') or check['message'],
                'reason': item.reason, 'reviewer': reviewer, 'declared_at': stamp(),
                'workspace_revision': body.expected_revision, 'authority': 'local_manual_confirmation',
                'evidence_digest': scope_evidence(check)})
        with self.store.db(True) as db:
            previous = self._replay(db, wid, body)
            if previous:
                return previous
            self.store.assert_mutable(db, wid)
            self._type(db, wid, body.expected_revision)
            self._validate_sources(db, wid, spec['payload'])
            db.execute('INSERT OR REPLACE INTO type_release_scope VALUES (?,?,?)',
                       (wid, body.expected_revision, json.dumps(declarations, ensure_ascii=False)))
            self.store.audit(db, wid, body.expected_revision, '人工声明本次发布范围', json.dumps(declarations, ensure_ascii=False))
            result = {'revision': body.expected_revision, 'exclusions': declarations}
            self._remember(db, wid, body, result)
            return result

    def publish(self, wid, body, actor, *, connection=None):
        self._human(actor)
        with (self.store.db(True) if connection is None else nullcontext(connection)) as db:
            previous = self._replay(db, wid, body)
            if previous:
                return previous
            submission, payload = self._submission(db, wid, body.submission_id, body.specification_digest)
            if submission['status'] != 'approved' or not submission['receipt']:
                raise HTTPException(409, '须先取得当前内容的人工批准。')
            self._validate_sources(db, wid, payload)
            receipt = self._receipt(submission['receipt'])
            if receipt['specification_digest'] != submission['digest'] or any(c['blocking'] for c in payload['checks']):
                raise HTTPException(409, '人工批准不属于可发布的当前内容。')
            plan = db.execute('SELECT * FROM type_plans WHERE workspace=?', (wid,)).fetchone()
            family = db.execute('SELECT * FROM type_families WHERE id=?', (plan['family'],)).fetchone()
            base = json.loads(plan['base_reference'])
            latest = db.execute((
                'SELECT a.* FROM engineering_type_releases t JOIN engineering_assets a ON a.id=t.asset WHERE '
                't.family=? ORDER BY t.sequence DESC LIMIT 1'
            ), (plan['family'],)).fetchone()
            if latest and (
                base.get('id'),
                base.get('version'),
                base.get('content_sha256'),
            ) != (latest['asset_id'], latest['version'], latest['content_sha256']):
                raise HTTPException(409, '型号库已有后续版本，请基于最新发布版本建立草稿。')
            version = next_version(base['version'])
            pins = { (p['asset_id'], p['version']): p for role in ('material', 'standard')
                     for p in payload.get('resource_bindings', {}).get(role, {}).values() }
            asset = self.assets._insert(db, AssetRelease(asset_id=plan['family'], version=version, kind='assembly', name=payload['name'],
                  dependencies=tuple(AssetRef(**{k: p[k] for k in ('asset_id','version','content_sha256')}) for p in pins.values()),
                  sources=(SourceReference(
                      kind='project_input',
                      reference='规格书 '+submission['id']+' sha256:'+submission['digest'],
                      reviewed=True,
                  ), SourceReference(kind='project_input', reference=json.dumps({'source_design': {'id': wid, 'revision': payload['revision']}}, separators=(',', ':')), reviewed=True))), '人工批准的型号规格书', managed_type=True)
            db.execute('INSERT INTO engineering_type_releases VALUES (?,?,?,?,?,?,?,?)',
                       (
                           asset,
                           plan['family'],
                           family['head']+1,
                           wid,
                           submission['id'],
                           submission['payload'],
                           submission['digest'],
                           submission['receipt'],
                       ))
            digest = self.assets._load(db, asset)['content_sha256']
            for action, status in (('review', 'reviewed'), ('publish', 'published')):
                db.execute(
                    'UPDATE engineering_assets SET status=?,revision=revision+1,reviewed_sha256=?,updated=? WHERE id=?',
                    (status, digest, stamp(), asset),
                )
                self.assets._event(db, self.assets._load(db, asset), action, '批准人 '+receipt['reviewer']+'；'+receipt['approved_at'])
            db.execute('UPDATE type_families SET head=head+1 WHERE id=?', (plan['family'],))
            db.execute("UPDATE type_plans SET status='published' WHERE workspace=?", (wid,))
            db.execute("UPDATE type_submissions SET status='published',asset=? WHERE id=?", (asset, submission['id']))
            self.store.audit(db, wid, payload['revision'], '发布型号版本', asset)
            result = {
                'status': 'published',
                'asset_id': asset,
                'asset_reference': {'id': plan['family'], 'version': version, 'content_sha256': digest},
                'approval': receipt,
                'source_design': {'id': wid, 'revision': payload['revision']},
            }
            self._remember(db, wid, body, result)
            return result

    def comparison(self, wid):
        with self.store.db() as db:
            _, state = self._type(db, wid)
            current = db.execute('SELECT * FROM type_plans WHERE workspace=?', (wid,)).fetchone()
            base = self._base(state)
            fid = current['family'] if current else self._family_id(state)
            family = db.execute('SELECT * FROM type_families WHERE id=?', (fid,)).fetchone()
            plans = [dict(p) for p in db.execute('SELECT * FROM type_plans WHERE family=? ORDER BY created', (fid,))]
        if not any(p['workspace'] == wid for p in plans):
            plans.insert(0, {'workspace': wid, 'family': fid, 'name': '基准方案', 'status': 'draft', 'base_reference': json.dumps(base)})
        items = []
        requirements = {}
        for plan in plans:
            row, state, channels, failures = self.evidence(plan['workspace'])
            with self.store.db() as db:
                reviews = self._requirement_reviews(db, plan['workspace'])
            checked = channels.get('standards')
            requirement_values = {}
            if checked:
                source = self._source('standards', checked)
                for result in checked.get('artifact', {}).get('rows', []):
                    identity = comparison_requirement(result)
                    requirements.setdefault(identity['id'], identity)
                    requirement_values[identity['id']] = {
                        'verdict': result.get('verdict', 'uncovered'),
                        'state': 'current' if source['freshness'] == 'current' else 'historical',
                        'actual': result.get('actual'), 'margin': result.get('margin'),
                        'unit': result.get('unit'), 'reason': result.get('reason'), 'source': source,
                    }
            for review in reviews:
                for requirement in review.get('items', []):
                    definition = requirement.get('definition', {})
                    identity = {'id': requirement['id'], **{key: definition.get(key) for key in ('title', 'standard', 'clause', 'target')}}
                    requirements.setdefault(identity['id'], identity)
            values = {}
            handlers = {
                'geometry': geometry_metrics, 'rating': rating_metrics,
                'short_circuit': short_circuit_metrics, 'standards': standard_metrics,
            }
            for channel, item in channels.items():
                if channel in handlers:
                    values.update(handlers[channel](state, item, self._source(channel, item)))
            for key, unit in (('outer_diameter','m'),('mass','kg/km'),('copper_mass','kg/km')):
                values.setdefault(key, metric(None, unit, None))
            items.append({**plan, 'base_reference': json.loads(plan['base_reference']), 'revision': row['revision'],
                          'document': state['domain'], 'values': values, 'requirements': requirement_values,
                          'is_baseline': not bool(state.get('type_plan_source')),
                          'sources': [self._source(
                              k,
                              v,
                          ) for k,v in channels.items()], 'issues': failures})
        # Compare the union of bound requirements and every saved check row. A
        # shorter artifact must never silently improve a candidate's coverage.
        for item in items:
            for identity in requirements:
                item['requirements'].setdefault(identity, {
                    'state': 'unrun', 'verdict': None, 'actual': None, 'margin': None,
                    'unit': None, 'reason': '本方案尚无此要求的保存判定；请执行标准核对。', 'source': None,
                })
            if 'standards' in item['values']:
                item['values']['standards']['total'] = len(requirements)
        return {'family_id': fid, 'name': family['name'] if family else clean_name(base.get('name', '型号')),
                'items': items, 'requirements': list(requirements.values())}

    def library(self):
        with self.store.db() as db:
            rows = db.execute(
                'SELECT a.*,t.workspace,t.family,t.submission,t.receipt,t.payload,t.digest '
                'FROM engineering_type_releases t JOIN engineering_assets a ON a.id=t.asset '
                "WHERE a.status='published' ORDER BY a.created DESC"
            ).fetchall()
            result = []
            for row in rows:
                payload = json.loads(row['payload'])
                if fingerprint(payload) != row['digest']:
                    raise HTTPException(409, '型号库版本内容完整性异常。')
                self.assets._detail(db, self.assets._load(db, row['id']))
                result.append({**self.assets._summary(row), 'workspace_id':row['workspace'],
                               'purpose':payload['purpose'], 'specification_digest':row['digest'],
                               'source_design': {'id': row['workspace'], 'revision': payload['revision']},
                               'definition_endpoint':'/api/types/'+row['workspace']+'/specification',
                               'approval':self._receipt(row['receipt'])})
        return {'items': result}


def comparison_requirement(result):
    from .requirements import Requirements
    try:
        identity = Requirements.proposal(result, {})['id']
    except (KeyError, TypeError, ValueError, AttributeError):
        # Incomplete older artifacts remain visible but cannot become bound
        # requirements. Preserve their row identity without inventing targets.
        identity = 'check/'+fingerprint({key: result.get(key) for key in ('id', 'target', 'standard', 'clause')})
    return {'id': identity, **{key: result.get(key) for key in ('title', 'standard', 'clause', 'target')}}


def geometry_metrics(state, item, source):
    artifact, values = item.get('artifact', {}), {}
    values['outer_diameter'] = metric(artifact.get('outer_diameter_m'), 'm', source)
    values['mass'] = metric(artifact.get('mass_kg_per_km'), 'kg/km', source)
    copper = [r for r in artifact.get('layers', []) if r.get('role') == 'conductor']
    conductor = state['domain']['cable_types'][0]['cores'][0]['conductor']
    material = next((m for m in state['domain']['materials'] if m['id'] == conductor['material']), {})
    is_copper = material.get('standard_kind') in (
        'copper',
        'copper_bare',
        'copper_coated',
    ) or material.get('label', '').lower() in ('copper', '铜', 'cu')
    cu_mass = copper[0].get('mass_kg_per_km') if copper and is_copper else None
    values['copper_mass'] = metric(cu_mass, 'kg/km', source)
    return values


def rating_metrics(state, item, source):
    values = {}
    for r in item['rows']:
        condition = {k:v for k,v in r['condition'].items() if k not in ('case_id','name','source','actual_spacing_m')}
        condition = {k:float(format(v,'.12g')) if isinstance(v,float) else v for k,v in condition.items()}
        # Explicit spacing stays in the key; automatic touching
        # spacing follows the variant OD and is recorded per cell.
        key = 'rating/'+fingerprint(condition)[:24]
        values[key] = metric(r['value_a'], 'A', {**source, 'condition': r['condition'], 'case_id': r['case_id']}, r['name'], r['reason'])
    return values


def short_circuit_metrics(state, item, source):
    artifact, values = item.get('artifact', {}), {}
    conductors = [r for r in artifact.get('rows', []) if r['id'].endswith('conductor-adiabatic')]
    merged = bool(conductors) and all((
        r['status'],
        r.get('value'),
        r.get('unit'),
        r.get('formula_inputs'),
    ) == (conductors[0]['status'],conductors[0].get('value'),conductors[0].get('unit'),conductors[0].get('formula_inputs')) for r in conductors)
    for r in conductors[:1] if merged else conductors:
        if r['id'].endswith('conductor-adiabatic'):
            key = 'short_circuit/conductor' if merged else 'short_circuit/'+r['target']['core_id']
            values[key] = metric(
                r.get('value') if r['status']=='available' else None,
                r.get('unit'),
                {**source, 'conditions': item['run']['snapshot']['definition']['parameters']},
                '导体短路容量（每芯）' if merged else r['title'],
                r.get('reason'),
            )
    return values


def standard_metrics(state, item, source):
    artifact, values = item.get('artifact', {}), {}
    rows = artifact.get('rows', [])
    values['standards'] = metric(sum(r.get('verdict') == 'passed' for r in rows), '项', source, '标准核对通过')
    values['standards']['total'] = len(rows)
    return values


def check_results(channels, checks):
    for key in ('geometry', 'electrical', 'rating', 'short_circuit', 'standards'):
        item = channels.get(key)
        if not item:
            checks.append({
                'id': key+'/missing',
                'channel': key,
                'message': dict(geometry='结构推导', electrical='电气参数', rating='载流量表', short_circuit='短路容量', standards='标准核对')[key]+'尚无保存运行。',
                'blocking': True,
            })
            continue
        if item['run']['freshness'] != 'current':
            checks.append({'id': key+'/historical', 'channel': key, 'message': '所引运行为历史结果，请重新运行'+CHANNEL_NAMES.get(key,'对应模块')+'。', 'blocking': True})
        if item['run']['status'] not in ('succeeded', 'partial'):
            checks.append({'id': key+'/failed', 'channel': key, 'message': '所引运行未完成，请重新运行'+CHANNEL_NAMES.get(key,'对应模块')+'。', 'blocking': True})
        artifact = item.get('artifact', {})
        if key in ('electrical', 'short_circuit', 'standards'):
            if not artifact.get('rows'):
                checks.append({'id': key+'/empty', 'channel': key, 'message': '所引运行没有可交付的结果行，请重新计算。', 'blocking': True})
            for result in artifact.get('rows', []):
                unavailable = result.get('verdict') in (
                    'uncovered',
                    'missing',
                    'fail',
                    'failed',
                ) if key == 'standards' else result.get('status') not in ('available',)
                if unavailable:
                    checks.append({
                        'id': key+'/'+result['id'],
                        'channel': key,
                        'message': result.get(
                            'title',
                            result['id'],
                        )+'：'+str(result.get('reason') or {'missing':'缺项，请补齐对应输入或实测值','uncovered':'标准未覆盖，请核对适用范围与依据','failed':'不满足要求，请修正输入后重新核对','fail':'不满足要求，请修正输入后重新核对'}.get(result.get('verdict') or result.get('status'),'尚无可交付结果')).rstrip('。')+'。',
                        'blocking': True,
                        'result': deepcopy(result),
                    })
        if key == 'geometry' and artifact.get('mass_kg_per_km') is None:
            checks.append({'id': 'geometry/mass', 'channel': key, 'message': '单位长度用料缺少完整材料密度或构造输入。', 'blocking': True,
                'quantities': deepcopy([row for row in artifact.get('layers', []) if row.get('mass_kg_per_km') is None])})
        if key == 'rating':
            if not item.get('rows'):
                checks.append({'id': 'rating/empty', 'channel': key, 'message': '尚无载流量工况结果，请先配置并计算工况。', 'blocking': True})
            for result in item['rows']:
                if result['value_a'] is None:
                    checks.append({
                        'id': 'rating/'+result['case_id'],
                        'channel': key,
                        'message': result['name']+'：'+str(result['reason'] or result['status'])+'。',
                        'blocking': True,
                    })


def project_basis_records(value, archive):
    """Display projection only; immutable evidence and its digest stay intact."""
    if isinstance(value, list):
        for child in value:
            project_basis_records(child, archive)
    elif isinstance(value, dict):
        records = value.pop('basis_references', None)
        if records:
            value['basis_records_ref'] = {'url': archive, 'sha256': fingerprint(records)}
        for child in list(value.values()):
            project_basis_records(child, archive)


def can_exclude(check):
    result = check.get('result') or {}
    if (result.get('status') in ('failed', 'fail') or result.get('verdict') in ('failed', 'fail') or
            result.get('satisfied') is False):
        return False
    if check.get('id') == 'geometry/mass' and check.get('channel') == 'geometry':
        return True  # Explicit dimensions-only publication; no mass claim is made.
    return check.get('channel') in ('electrical', 'short_circuit', 'standards') and (
        result.get('status') in ('missing', 'uncovered', 'not_applicable') or
        result.get('verdict') in ('missing', 'uncovered'))


def scope_evidence(check):
    return fingerprint(check.get('result') or {key:check.get(key) for key in ('id','channel','message','quantities')})


def metric(value, unit, source, title=None, reason=None):
    return {'value': value, 'unit': unit, 'source': source, 'title': title, 'reason': reason,
            'state': 'missing' if value is None else 'historical' if source and source['freshness'] != 'current' else 'current'}


def next_version(version):
    match = re.fullmatch(r'(\d+)\.(\d+)\.(\d+)(?:-[A-Za-z0-9.-]+)?', version)
    return f'{match[1]}.{match[2]}.{int(match[3])+1}' if match else '1.0.0'


def make_router(service):
    router = APIRouter(prefix='/api/types', tags=['Type versions'])
    @router.post('/{wid}/release-scope')
    def declare_scope(wid: str, body: ReleaseScope, x_cablesim_actor: str | None = Header(default=None)):
        return service.declare_scope(wid, body, x_cablesim_actor)
    @router.post('/{wid}/short-circuit-basis')
    def short_circuit_basis(wid: str, body: AnalysisBasis):
        from .requirements import resolve_short_circuit_basis
        with service.store.db() as db:
            _,state=service._type(db,wid,body.expected_revision)
        plugin=service.research.registry().plugins.get('cablesim.type-electrical')
        if not plugin:
            raise HTTPException(503,'未安装型号电气与短路方法。')
        parameters={**body.parameters,'cable_type_id':state['domain']['cable_types'][0]['id']}
        return resolve_short_circuit_basis(service.research,{**service.research.pin(plugin),'capability':'short-circuit'},state['domain'],parameters)
    def creation_call(call):
        try:
            return call()
        except PluginHostError as error:
            raise HTTPException(error.status, {'code': error.code, 'message': error.message}) from None
        except ValidationError as error:
            raise HTTPException(422, {'message': '请补齐或修正结构字段。', 'fields': [{'field': '/'+ '/'.join(map(str, e['loc'])), 'message': e['msg']} for e in error.errors()]}) from None
        except ValueError as error:
            raise HTTPException(422, {'message': str(error)}) from None
    @router.get('/creation-options')
    def creation_options():
        return creation_call(service.creation_options)
    @router.post('/creation-proposals')
    def creation_proposal(body: NewTypeProposal):
        return creation_call(lambda: service.propose_type(body))
    @router.post('', status_code=201)
    def create(body: NewType, x_cablesim_actor: str | None = Header(default=None)):
        return creation_call(lambda: service.create_type(body, x_cablesim_actor))
    @router.put('/{wid}/document')
    def save_document(wid: str, body: SaveTypeDocument):
        return creation_call(lambda: service.save_document(wid, body))
    @router.get('/library')
    def library():
        return service.library()
    @router.get('/{wid}/comparison')
    async def comparison(wid: str, request: Request):
        from .read_responses import read_response
        return await read_response(service.research,('type-comparison',wid),dict,
            lambda:service.comparison(wid),request=request)
    @router.get('/{wid}/resources')
    async def resources(wid: str, request: Request):
        from .read_responses import read_response
        return await read_response(service.research, ('type-resources', wid), dict,
            lambda: service.resources(wid), request=request)
    @router.get('/{wid}/workspace')
    async def type_workspace(wid: str, request: Request):
        from .read_responses import read_response
        def load():
            with service.store.db() as db:
                service._type(db, wid)
            # Preserve all editable facts, provenance, lifecycle and undo
            # metadata. Only transport/ETag reuse changes, never the document.
            return service.store.snapshot(wid)
        return await read_response(service.research, ('type-workspace', wid), dict, load, request=request)
    @router.post('/{wid}/resources/bind')
    def bind_resource(wid: str, body: BindResource):
        return service.bind_resources(wid, body)
    @router.post('/{wid}/resources/material-preview')
    def preview_material_bindings(wid: str, body: PreviewMaterialBindings):
        return service.preview_material_bindings(wid, body)
    @router.post('/{wid}/resources/material-confirm')
    def confirm_material_bindings(wid: str, body: ConfirmMaterialBindings):
        return service.confirm_material_bindings(wid, body)
    @router.post('/{wid}/resources/migrate')
    def migrate_resources(wid: str, body: MigrateResources):
        return service.bind_resources(wid, body, migrate=True)
    @router.get('/{wid}/material-comparison')
    def material_comparison(wid: str, revision: int | None = None):
        return service.material_comparison(wid, revision)
    @router.post('/{wid}/material-comparison/adopt')
    def adopt_material_value(wid: str, body: AdoptMaterialValue):
        return creation_call(lambda: service.adopt_material_value(wid, body))
    @router.post('/{wid}/plans', status_code=201)
    def branch(wid: str, body: Branch):
        return service.branch(wid, body)
    @router.post('/{wid}/adopt')
    def adopt(wid: str, body: Adopt):
        return service.adopt(wid, body)
    @router.get('/{wid}/specification')
    async def specification(wid: str, request: Request, audience: Literal['customer', 'internal'] = 'customer',view:Literal['full','detail']='full'):
        from .read_responses import read_response
        from .verified_executor import verification_scope
        def load():
            with verification_scope():
                result=service.specification(wid,audience)
                if view=='detail':
                    # The rendered document and quantities are identical. Exact
                    # solids are archive evidence, not a second UI data table.
                    payload=result['payload']
                    source=next((s for s in payload['sources'] if s['channel']=='geometry'),None)
                    if source:
                        archive=f'/api/workspaces/{wid}/studies/{source["study_id"]}/runs/{source["run_id"]}?view=full'
                        def project(value):
                            if not isinstance(value,dict):return
                            if any(key in value for key in ('step_text','brep_text','display_mesh','section_outline_brep')):
                                value['exact_geometry_ref']={'url':archive,'sha256':fingerprint(value)}
                            for key in ('step_text','brep_text','display_mesh','section_outline_brep'):
                                value.pop(key,None)
                        geometry=payload['results'].get('geometry',{}).get('artifact',{})
                        project(geometry)
                        for layer in geometry.get('layers',[]):project(layer)
                        for check in payload['checks']:
                            if check.get('channel')=='geometry':
                                project(check.get('result'))
                                for layer in check.get('quantities',[]):project(layer)
                    result['payload_full_ref']={'url':f'/api/types/{wid}/specification?audience={audience}&view=full','digest':result['digest']}
                    project_basis_records(payload['results'], result['payload_full_ref']['url'])
                    project_basis_records(payload['checks'], result['payload_full_ref']['url'])
                return result
        return await read_response(service.research,('type-specification',wid,audience,view),dict,load,request=request)
    @router.post('/{wid}/specification/generate')
    def generate_specification(wid: str, body: GenerateSpecification):
        from .specification_generation import generate
        from .requirements import Requirements, ResolveBasis
        from .contracts import CreateStudy, UpdateStudy
        from uuid import uuid5
        registry=service.research.registry()
        if 'cablesim.standard-check' in registry.plugins and 'cablesim.standards-basis' in registry.plugins:
            with service.store.db() as db:
                service._type(db,wid,body.expected_revision)
                if service._replay(db,wid,body): return generate(service,wid,body)
            with service.store.db() as db:
                _,state=service._type(db,wid,body.expected_revision)
            method={**service.research.pin(registry.plugins['cablesim.standard-check']),'capability':'dimensions'}
            existing=next((s for s in reversed(service.research.list_studies(wid))
                if s['definition']['method']['plugin_id']=='cablesim.standard-check' and s['definition']['method']['capability']=='dimensions'),None)
            saved=existing['definition'].get('parameters',{}) if existing else {}
            refs=saved.get('basis_references',{})
            basis_pin=service.research.pin(registry.plugins['cablesim.standards-basis'])
            reusable=(bool(refs) and saved.get('basis_cable_sha256')==fingerprint(state['domain']['cable_types'][0])
                and all(ref.get('workspace_revision')==body.expected_revision and ref.get('release_digest')==basis_pin['release_digest'] for ref in refs.values()))
            basis={'parameters':saved} if reusable else Requirements(service.research).resolve_basis(wid,ResolveBasis(
                request_id=uuid5(body.request_id,'standards-basis'),expected_revision=body.expected_revision))
            definition={**(existing['definition'] if existing else {'title':'标准核对','input_source':'domain'}),
                'method':method,'parameters':{'cable_type_id':state['domain']['cable_types'][0]['id'],**basis['parameters']}}
            if not existing:
                service.research.save(wid,CreateStudy(expected_revision=body.expected_revision,**definition))
            elif existing['definition']!=definition:
                service.research.save(wid,UpdateStudy(expected_revision=body.expected_revision,expected_study_revision=existing['revision'],**definition),existing['id'])
        return generate(service, wid, body)
    @router.get('/{wid}/specification/file')
    def specification_file(wid: str, expected_revision: int, specification_digest: str, audience: Literal['customer', 'internal'] = 'customer'):
        from .specification_pdf import render_pdf
        spec = service.specification(wid, audience)
        if spec['payload']['revision'] != expected_revision or spec['digest'] != specification_digest:
            raise HTTPException(409, '规格书内容或修订已变化，请重新读取后导出。')
        if audience == 'customer':
            from .specification_generation import generation_gap, ORDER
            _, _, channels, _ = service.evidence(wid)
            for channel in ORDER:
                gap = generation_gap(channel, channels.get(channel), spec['payload'].get('release_exclusions', []))
                if gap:
                    raise HTTPException(422, {'message':'请先生成规格书。'+gap, 'channel':channel})
        try:
            data = render_pdf(spec, audience)
        except ImportError:
            raise HTTPException(503, '规格书 PDF 环境缺失，请按宿主依赖清单安装 PyMuPDF 和 ReportLab。') from None
        except ValueError as failure:
            raise HTTPException(422, str(failure)) from None
        return Response(data, media_type='application/pdf', headers={
            'Content-Disposition':'attachment; filename="cable-specification.pdf"',
            'X-Artifact-SHA256':sha256(data).hexdigest(), 'X-Specification-SHA256':spec['digest'],
            'X-Specification-Audience':audience,
            'Cache-Control':'no-store',
        })
    @router.post('/{wid}/measurements')
    def save_measurements(wid: str, body: SaveMeasurements):
        return service.save_measurements(wid, body)
    @router.get('/standards-summaries')
    async def standards_summaries(request: Request, wid: list[str] = Query(..., min_length=1, max_length=100)):
        from .read_responses import read_response
        identities = tuple(dict.fromkeys(wid))
        return await read_response(service.research, ('type-standards-summaries', identities), dict,
            lambda: service.standards_summaries(identities), request=request)

    @router.get('/{wid}/standards-summary')
    async def standards_summary(wid: str, request: Request):
        from .read_responses import read_response
        return await read_response(service.research,('type-standards-summary',wid),dict,
            lambda:service.standards_summary(wid),request=request)
    @router.get('/{wid}/display-runs')
    async def display_runs(wid: str, request: Request, after: int=Query(0,ge=0), limit: int=Query(100,ge=1,le=100),recent:bool=False,
                           module:Literal['structure','requirements','standard-check','electrical','short-circuit','rating-table','comparison','specification']|None=None):
        from .read_responses import read_response
        from .responses import RunDetailResponse
        return await read_response(service.research,('type-display-runs',wid,after,limit,recent,module),dict[str,list[RunDetailResponse]|int|bool|None],
            lambda:service.display_runs(wid,after,limit,recent,module),request=request,exclude_unset=True)
    @router.get('/{wid}/measurements/reports/{report_id}')
    def measurement_report(wid: str, report_id: str):
        return service.measurement_report(wid, report_id)
    @router.post('/{wid}/submissions', status_code=201)
    def submit(wid: str, body: Submit):
        return service.submit(wid, body)
    @router.post('/{wid}/approve')
    def approve(wid: str, body: Approval, x_cablesim_actor: str | None = Header(default=None)):
        return service.approve(wid, body, x_cablesim_actor)
    @router.post('/{wid}/publish')
    def publish(wid: str, body: Publish, x_cablesim_actor: str | None = Header(default=None)):
        return service.publish(wid, body, x_cablesim_actor)
    return router
