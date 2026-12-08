"""Reviewed project creation and section templates using the kernel's domain contracts."""
from copy import deepcopy
import json
from uuid import uuid4

from fastapi import HTTPException

from backend.domain.models import DomainDocument
from backend.domain.router import SaveDomain, save_domain
from backend.kernel.scenarios import LayoutPreview, attach_model, make_router, model_version
from backend.kernel.workspace import fingerprint, stamp

from .session_scope import is_type
from .tool_registry import object_schema


def layout_schema():
    fields = LayoutPreview.model_json_schema()['properties']
    return object_schema({key: fields[key] for key in ('kind', 'depth', 'spacing')}, ['kind', 'depth', 'spacing'])


def changed_fields(before, after, path=''):
    if before == after:
        return
    if isinstance(before, dict) and isinstance(after, dict):
        for key in sorted(before.keys() | after.keys()):
            segment = key.replace('~', '~0').replace('/', '~1')
            yield from changed_fields(before.get(key), after.get(key), path + '/' + segment)
    elif isinstance(before, list) and isinstance(after, list):
        for index in range(max(len(before), len(after))):
            yield from changed_fields(before[index] if index < len(before) else None,
                                      after[index] if index < len(after) else None, f'{path}/{index}')
    else:
        yield path, before, after


def prepare_workspace(actions, task, state, name, action, change, checks):
    if is_type(task) or task.get('study_id') or not state.get('domain'):
        raise HTTPException(422, '请从具有完整领域输入的工程打开，此操作涉及全工程敷设与工况。')
    domain = state['domain']
    if name == 'propose_section_layout':
        request = LayoutPreview(document=domain, expected_revision=task['workspace_revision'], **action)
        route = next(route for route in make_router(actions.store).routes if route.name == 'layout')
        candidate = route.endpoint(task['workspace_id'], request)
        candidate = DomainDocument.model_validate(candidate).model_dump(mode='json')
        action['document'] = candidate
        differences = list(changed_fields(domain, candidate))
        if not differences:
            raise HTTPException(422, '敷设没有变化。')
        for path, before, after in differences:
            change(path, after, before=before, path=path)
        checks.append('模板生成的位置与管材沿用宿主的演示来源，须按实物核对。')
        return
    model = model_version(action['model_id'], action['content_sha256'], actions.store)
    if name == 'propose_rating_model':
        previous = state.get('study_cable_reference') or {}
        if previous.get('id') == model['id'] and previous.get('content_sha256') == model['content_sha256']:
            raise HTTPException(422, '工程已引用此型号版本。')
        target = deepcopy(state)
        attach_model(target, model, preserve_layout=True)
        action['domain_digest'] = fingerprint(target['domain'])
        change('引用型号', model['name'], before=previous.get('name'))
        change('固定版本', model['version'], before=previous.get('version'))
        change('型号来源摘要', model['content_sha256'], before=previous.get('content_sha256'))
        for path, old, new in changed_fields(domain, target['domain']):
            change(path, new, before=old, path=path)
        return
    name = action['project_name'].strip()
    if not name or len(name) > 120:
        raise HTTPException(422, '工程名称须为 1–120 个字符。')
    target = {k: deepcopy(state[k]) for k in ('domain', 'scenario', 'locks', 'sources', 'domain_conversion', 'study_cable_reference') if k in state}
    attach_model(target, model, preserve_layout=True)
    target['domain']['name'] = target['scenario']['name'] = name
    target['domain']['provenance']['/name'] = {'kind': 'user', 'reference': '经人工审阅的工程名称', 'reviewed': False}
    target['domain'] = DomainDocument.model_validate(target['domain']).model_dump(mode='json')
    action.update(state=target, project_name=name)
    change('工程名称', name)
    change('所选型号版本', model['name'] + ' · ' + model['version'])
    change('型号来源摘要', action['content_sha256'])
    change('复制工况的工程与修订', f"{domain['name']} · {task['workspace_revision']}")
    for key in ('sections', 'load_cases', 'circuits'):
        change(key, target['domain'][key])
    checks.append('保留所选源工程敷设、负荷和来源记录。新工程没有保存运行。')


def save_workspace(actions, task, name, args, db):
    wid = task['workspace_id']
    row, state = actions.store.load(db, wid, task['workspace_revision'], allow_domain=True)
    if name == 'propose_section_layout':
        actions.store.assert_mutable(db, wid)
        saved = save_domain(actions.store, wid, SaveDomain(document=args['document'],
                            expected_revision=task['workspace_revision']), connection=db)
        return {'kind': 'layout', 'workspace_id': wid, 'workspace_revision': saved['revision']}
    model = model_version(args['model_id'], args['content_sha256'], actions.store)
    if name == 'propose_rating_model':
        actions.store.assert_mutable(db, wid)
        attach_model(state, model, preserve_layout=True)
        if fingerprint(state['domain']) != args['domain_digest']:
            raise HTTPException(409, '拟绑定的型号或敷设已变化，请重新审阅。')
        revision = actions.store.commit(db, row, state, '绑定经审阅的载流量工程型号')
        return {'kind': 'model_binding', 'workspace_id': wid, 'workspace_revision': revision, 'model_id': model['id'],
                'content_sha256': model['content_sha256'], 'title': model['name']}
    state, new_id, now = args['state'], str(uuid4()), stamp()
    encoded = json.dumps(state, ensure_ascii=False)
    db.execute('INSERT INTO workspaces VALUES (?,?,?,?,?,?)', (new_id, 1, 0, encoded, now, now))
    db.execute('INSERT INTO workspace_history VALUES (?,?,?,?)', (new_id, 0, encoded, '从审阅输入建立载流量工程'))
    actions.store.audit(db, new_id, 1, '建立载流量工程', wid)
    actions.store.archive(db, new_id, 1, state)
    return {'kind': 'project', 'workspace_id': new_id, 'workspace_revision': 1, 'title': args['project_name'],
            'input_digest': fingerprint(state['domain'])}
