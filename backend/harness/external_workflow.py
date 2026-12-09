"""Fixed project and study operations exposed to the scoped external agent."""
from contextlib import nullcontext
from copy import copy

from fastapi import HTTPException
from pydantic import TypeAdapter
from jsonschema import Draft202012Validator

from backend.kernel import scenarios
from backend.kernel.contracts import CreateStudy, CrosscheckMethod, Driver, UpdateStudy
from backend.kernel.workspace import fingerprint
from .contracts import ToolResult
from .session_scope import is_type
from .tool_registry import Tool, TEXT, object_schema
from . import external_hpc as hpc


READS = {'project_model_list': 'global', **hpc.READS}
ACTIONS = {'propose_project_create': 'workspace', 'propose_model_binding': 'workspace',
           'propose_study_driver': 'workspace', 'propose_stage': 'workspace', **hpc.ACTIONS}
STAGE_TOOLS = ('propose_study', 'propose_study_driver', 'propose_rating_table')


def embedded(annotation):
    """Inline the finite kernel contract so it also works inside a tool envelope."""
    schema = TypeAdapter(annotation).json_schema()
    definitions = schema.pop('$defs', {})

    def expand(node):
        if isinstance(node, list):
            return [expand(item) for item in node]
        if isinstance(node, dict):
            if '$ref' in node:
                return expand(definitions[node['$ref'].split('/')[-1]])
            return {key: expand(value) for key, value in node.items()}
        return node

    return expand(schema)


def driver_fields():
    return {'driver': embedded(Driver), 'crosschecks': {'type': 'array', 'maxItems': 5,
                                                        'items': embedded(CrosscheckMethod)}}


def tools():
    specs = [
        ('propose_stage', '提出研究配置阶段方案', 'propose', '同一工作区的研究、驱动与载流量表定义合并审阅。按顺序保存所选项，修订或封签冲突会回滚整个阶段。', object_schema({
            'items': {'type': 'array', 'minItems': 2, 'maxItems': 8, 'items': object_schema({
                'tool': {'enum': list(STAGE_TOOLS)}, 'arguments': {'type': 'object'}}, ['tool', 'arguments'])}}, ['items'])),
        ('project_model_list', '读取可绑定型号版本', 'read', '读取可用于工程的型号版本、来源和内容摘要。', object_schema()),
        ('propose_project_create', '提出新建工程', 'propose', '引用准确型号及摘要建立工程。系统初始工况为演示输入，待核对。', embedded(scenarios.CreateStudyWorkspace)),
        ('propose_model_binding', '提出更换工程型号', 'propose', '按当前修订更换型号并重建版本引用和锁定字段。', embedded(scenarios.ChooseModel)),
        ('propose_study_driver', '提出更新研究驱动', 'propose', '按研究修订保存扫描、选型或交叉校核定义。', object_schema({
            'study_id': TEXT, **driver_fields()}, ['study_id', 'driver'])),
    ]
    return {**{spec[0]: Tool(*spec) for spec in specs}, **hpc.tools()}


def read(actions, task, name, args):
    if name == 'project_model_list':
        rows = scenarios.study_models(actions.store, include_incomplete=True)
        return ToolResult(status='ok', summary='已读取工程型号目录与锁定版本。', data={
            'models': [{key: row[key] for key in ('id', 'name', 'version', 'source', 'content_sha256', 'state') if key in row}
                       for row in rows], 'engineering_approval': False})
    return hpc.read(actions, task, name, args)


def check_candidate_method(actions, method):
    _, capability = actions.research.resolve(method)
    executor = actions.research.executor
    if (capability.analysis != 'model_preparation' or capability.solver != 'local'
            or (hasattr(executor, 'required') and executor.required(method['plugin_id'], method['capability']))):
        raise HTTPException(422, '本工程创建提案仅支持封签的本地型号补参方法。')


def confirms_baseline(value):
    if isinstance(value, dict):
        return any((key.split('/')[-1] == 'baseline_reviewed' and item is True)
                   or confirms_baseline(item) for key, item in value.items())
    return isinstance(value, list) and any(confirms_baseline(item) for item in value)


def prepare(actions, task, name, args, change):
    if name == 'propose_stage':
        from .external_actions import tools as action_tools
        catalog = action_tools()
        children, items = [], []
        for index, item in enumerate(args['items'], 1):
            tool = item['tool']
            if tool not in STAGE_TOOLS:
                raise HTTPException(422, '请选择同阶段的研究配置操作。')
            schema = catalog[tool].model()['function']['parameters']
            if not Draft202012Validator(schema).is_valid(item['arguments']):
                raise HTTPException(422, f'第 {index} 项参数不符合工具契约。')
            child = actions.prepare(task, tool, item['arguments'], stage_item=True)
            definition = child['arguments'].get('definition') or child['arguments']['request']
            with actions.store.db() as db:
                lock = actions.research.lock(db, task['workspace_id'], task['workspace_revision'], definition['method'])
            children.append({'tool': tool, 'arguments': child['arguments'], 'lock_digest': lock['digest']})
            items.append({'id': str(index), 'title': child['public']['title'], 'tool': tool,
                          'expected_revision': task['workspace_revision'], 'lock_digest': lock['digest']})
            change(f'第 {index} 项 · ' + child['public']['title'], child['public']['changes'], path='/items/' + str(index))
        return {'children': children, 'items': items}
    if name in hpc.ACTIONS:
        return hpc.prepare_job(actions, task, name, args, change)
    if name == 'propose_study_driver':
        study, _ = actions.study(task, args['study_id'])
        config = UpdateStudy.model_validate({**study['definition'], 'driver': args['driver'],
            'crosschecks': args.get('crosschecks', []), 'expected_study_revision': study['revision'],
            'expected_revision': task['workspace_revision']})
        change('研究驱动', config.driver.model_dump(mode='json'), before=study['definition']['driver'])
        change('对照方法', [row.model_dump(mode='json') for row in config.crosschecks], before=study['definition']['crosschecks'])
        return {'study_id': study['id'], 'request': config.model_dump(mode='json')}
    creating = name == 'propose_project_create'
    if not creating and is_type(task):
        raise HTTPException(422, '换绑型号需要工程会话。')
    request = (scenarios.CreateStudyWorkspace if creating else scenarios.ChooseModel).model_validate(args)
    if creating and request.candidate_completion:
        from backend.kernel.candidates import read as read_candidate
        check_candidate_method(actions, request.candidate_completion.method.model_dump())
        if not request.model_id.startswith('candidate:'):
            raise HTTPException(422, '工程补参需要原始候选型号。')
        with actions.store.db() as db:
            candidate = read_candidate(db, request.model_id.removeprefix('candidate:'))
        if candidate['digest'] != request.content_sha256:
            raise HTTPException(409, '候选型号摘要已变化。')
    else:
        model = scenarios.model_version(request.model_id, request.content_sha256, actions.store)
        if not creating:
            _, state = actions.current(task)
            before = state.get('study_cable_reference') or {}
            scenarios.attach_model(state, model)
            change('工程型号版本', model['name'], before=before.get('name'))
    change('目标型号与工程输入', request.model_dump(mode='json', exclude_none=True))
    return request.model_dump(mode='json', exclude_none=True)


def apply(actions, task, proposal, decision, marker):
    name, args, wid = proposal['action'], proposal['arguments'], task['workspace_id']
    if name in hpc.ACTIONS:
        receipt = hpc.execute(actions, task, proposal)
        with actions.store.db(True) as db:
            return actions.complete(task, proposal, decision, marker, receipt, db)
    with actions.store.db(True) as db:
        actions.store.load(db, wid, proposal['workspace_revision'], allow_domain=True)
        if name == 'propose_stage':
            rows = []
            selected = actions.selected_items or [item['id'] for item in args['items']]
            for index, child in enumerate(args['children'], 1):
                if str(index) not in selected:
                    continue
                arguments = child['arguments']
                definition = arguments.get('definition') or arguments['request']
                lock = actions.research.lock(db, wid, proposal['workspace_revision'], definition['method'])
                if lock['digest'] != child['lock_digest']:
                    raise HTTPException(409, f'第 {index} 项的方法锁已变化。')
                if child['tool'] == 'propose_study_driver':
                    body = UpdateStudy.model_validate(arguments['request'])
                    saved = actions.research.save(wid, body, arguments['study_id'], connection=db)
                else:
                    if arguments.get('source_study_id'):
                        actions.research.definition(db, wid, arguments['source_study_id'], arguments['source_study_revision'])
                    body = CreateStudy.model_validate({**arguments['definition'], 'expected_revision': proposal['workspace_revision']})
                    saved = actions.research.save(wid, body, connection=db)
                if saved['id'] == task.get('study_id'):
                    db.execute('UPDATE agent_tasks SET study_revision=? WHERE id=?', (saved['revision'], task['id']))
                rows.append({'id': str(index), 'study_id': saved['id'], 'study_revision': saved['revision'],
                             'definition_digest': fingerprint(saved['definition']), 'title': saved['definition']['title']})
            receipt = {'kind': 'stage', 'items': rows, 'selected_items': selected, 'workspace_id': wid,
                       'workspace_revision': proposal['workspace_revision']}
        elif name == 'propose_study_driver':
            saved = actions.research.save(wid, UpdateStudy.model_validate(args['request']), args['study_id'], connection=db)
            receipt = {'kind': 'study', 'study_id': saved['id'], 'study_revision': saved['revision'], 'workspace_id': wid,
                       'driver': saved['definition']['driver'], 'definition_digest': fingerprint(saved['definition'])}
            if task.get('study_id') == saved['id']:
                db.execute('UPDATE agent_tasks SET study_revision=? WHERE id=?', (saved['revision'], task['id']))
        else:
            # Both writes inside the design endpoint and the approval receipt use
            # this transaction. An interrupted create cannot leave an orphan project.
            store = copy(actions.store)
            store.db = lambda write=False: nullcontext(db)
            store.read_snapshot = lambda: nullcontext(db)
            routes = scenarios.make_router(store, actions.research).routes
            if name == 'propose_project_create':
                if args.get('candidate_completion'):
                    check_candidate_method(actions, args['candidate_completion']['method'])
                create = next(route.endpoint for route in routes if route.path == '/api/design/study-workspaces')
                saved = create(scenarios.CreateStudyWorkspace.model_validate(args))
            else:
                bind = next(route.endpoint for route in routes if route.path.endswith('/cable-reference'))
                saved = bind(wid, scenarios.BindModel(**args, expected_revision=proposal['workspace_revision']))
                db.execute('UPDATE agent_tasks SET workspace_revision=? WHERE id=?', (saved['revision'], task['id']))
            receipt = {'workspace_id': saved['id'], 'workspace_revision': saved['revision'], 'kind': 'project',
                       'title': saved['domain']['name'], 'reference': {key: saved['study_cable_reference'][key]
                           for key in ('id', 'version', 'name', 'source', 'content_sha256')},
                       'input_digest': fingerprint(saved['domain'])}
        return actions.complete(task, proposal, decision, marker, {**receipt, 'engineering_approval': False}, db)
