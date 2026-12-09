"""Read saved type facts and prepare edits through the ordinary domain editor."""
from copy import deepcopy
import json
from math import isfinite
from typing import Literal

from fastapi import HTTPException
from fastapi.exceptions import RequestValidationError
from pydantic import Field, TypeAdapter, ValidationError

from backend.domain.editing import DraftDomainDocument, resolve_edit
from backend.domain.guards import check_locks, describe_locks, pointer, value_at
from backend.domain.models import Layer
from backend.kernel.type_versions import Types, check_results, checked_type_document
from backend.kernel.workspace import fingerprint
from backend.index import get_index
from backend.schemas import StrictModel

from .contracts import ToolResult
from .context_builder import fits
from .fields import check_edits, domain_metadata, displayed, stored, target


def reject(code, path, message):
    raise HTTPException(422, {'code': code, 'path': path, 'message': message})


def validate_type(state):
    if not (state.get('type_origin_reference') or state.get('type_creation')) or state.get('study_cable_reference') or len(state.get('domain', {}).get('cable_types', [])) != 1:
        reject('TYPE_WORKSPACE_REQUIRED', '/type_id', '请选择独立的型号设计工作区；工程内锁定的型号版本引用不能作为型号设计修改。')


def metadata(path):
    spec = domain_metadata(path)
    if spec['x-unit']['si'] == 'm':
        spec = {**spec, 'x-unit': {**spec['x-unit'], 'display': 'mm', 'scale': 1000}}
    return spec


def diagnostic_path(error, document, fallback):
    loc = error.errors()[0]['loc']
    tokens = []; current = document
    for token in loc:
        if token in ('body', 'document') and not tokens: continue
        if isinstance(current, list) and isinstance(token, int) and token < len(current):
            child = current[token]; token = child.get('id') or child.get('role') or token
            current = child
        elif isinstance(current, dict) and token in current: current = current[token]
        else: return pointer(*tokens) if tokens else fallback
        tokens.append(token)
    return pointer(*tokens) if tokens else fallback


class LayerOperation(StrictModel):
    op: Literal['insert_layer', 'remove_layer']
    core_id: str | None = None
    role: str
    before_role: str | None = None
    material: str | None = None
    thickness: float | None = Field(default=None, gt=0)
    unit: Literal['mm'] | None = None


def apply_layer_ops(document, cable, raw, source):
    operations = TypeAdapter(list[LayerOperation]).validate_python(raw)
    for operation in operations:
        core = next((core for core in cable['cores'] if core['id'] == operation.core_id), None)
        if operation.core_id and not core:
            reject('TYPE_CORE_NOT_FOUND', '/layer_ops', '请选择此型号内的既有线芯。')
        layers = core['layers'] if core else cable['common_layers']
        root = (('cores', core['id'], 'layers') if core else ('common_layers',))
        path = pointer('cable_types', cable['id'], *root, operation.role)
        existing = next((item for item in layers if item['role'] == operation.role), None)
        if operation.op == 'remove_layer':
            if not existing:
                reject('TYPE_LAYER_NOT_FOUND', path, '该结构层不存在。')
            layers.remove(existing)
            document['provenance'] = {key: value for key, value in document['provenance'].items()
                                      if key != path and not key.startswith(path + '/')}
            continue
        if existing:
            reject('TYPE_LAYER_EXISTS', path, '同一线芯或公共结构中已有此层。')
        if operation.unit != 'mm' or operation.thickness is None or operation.material not in {m['id'] for m in document['materials']}:
            reject('TYPE_LAYER_INPUT_REQUIRED', path, '添加层需要已有材料 ID 和带 mm 单位的厚度。')
        before = next((item for item in layers if item['role'] == operation.before_role), None)
        if operation.before_role and not before:
            reject('TYPE_LAYER_NOT_FOUND', path, '指定的插入位置不存在。')
        layer = Layer(role=operation.role, material=operation.material, thickness=operation.thickness/1000)
        layers.insert(layers.index(before) if before else len(layers), layer.model_dump(mode='json', exclude_none=True))
        document['provenance'][path] = source


def resolve_type_edit(state, document):
    if state['domain']['schema_version'] in ('cablesim.type-draft/1', 'cablesim.type-draft/2'):
        check_locks(state, document)
        return checked_type_document(document)
    return resolve_edit(state, DraftDomainDocument.model_validate(document))


def candidate(state, changes, proposal_id, *, layer_ops=()):
    if changes or not layer_ops:
        check_edits(changes)
    validate_type(state)
    incomplete = state['domain']['schema_version'] in ('cablesim.type-draft/1', 'cablesim.type-draft/2')
    fallback_path = changes[0]['path'] if changes else '/layer_ops'
    document = deepcopy(state['domain']); edits = []
    cable = document['cable_types'][0]; prefix = pointer('cable_types', cable['id'])
    source = {'kind': 'user', 'reviewed': False,
              'reference': 'Agent 型号方案 ' + proposal_id + '；设计输入，未自动标为厂家实测或标准符合。'}
    try:
        apply_layer_ops(document, cable, layer_ops, source)
    except ValidationError as error:
        reject('TYPE_LAYER_INVALID', '/layer_ops', str(error.errors()[0]['msg']))
    for change in changes:
        path = change['path']
        if not path.startswith(prefix + '/'):
            reject('TYPE_FIELD_NOT_EDITABLE', path, '型号方案只修改本型号结构与额定要求；不能替换材料物性、来源、工程或整组对象。')
        parent, key = target(document, path, stable=True, allow_missing=incomplete)
        unit = metadata(path)['x-unit']; value = change['value']
        if unit['si'] and (type(value) not in (int, float) or not isfinite(value) or change.get('unit') is None):
            reject('TYPE_UNIT_REQUIRED', path, '工程量必须给有限数值和明确单位：' + str(unit['display']) + '。')
        try: value = stored(value, unit, change.get('unit'))
        except HTTPException as error:
            raise HTTPException(error.status_code, {**error.detail, 'path': path}) from None
        if key == 'material' and value not in {m['id'] for m in document['materials']}:
            reject('TYPE_MATERIAL_NOT_FOUND', path, '材料引用必须来自此型号文档中已有的明确材料；请先在型号工作台导入并核对所需材料版本。')
        parent[key] = value; edits.append({'path': path, 'value': value})
        document.setdefault('provenance', {})[path] = source
    try: resolved = resolve_type_edit(state, document)
    except (ValidationError, RequestValidationError) as error:
        reject('TYPE_INPUT_INVALID', diagnostic_path(error, document, fallback_path), str(error.errors()[0]['msg']))
    except HTTPException as error:
        if error.status_code == 422 and isinstance(error.detail, dict):
            raise
        path = fallback_path
        for lock in describe_locks(state):
            if lock['path'] in str(error.detail):
                path = next((p for p in lock['targets'] if value_at(state['domain'], p) != value_at(document, p)),
                    next(iter(lock['targets']),path))
        reject('TYPE_FIELD_LOCKED', path, str(error.detail))
    from .drafts import review_changes
    differences = review_changes(state['domain'], resolved, type_workspace=True)
    if not differences: reject('TYPE_NO_CHANGE', fallback_path, '方案没有实际字段变化。')
    return resolved, edits, differences


def check_summary(check, channels, workspace):
    """Project saved checks, never their nested provenance or geometry archive.

    A check is one paginated item. Copying an entire input-source receipt or CAD
    layer into that item makes even a one-item page unreadable. Exact reported
    facts and missing-input identities remain here; the original run stays in
    the ordinary saved archive and is not edited by this projection.
    """
    def pick(value, keys):
        return {key: deepcopy(value[key]) for key in keys if key in value}

    brief = pick(check, ('id', 'channel', 'message', 'blocking', 'excluded', 'exclusion_reason',
                         'path', 'label', 'status', 'reason', 'missing'))
    result = check.get('result')
    if isinstance(result, dict):
        brief['result'] = pick(result, (
            'id', 'title', 'target', 'standard', 'clause',
            'actual', 'actual_unrounded', 'design_actual', 'limit', 'value', 'unit', 'margin', 'comparison',
            'verdict', 'status', 'satisfied', 'reason', 'basis', 'source_status',
            'missing', 'missing_parameters',
        ))
        # Keep the complete check sentence once. Only demonstrably identical
        # labels/reasons/identities are removed; numbers, nulls and missing facts
        # are never coalesced or inferred from one another.
        message = check.get('message', '')
        if isinstance(message, str):
            title = result.get('title')
            if isinstance(title, str) and message.startswith(title + '：'):
                brief['result'].pop('title', None)
            reason = result.get('reason')
            if isinstance(reason, str) and message.rstrip('。').endswith(reason.rstrip('。')):
                brief['result'].pop('reason', None)
        if isinstance(check.get('channel'), str) and isinstance(result.get('id'), str) \
                and check.get('id') == check['channel'] + '/' + result['id']:
            brief['result'].pop('id', None)
        if 'basis_missing_fields' in result:
            brief['result']['basis_missing_fields'] = [
                pick(item, ('field', 'label', 'unit', 'type', 'storage', 'required', 'status', 'reason'))
                if isinstance(item, dict) else deepcopy(item) for item in result['basis_missing_fields']]
    if isinstance(check.get('quantities'), list):
        brief['quantities'] = [pick(item, ('entity', 'core_id', 'role', 'material', 'material_label',
            'mass_kg_per_km', 'density_kg_m3', 'quantity_missing'))
            for item in check['quantities'] if isinstance(item, dict)]
    channel = check.get('channel')
    if channel in channels:
        origin = Types._source(channel, channels[channel])
        brief['source'] = pick(origin, ('channel', 'run_id', 'study_id', 'input_digest', 'output_digest',
            'workspace_revision', 'study_revision', 'method', 'freshness', 'status'))
        if channels[channel].get('case_id') is not None:
            brief['source']['case_id'] = channels[channel]['case_id']
        brief['source']['archive_url'] = (f'/api/workspaces/{workspace}/studies/{origin["study_id"]}'
                                          f'/runs/{origin["run_id"]}?view=full')
    return brief


def read(research, task, args):
    wid = args.get('type_id',task['workspace_id']); view = args.get('view', 'summary')
    types = Types(research, None)
    with research.store.db() as db:
        row, state = types._type(db, wid); validate_type(state)
        if args.get('expected_revision',row['revision'])!=row['revision']:
            raise HTTPException(409,{'code':'TYPE_REVISION_CONFLICT','path':'/expected_revision','message':'型号分页基准修订已变化，请从第一页重读。'})
        if wid == task['workspace_id'] and row['revision'] != task['workspace_revision']:
            raise HTTPException(409, {'code':'TYPE_REVISION_CONFLICT','path':'/type_id',
                'message':'型号修订已变化，请刷新型号并建立当前修订的会话。'})
        plan = db.execute('SELECT family FROM type_plans WHERE workspace=?', (wid,)).fetchone()
        plans = [dict(p) for p in db.execute('SELECT workspace,name,status,base_reference FROM type_plans WHERE family=? ORDER BY created',
            (plan['family'],))] if plan else []
        submitted = db.execute("SELECT id,status,digest,receipt,json_extract(payload,'$.revision') AS revision FROM type_submissions WHERE workspace=? ORDER BY rowid DESC LIMIT 1", (wid,)).fetchone()
        released = db.execute('SELECT asset FROM engineering_type_releases WHERE workspace=?', (wid,)).fetchone()
    card = get_index(research).snapshot().cards.get(('type', wid))
    entries = []; document = state['domain']; cable = document['cable_types'][0]
    source = {'kind':'saved_type_input','type_id':wid,'revision':row['revision'],'digest':fingerprint(document)}
    def add(section, **values): entries.append({'section':section, **values})
    base=state.get('type_origin_reference') or {}
    creation=state.get('type_creation') or {}
    identity_keys=('id','name','version','content_sha256','source','document_id','proposal_id')
    created_source=creation.get('source') or {}
    # Imported provenance and standard proposal tables may be large. The
    # overview carries saved identities, not another copy of those documents.
    creation_summary={key:creation[key] for key in ('id','kind','created') if key in creation}
    if creation:
        creation_summary['source']={key:created_source[key] for key in identity_keys if key in created_source}
        creation_summary['source']['methods']=[item.get('method') for item in created_source.get('methods',[]) if isinstance(item,dict)]
    add('overview', object=card, construction=cable['construction'], base_reference={key:base[key] for key in identity_keys if key in base} or None,
        creation=creation_summary or None,
        locks=describe_locks(state), source=source)
    if view in ('summary', 'input', 'structure', 'review'):
        def fields(item, tokens):
            if isinstance(item, dict):
                for key, child in item.items():
                    if key != 'id': fields(child, [*tokens, key])
            elif isinstance(item, list):
                for child in item: fields(child, [*tokens, child.get('id') or child.get('role')])
            else:
                path = pointer(*tokens)
                try: spec = metadata(path)
                except HTTPException: return  # No guessed unit for unregistered fields.
                if view == 'review' and tokens[-1] not in ('thickness','material','u0','u','um'): return
                if item is None:
                    if document.get('schema_version') in ('cablesim.type-draft/1','cablesim.type-draft/2'):
                        add('checks',id=path,path=path,label=spec['title'],message='草稿字段尚未填写；请在型号工作台核对所需输入及来源。',blocking=True,source=source)
                    return
                add('structure', path=path, label=spec['title'], value=displayed(item, spec['x-unit']), unit=spec['x-unit']['display'],
                    source={**source,'path':path,'provenance':document.get('provenance',{}).get(path)},
                    material=next(({'id':m['id'],'name':m['label'],'source':document.get('provenance',{}).get(pointer('materials',m['id']))}
                        for m in document['materials'] if m['id']==item), None) if tokens[-1]=='material' else None)
        fields(cable, ['cable_types', cable['id']])
    if view in ('summary','plans'):
        for plan in plans: add('plans', **{**plan, 'base_reference':json.loads(plan['base_reference'])})
        if not plans: add('plans', reason='尚未保存其他型号方案。')
    if view in ('summary','specification','review'):
        lifecycle = {'status':submitted['status'] if submitted else 'draft','submission_id':submitted['id'] if submitted else None,
            'stale':bool(submitted and submitted['revision'] != row['revision']), 'published_asset_id':released['asset'] if released else None}
        if submitted and submitted['receipt']: lifecycle['approval']=types._receipt(submitted['receipt'])
        add('specification', **lifecycle)
    if view in ('summary','structure','requirements','runs','review'):
        evidence_row, evidence_state, channels, checks = types.evidence(wid)
        if evidence_row['revision'] != row['revision'] or fingerprint(evidence_state['domain']) != source['digest']:
            raise HTTPException(409, {'code':'TYPE_REVISION_CONFLICT','path':'/type_id','message':'读取期间型号输入变化，请刷新后重读。'})
        check_results(channels, checks)
        for check in checks: add('checks', **check_summary(check, channels, wid))
        for channel, item in channels.items():
            run = item['run']; origin = types._source(channel, item)
            add('runs', run_id=run['id'], study_id=run['study'], channel=channel, source=origin)
            if channel == 'standards' and view in ('summary','requirements','review'):
                for check in item['artifact'].get('rows', []):
                    values = {key:check.get(key) for key in ('id','title','target','standard','clause','printed_page','pdf_page','verdict','reason','source_status')}
                    add('requirements', **values, source=origin, quantities=[{'key':key,'value':check.get(key),'unit':check.get('unit')}
                        for key in ('actual','limit')])
            if channel == 'geometry' and view in ('summary','structure'):
                artifact = item['artifact']
                add('diameter_chain', key='outer_diameter', value=artifact.get('outer_diameter_m'), unit='m', source=origin)
                for layer in artifact.get('layers', []):
                    add('diameter_chain', label=layer.get('role'), source=origin, quantities=[{'key':key,'value':layer.get(key),'unit':'m'}
                        for key in ('inner_diameter_m','outer_diameter_m','thickness_m') if key in layer])
    after = args.get('after',0); limit = args.get('limit',20)
    data = {'object':card,'type_id':wid,'type_revision':row['revision'],'view':view,'total':len(entries),'items':[], 'next_page':None}
    if view in ('summary','structure','requirements','runs','review'):
        data['check_details'] = '核对项仅含保存事实、状态和缺项摘要；source.index 指向当前页 data.sources。完整来源、标准依据及几何明细保留在型号工作台和来源 archive_url 指向的原保存运行。'
    summary = ('已读取保存型号输入与草稿缺项；未读取已有运行或标准核对，输入完整不代表计算或符合性通过。'
               if view == 'input' else '已读取保存型号输入及已有运行；缺项、历史结果与标准未覆盖均未推算为通过。')
    result = ToolResult(status='ok', summary=summary, data=data)
    count = 0
    for entry in entries[after:after+limit]:
        source_count = len(result.data.get('sources', []))
        # Checks from one channel share the same immutable run identity. Keep a
        # page-local table instead of charging hundreds of duplicate bytes for
        # each check; established input/requirement/run sources stay unchanged.
        if entry['section'] == 'checks' and entry.get('source', {}).get('archive_url'):
            sources = result.data.setdefault('sources', [])
            origin = entry['source']
            if origin not in sources:
                sources.append(origin)
            entry = {**entry, 'source': {'index': sources.index(origin)}}
        result.data['items'].append(entry)
        result.data['next_page']={'type_id':wid,'view':view,'after':after+count+1,'limit':limit,'expected_revision':row['revision']} if after+count+1<len(entries) else None
        if not fits(result.model_dump(mode='json'), 6*1024-256):
            result.data['items'].pop()
            if 'sources' in result.data:
                del result.data['sources'][source_count:]
                if not result.data['sources']:
                    result.data.pop('sources')
            break
        count += 1
    result.data['next_page']={'type_id':wid,'view':view,'after':after+count,'limit':limit,'expected_revision':row['revision']} if after+count<len(entries) else None
    if after<len(entries) and not count:
        reject('TYPE_RESULT_TOO_LARGE','/view','单项型号证据超过上下文上限，请在型号工作台查看原记录。')
    if result.data['next_page']: result.next_actions=['按 next_page 原参数继续 type_read；未展示的条目不能声称已检查。']
    return result
