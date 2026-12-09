"""Reviewed platform actions for the external kernel.

The model can request a bounded action, never authorize it. Preparation only
stores an immutable proposal. The existing human proposals route calls apply;
the normal workspace/research/type services still enforce revisions and scope.
"""
from copy import deepcopy
import getpass
import json
from time import time
from uuid import UUID, uuid4

from fastapi import HTTPException

from backend.kernel.contracts import CreateStudy, Driver, Method, PreviewStudy, RunStudy
from backend.kernel.type_versions import NewType
from backend.kernel.workspace import fingerprint, stamp
from backend.plugin_host.parameter_contracts import validate_case
from backend.plugin_host import PluginHostError

from .contracts import ToolResult
from .security import redact
from .session_scope import is_type
from .tool_registry import Tool, TEXT, object_schema
from .external_parameters import review_points
from .external_imports import ACTION_SCOPES as IMPORT_ACTIONS, READ_SCOPES as IMPORT_READS, StructureImports
from .external_deliveries import AgentFormalDeliveries, document_schema
from .external_workspace import layout_schema
from . import external_workflow as workflow


READ_SCOPES = {
    'hpc_job_list': 'workspace', 'study_input_check': 'workspace', 'rating_model_list': 'global',
    'method_list': 'global', 'type_creation_options': 'global',
    **workflow.READS,
    'structure_import_inspect': 'global', 'study_compare': 'workspace', 'resource_read': 'workspace', **IMPORT_READS,
}
ACTION_SCOPES = {
    'propose_hpc_refinement': 'workspace', 'propose_study_preview': 'workspace', 'propose_section_layout': 'workspace',
    'propose_rating_project': 'workspace', 'propose_rating_model': 'workspace',
    'propose_study': 'workspace', 'propose_study_run': 'workspace',
    **workflow.ACTIONS,
    'propose_delivery': 'workspace', 'propose_type_create': 'workspace',
    'propose_standard_structure': 'workspace', 'propose_type_basis': 'type',
    'propose_type_specification': 'type', 'propose_rating_table': 'type', **IMPORT_ACTIONS,
}
SCOPES = {**READ_SCOPES, **ACTION_SCOPES}
RUN_IDS = {'type': 'array', 'minItems': 1, 'maxItems': 10,
           'uniqueItems': True, 'items': {'type': 'string', 'format': 'uuid'}}


def approval_level(name):
    if name in ('propose_delivery', 'propose_type_specification', 'propose_hpc_run', 'propose_hpc_convergence',
                'propose_hpc_cancel', 'propose_structure_import'):
        return 'L2'
    return 'L1' if name.startswith('propose_') or name == 'draft_propose' else 'L0'


def tools():
    from .external_rating import schema as rating_schema
    from .external_resources import schema as resource_schema
    from .external_imports import tools as import_tools
    driver = Driver.model_json_schema()
    driver_defs = driver.pop('$defs', {})
    study_schema = CreateStudy.model_json_schema()
    extensions = {key: study_schema['properties'][key] for key in ('candidate_completions', 'crosschecks')}
    model_fields = {'model_id': TEXT, 'content_sha256': {'type': 'string', 'pattern': '^[0-9a-f]{64}$'}}
    definitions = [
        ('propose_rating_model', '提出绑定工程型号', 'propose', '使用明确的目录型号版本替换当前工程引用，保留敷设。', object_schema(model_fields, list(model_fields))),
        ('hpc_job_list', '读取超算作业进度', 'read', '只读本研究的 Slurm 收敛任务。', object_schema({'study_id': TEXT}, ['study_id'])),
        ('propose_hpc_refinement', '提出超算有限元加密复核', 'propose', '从已验证的有限元保存运行提交 Slurm 收敛作业；须逐次确认核时、步数和容差。', object_schema({
            'study_id': TEXT, 'source_run_id': {'type':'string','format':'uuid'},
            'max_core_hours': {'type':'number','exclusiveMinimum':0,'maximum':2000},
            'max_steps': {'type':'integer','minimum':1,'maximum':16},
            'tolerance_k': {'type':'number','exclusiveMinimum':0,'maximum':0.1},
        }, ['study_id','source_run_id','max_core_hours','max_steps','tolerance_k'])),
        ('study_input_check', '预检研究', 'read', '按保存修订预检本机方法，返回真实缺项和适用范围。', object_schema({'study_id': TEXT, 'module': TEXT}, ['study_id'])),
        ('rating_model_list', '读取工程可选型号', 'read', '读取研究型号目录的名称、准确版本与来源摘要。', object_schema()),
        ('propose_study_preview', '提出快速试算', 'propose', '接受后调用快速预览，只试算当前保存输入，不保存运行。', object_schema({'study_id': TEXT, 'module': TEXT}, ['study_id'])),
        ('propose_section_layout', '提出敷设排列', 'propose', '明确选择截面模板、埋深和间距（m），接受后保存全部变化。模板来源保留。', layout_schema()),
        ('propose_rating_project', '提出新建载流量工程', 'propose', '从当前保存工程复制明确的工况和敷设，绑定所选目录型号的准确版本，新工程不复制运行。', object_schema({
            'project_name': TEXT, **model_fields,
        }, ['project_name', 'model_id', 'content_sha256'])),
        ('method_list', '读取计算方法', 'read', '读取已安装方法的准确版本和能力；参数须继续用 plugin_inspect 读取，不猜方法标识或缺失数据。', object_schema()),
        ('type_creation_options', '读取型号创建起点', 'read', '读取旧平台实际型号版本及其摘要、标准结构输入契约。不会新建型号。', object_schema()),
        ('structure_import_inspect', '检查结构表导入能力', 'read', '读取当前型号库实际结构表契约、字段与限制。必须实际选择附件，文件名不能代替文件。上传、预览、入库和核对分别须人接受。', object_schema({'filename': {'type': 'string', 'maxLength': 255}})),
        ('study_compare', '比较保存运行', 'read', '比较同工程内 2 至 10 条保存运行。第一条为基准，逐项比较输入、方法、同量纲结果及交叉校核。', object_schema({'run_ids': {**RUN_IDS, 'minItems': 2, 'maxItems': 10}}, ['run_ids'])),
        ('resource_read', '读取资源正文', 'read', '仅读取旧平台资产定义、厂家资料页或保存提取结果，以及本工作区的载流量表。固定资源白名单、准确对象标识、摘要与分页；不上传、不运行，不接受URL或任意接口。', resource_schema()),
        ('propose_rating_table', '提出保存载流量表研究', 'propose', '仅本型号：按旧平台工况契约编译并提议保存载流量表研究。逐行明确条件、口径、单位与来源，不补默认工程值。人接受只保存定义；运行与导出分别另行接受。', rating_schema()),
        ('propose_study', '提出新建研究', 'propose', '在当前工程或型号建立研究提案。source_study_id 可复制本工程准确保存的方法、参数和驱动；否则须明确 method 与 parameters。接受只保存研究，不运行。basis_request_id 只能引用本型号已接受的标准依据查询。', object_schema({
            'title': TEXT, 'source_study_id': TEXT, 'method': Method.model_json_schema(),
            'parameters': {'type': 'object'}, 'driver': driver, 'basis_request_id': TEXT, **extensions,
        }, ['title'])),
        ('propose_study_run', '提出运行研究', 'propose', '提出对当前保存修订预检并运行一次；接受后调用原研究执行服务。缺数据或范围不适用则拒绝，无结果替代；不支持本机原生求解。', object_schema({
            'study_id': TEXT, 'module': {'type': 'string', 'pattern': '^[a-z][a-z0-9-]{0,63}$'},
        }, ['study_id'])),
        ('propose_delivery', '提出导出计算书或研究报告', 'propose', '计算书选择一条当前有效运行，多运行研究报告显式选择 research_report。须提供单位、文件编号和版次。人接受后按同一份含四签栏的预览导出文件。', object_schema({'run_ids': RUN_IDS, 'document_kind': {'enum': ['calculation', 'research_report']}, 'document': document_schema()}, ['run_ids', 'document'])),
        ('propose_type_create', '提出新建型号', 'propose', '从已读取的准确库版本、已接受的标准结构提案或空白结构创建型号草稿。接受前不建型号；接受不发布、不核实厂家数据。', object_schema({
            'name': {'type': 'string', 'minLength': 1, 'maxLength': 80},
            'origin': {'enum': ['library', 'standard', 'blank']}, 'resource_id': TEXT,
            'proposal_id': TEXT, 'content_sha256': {'type': 'string', 'pattern': '^[a-f0-9]{64}$'},
            'construction': {'enum': ['single_core', 'three_core', 'four_core']},
        }, ['name', 'origin'])),
        ('propose_standard_structure', '提出按标准生成结构', 'propose', '按 type_creation_options 的真实标准结构契约计算并保存一个结构提案。缺数据不推测；接受后仍只是结构提案，新建型号须另行接受。', object_schema({'input': {'type': 'object'}}, ['input'])),
        ('propose_type_basis', '提出查询型号标准依据', 'propose', '按当前型号声明的标准查询封签依据并保存查询回执；不批准标准要求、不修改结构、不运行核对研究。', object_schema()),
        ('propose_type_specification', '提出导出规格书', 'propose', '用当前型号五个通道的完整保存运行预览正式规格书；须提供用户明确给定的单位、文件编号和版次。人接受后导出含签栏与追溯页的 PDF；缺证据拒绝，草稿状态如实保留，不暗中建研究、重算或发布。', object_schema({'audience': {'enum': ['internal', 'customer']}, 'document': document_schema()}, ['audience', 'document'])),
    ]
    for name, _, _, _, schema in definitions:
        if name in ('propose_delivery', 'propose_type_specification'):
            schema['properties']['include_excel'] = {'type':'boolean','description':'同时签发同一来源的 Excel 时传 true。'}
        if name == 'propose_study':
            schema['$defs'] = {**driver_defs, **{key: study_schema['$defs'][key] for key in ('CandidateCompletion', 'CrosscheckMethod', 'Method')}}
    return {**{entry[0]: Tool(*entry) for entry in definitions}, **import_tools(), **workflow.tools()}


def fail(code, message, path=None, status=422):
    raise HTTPException(status, {'code': code, 'message': message, 'path': path})


def initialize(store):
    with store.db(True) as db:
        db.execute('''CREATE TABLE IF NOT EXISTS agent_external_files (
            proposal_id TEXT PRIMARY KEY, workspace TEXT NOT NULL,
            filename TEXT NOT NULL, media_type TEXT NOT NULL, sha256 TEXT NOT NULL,
            content BLOB NOT NULL, created TEXT NOT NULL)''')


class ExternalActions:
    def __init__(self, broker):
        self.broker = broker
        self.research, self.tasks, self.proposals = broker.research, broker.tasks, broker.proposals
        self.store = self.research.store

    @property
    def types(self):
        return self.broker.platform.app.state.types

    def current(self, task, *, mutable=True):
        with self.store.db() as db:
            row, state = self.store.load(db, task['workspace_id'], task['workspace_revision'], allow_domain=True)
            if mutable:
                self.store.assert_mutable(db, task['workspace_id'])
        return row, state

    def study(self, task, sid, module=None):
        if task.get('study_id') and task['study_id'] != sid:
            fail('SCOPE_VIOLATION', '研究不在此会话范围；请在目标研究重新建立会话。', '/study_id')
        with self.store.db() as db:
            study = self.research.definition(db, task['workspace_id'], sid,
                task.get('study_revision') if task.get('study_id') == sid else None)
        selected = self.research.module_definition(study['definition'], module)
        return study, selected

    def dispatch(self, task, name, args):
        if name == 'hpc_job_list':
            from .external_hpc import jobs
            return jobs(self, task, args)
        if name == 'rating_model_list':
            from backend.kernel.scenarios import study_models
            return ToolResult(status='ok', summary='已读取可选型号版本。',
                data={'items': [{k: row[k] for k in ('id', 'name', 'version', 'content_sha256', 'source') if k in row}
                                | ({'candidate_id': row['id'].removeprefix('candidate:')} if row['id'].startswith('candidate:') else {})
                                for row in study_models(self.store, include_incomplete=True)]})
        if name == 'study_input_check':
            from .external_execution import require_local
            study, selected = self.study(task, args['study_id'], args.get('module'))
            require_local(self.research, selected)
            result = self.research.preflight(task['workspace_id'], study['id'], task['workspace_revision'], study['revision'], args.get('module'))
            if not result['ready'] or result.get('partial'):
                from .external_preflight import refusal
                reason = refusal(self.research, task['workspace_id'], study, selected, result)
                return ToolResult(status='error', summary=reason['message'], data={**result, 'issues': reason['issues']})
            return ToolResult(status='ok', summary='预检通过。', data=result)
        if name in workflow.READS:
            return workflow.read(self, task, name, args)
        if name == 'structure_import_read':
            return StructureImports(self).read(task, args)
        if name == 'resource_read':
            from .external_resources import read
            return read(self, task, args)
        if name == 'method_list':
            methods = [{**{key: row[key] for key in ('method', 'name', 'description', 'platform_supported')},
                        'capabilities': [{key: cap[key] for key in ('id', 'title', 'description', 'preview', 'parameter_fields') if key in cap}
                                         for cap in row['capabilities']]}
                       for row in self.research.methods(summary=True)]
            return ToolResult(status='ok', summary='已读取当前安装的方法与准确版本；详细范围和参数须继续读取插件契约。',
                              data={'methods': methods, 'next_read': 'plugin_inspect'})
        if name == 'type_creation_options':
            return ToolResult(status='ok', summary='已读取型号库版本与标准结构契约。', data=self.types.creation_options())
        if name == 'structure_import_inspect':
            return StructureImports(self).inspect()
        if name == 'study_compare':
            runs = self.research.verified_runs(task['workspace_id'], args['run_ids'])
            if task.get('study_id') and any(run['study'] != task['study_id'] for run in runs):
                fail('SCOPE_VIOLATION', '比较运行必须属于此会话绑定的研究。', '/run_ids')
            from backend.kernel.drivers import compare
            comparison = compare(runs)
            return ToolResult(status='ok', summary=f'已比较 {len(runs)} 条保存运行。',
                data={'comparison': comparison,
                      'workspace_id': task['workspace_id'], 'run_ids': args['run_ids'], 'engineering_approval': False})
        return self.prepare(task, name, args)

    def prepare(self, task, name, args, *, stage_item=False):
        if name not in ACTION_SCOPES:
            fail('TOOL_NOT_ALLOWED', '此动作不在已审查白名单。', '/tool', 403)
        if name in IMPORT_ACTIONS:
            return StructureImports(self).prepare(task, name, args)
        _, state = self.current(task, mutable=name not in ('propose_project_create', 'propose_delivery', 'propose_type_specification'))
        if ACTION_SCOPES[name] == 'type' and not is_type(task):
            fail('SCOPE_VIOLATION', '此动作须在目标型号的会话中提出。', '/workspace_id')
        pid = str(uuid4())
        action = deepcopy(args)
        checks = ['只有人在对话中接受后才执行；接受时重新核对保存修订与来源。',
                  '接受该操作不等于工程结果核准或型号发布。']
        changes, assumptions = [], []
        title = tools()[name].title.removeprefix('提出')
        def change(label, after, unit=None, before=None, path=''):
            changes.append({'path': path, 'label': label, 'before': before, 'after': after, 'unit': unit})
        if name in workflow.ACTIONS:
            action = workflow.prepare(self, task, name, args, change)
        elif name == 'propose_study':
            if args.get('source_study_id'):
                original, _ = self.study(task, args['source_study_id'])
                definition = deepcopy(original['definition'])
                action['source_study_revision'] = original['revision']
            else:
                if not args.get('method') or 'parameters' not in args:
                    fail('STUDY_INPUT_REQUIRED', '请提供准确方法与明确参数，或指定本工程内要复制的保存研究；不会猜测缺失输入。')
                definition = {'method': args['method'], 'parameters': args['parameters'], 'input_source': 'domain'}
            definition['title'] = args['title']
            for field in ('method', 'parameters', 'driver', 'candidate_completions', 'crosschecks'):
                if field in args: definition[field] = deepcopy(args[field])
            if args.get('basis_request_id'):
                if not is_type(task): fail('SCOPE_VIOLATION', '标准依据回执仅能绑定本型号。')
                with self.store.db() as db:
                    basis = db.execute('SELECT * FROM requirement_basis_queries WHERE workspace=? AND request_id=?',
                        (task['workspace_id'], args['basis_request_id'])).fetchone()
                if not basis or basis['revision'] != task['workspace_revision']:
                    fail('BASIS_REQUIRED', '请先接受本型号当前修订的标准依据查询。', '/basis_request_id')
                payload = json.loads(basis['payload'])
                if fingerprint(payload) != basis['digest']: fail('BASIS_INTEGRITY_FAILED', '依据查询回执摘要不一致。')
                definition['parameters'].update(payload['parameters'])
                action['basis_digest'] = basis['digest']
            configuration = CreateStudy.model_validate({**definition, 'expected_revision': task['workspace_revision']})
            plugin, capability = self.research.resolve(configuration.method.model_dump())
            document = configuration.method_input if configuration.input_source == 'study' else state.get('domain')
            if document is None: fail('DOMAIN_INPUT_REQUIRED', '请先在工作台补齐并保存领域输入。')
            validate_case(capability, {'input': document, 'parameters': configuration.parameters})
            action['definition'] = configuration.model_dump(mode='json', exclude={'expected_revision'})
            change('研究名称', args['title'])
            for key, label in [('candidate_completions', '候选工程参数补全'), ('crosschecks', '交叉校核方法与参数')]:
                if args.get(key):
                    change(label, args[key], path='/' + key)
            if 'driver' in args:
                for key, value in args['driver'].items():
                    if isinstance(value, list):
                        for index, item in enumerate(value):
                            change(f'{key} · {index + 1}', item)
                    else:
                        change(key, value)
            change('方法', plugin.manifest.name + ' ' + plugin.manifest.version + ' · ' + capability.title)
            for point in review_points(configuration.parameters, capability, document):
                change(point['label'], point['value'], point['unit'], path=point['path'])
            checks.append('只新建研究定义；运行、修改输入及导出都须另行接受。')
        elif name == 'propose_rating_table':
            from .external_rating import prepare
            action['definition'], changes, assumptions = prepare(self, task, state, args)
            checks.extend(['接受只保存本型号的完整工况定义；不会计算或改写型号结构。',
                           '每行保留明确条件与来源；运行、导出均须另外接受。'])
        elif name == 'propose_hpc_refinement':
            from .external_hpc import prepare
            prepare(self, task, action, change)
        elif name in ('propose_section_layout', 'propose_rating_project', 'propose_rating_model'):
            from .external_workspace import prepare_workspace
            prepare_workspace(self, task, state, name, action, change, checks)
        elif name in ('propose_study_preview', 'propose_study_run'):
            study, selected = self.study(task, args['study_id'], args.get('module'))
            from .external_execution import require_local
            plugin, capability = require_local(self.research, selected)
            action.update(study_revision=study['revision'], method=selected['method'])
            change('研究', study['definition']['title'])
            change('方法', plugin.manifest.name + ' ' + plugin.manifest.version + ' · ' + capability.title)
            if name == 'propose_study_preview' and not capability.preview:
                fail('PREVIEW_NOT_SUPPORTED', '此方法未声明快速试算。')
            checks.append('接受后仅试算，不保存运行。' if name == 'propose_study_preview'
                          else '接受后先预检，通过后保存一次不可变运行。')
            for limit in getattr(capability, 'limitations', []) or []:
                if isinstance(limit, str): assumptions.append(limit)
        elif name == 'propose_delivery':
            kind = args.get('document_kind', 'calculation')
            if kind == 'calculation' and len(args['run_ids']) != 1:
                fail('DELIVERY_SOURCE_INVALID', '计算书需要一条运行。多运行须选研究报告。', '/run_ids')
            runs = self.research.verified_runs(task['workspace_id'], args['run_ids'])
            if any(run['status'] != 'succeeded' or run['freshness'] != 'current' for run in runs):
                fail('DELIVERY_SOURCE_INVALID', '计算书只接受当前有效的完整保存运行；请先重算或补齐缺项。', '/run_ids')
            if task.get('study_id') and any(run['study'] != task['study_id'] for run in runs):
                fail('SCOPE_VIOLATION', '交付来源不在此会话研究范围内。', '/run_ids')
            action['sources'] = [{'run_id': run['id'], 'input_digest': run['input_digest'], 'output_digest': run['output_digest']} for run in runs]
            action['source_study_id'] = runs[0]['study']
            action.update(AgentFormalDeliveries(self).prepare(task, kind, args['document'], runs=action['sources']))
            change('交付内容', '已选择的 ' + str(len(runs)) + ' 条保存运行')
            for run in runs:
                change('来源研究', run['snapshot']['definition']['title'])
            AgentFormalDeliveries.review(action, change, checks)
            checks.append('计算书引用所选运行的输入、数值及限制，不重算、不混入当前未保存输入。')
        elif name == 'propose_type_create':
            request = NewType.model_validate({**args, 'request_id': pid})
            if request.origin == 'library':
                choices = self.types.creation_options()['library']
                selected = next((item for item in choices if item['id'] == str(request.resource_id)
                    and item['content_sha256'] == request.content_sha256), None)
                if not selected: fail('TYPE_SOURCE_INVALID', '请重新读取并选择准确型号库版本及摘要。')
                change('来源型号', selected['name'] + ' · ' + selected['version'])
            elif request.origin == 'standard':
                with self.store.db() as db:
                    source = db.execute('SELECT * FROM type_creation_proposals WHERE id=?', (str(request.proposal_id),)).fetchone()
                if not source or source['digest'] != request.content_sha256: fail('TYPE_SOURCE_INVALID', '请先接受标准结构计算并引用其确切提案和摘要。')
                prepared = json.loads(source['payload'])
                for row in prepared.get('rows', []):
                    change(row.get('title') or row.get('label') or '结构参数', row.get('value'), row.get('unit'))
                checks.extend(prepared.get('limitations', []))
            else:
                change('结构形式', {'single_core': '单芯', 'three_core': '三芯', 'four_core': '四芯'}[request.construction])
                checks.append('空白草稿保留缺项，不生成材料物性或工程计算结果。')
            change('新型号名称', request.name)
            action['request'] = request.model_dump(mode='json')
            checks.append('创建新的未发布型号草稿；源库版本及其他工程不变。')
        elif name == 'propose_standard_structure':
            from backend.kernel.type_versions import NewTypeProposal
            from jsonschema import Draft202012Validator
            request = NewTypeProposal.model_validate({'request_id': pid, 'input': args['input']})
            options = self.types.creation_options()['generation']
            if len(options) != 1: fail('STRUCTURE_METHOD_UNAVAILABLE', '没有唯一的已安装标准结构方法。')
            errors = list(Draft202012Validator(options[0]['schema']).iter_errors(args['input']))
            if errors: fail('STRUCTURE_INPUT_REQUIRED', '标准结构输入不完整或不合法：' + errors[0].message)
            action['request'] = request.model_dump(mode='json')
            action['method'] = options[0]['method']
            for key, value in args['input'].items():
                field = options[0]['schema'].get('properties', {}).get(key, {})
                change(field.get('title', key), value, (field.get('x-unit') or {}).get('si'))
            checks.append('保存标准尺寸及来源条款为结构提案；新建型号还需要下一张待审卡。')
        elif name == 'propose_type_basis':
            change('查询对象', state['domain']['name'])
            checks.append('只查询当前声明标准的封签依据；缺少的条款和厂家实测值保持缺项。')
        elif name == 'propose_type_specification':
            spec = self.types.specification(task['workspace_id'], args['audience'])
            self.check_specification(task, spec, args['audience'])
            action['specification_digest'] = spec['digest']
            action.update(AgentFormalDeliveries(self).prepare(task, 'specification', args['document'], specification_digest=spec['digest']))
            change('文件用途', '内部审阅' if args['audience'] == 'internal' else '客户交付')
            change('型号', spec['payload']['name'])
            AgentFormalDeliveries.review(action, change, checks)
            checks.extend(str(row['message']) for row in spec['payload']['checks'] if row.get('blocking'))
            checks.append('只读取已保存证据；不自动创建研究、求解或发布型号。')
        proposal = {'id': pid, 'kind': 'external_action', 'action': name,
            'arguments': action, 'workspace_revision': task['workspace_revision'], 'expires': time() + 3600,
            'public': {'id': pid, 'kind': 'external_action', 'action': name, 'title': title,
                       'base_revision': task['workspace_revision'], 'changes': changes, 'checks': checks,
                       'assumptions': assumptions, 'approval_level': approval_level(name)}}
        if name in ('propose_study', 'propose_study_driver', 'propose_rating_table') and workflow.confirms_baseline(action):
            proposal['public']['approval_level'] = 'L2'
            checks.append('此研究使用已核对的基准。须单独核对基准数值、温限、原件及页码。')
        if stage_item:
            if proposal['public'].get('approval_level') == 'L2':
                fail('SEPARATE_REVIEW_REQUIRED', '此操作需要独立人工审阅。')
            return proposal
        if name == 'propose_stage':
            proposal['public']['items'] = action['items']
        self.proposals.persist(task, proposal)
        return ToolResult(status='ok', summary='待审方案已生成；接受前没有执行业务写入。', data={'proposal': proposal['public']},
            next_actions=['等待人在对话中接受或拒绝；接受后根据真实回执继续下一步。'])

    def check_specification(self, task, spec, audience):
        if spec['payload']['revision'] != task['workspace_revision']:
            fail('PROPOSAL_STALE', '型号修订已变化，请重新读取后提出导出。', status=409)
        from backend.kernel.specification_generation import generation_gap, ORDER
        from backend.kernel.type_specification import CHANNEL_NAMES
        saved = {item['channel'] for item in spec['payload']['sources']}
        missing = [channel for channel in ORDER if channel not in saved or channel not in spec['payload']['results']]
        if missing:
            raise HTTPException(422, {'code': 'SPECIFICATION_EVIDENCE_REQUIRED' if audience == 'customer' else 'FORMAL_SPECIFICATION_INCOMPLETE',
                'message': '正式规格书缺少完整保存的核对通道：' + '、'.join(CHANNEL_NAMES[channel] for channel in missing)
                    + '。请先读取已保存的方法条件，再逐项提出研究与运行并由人接受；导出不会代为补算。',
                'missing_channels': [{'channel': channel, 'label': CHANNEL_NAMES[channel]} for channel in missing],
                'workbench_path': '/types/' + task['workspace_id']})
        if audience == 'customer':
            _, _, channels, _ = self.types.evidence(task['workspace_id'])
            for channel in ORDER:
                gap = generation_gap(channel, channels.get(channel), spec['payload'].get('release_exclusions', []))
                if gap: fail('SPECIFICATION_EVIDENCE_REQUIRED', '客户规格书缺少保存证据：' + CHANNEL_NAMES[channel] + '：' + gap)

    def complete(self, task, proposal, decision, marker, receipt, db):
        if receipt:
            receipt = {**receipt, 'engineering_approval': False}
        fresh = self.tasks.load(db, task['id'])
        if fresh['active_turn'] != marker: fail('DECISION_IDENTITY_CHANGED', '人工决定执行身份已变化。', status=409)
        self.tasks.event(db, task['id'], 'proposal.decision', {'id': proposal['id'], 'status': decision,
            'actor': getpass.getuser(), 'source': 'human.route', 'engineering_approval': False,
            'receipt': redact(receipt), **{k: receipt[k] for k in ('workspace_revision', 'study_id', 'study_revision') if k in receipt}})
        # Creating a different object does not silently expand the old session's
        # scope. The kernel explicitly opens a new scoped session for that object.
        if receipt.get('kind') in ('layout', 'model_binding') and receipt.get('workspace_id') == task['workspace_id']:
            db.execute('UPDATE agent_tasks SET workspace_revision=? WHERE id=?', (receipt['workspace_revision'], task['id']))
        db.execute('UPDATE agent_tasks SET state=?,waiting_reason=NULL,active_turn=NULL,updated=? WHERE id=?',
            ('completed', stamp(), task['id']))
        return {'status': decision, 'receipt': redact(receipt)}

    def apply(self, pid, decision, marker):
        try:
            return self.execute_approved(pid, decision, marker)
        except (HTTPException, PluginHostError, ValueError) as error:
            # The human accepted an intent, not a guarantee of execution. Record
            # deterministic refusal durably so reconnect/retry cannot leave an
            # ambiguous pending card or repeatedly attempt a stale operation.
            details = {}
            if isinstance(error, HTTPException):
                detail = error.detail
                code = detail.get('code', 'ACTION_REJECTED') if isinstance(detail, dict) else 'ACTION_REJECTED'
                message = detail.get('message', str(detail)) if isinstance(detail, dict) else str(detail)
                if isinstance(detail, dict):
                    details = {key: detail[key] for key in ('path', 'issues', 'diagnostics', 'workbench_path', 'next_actions', 'input_digest') if key in detail}
            elif isinstance(error, PluginHostError):
                code, message = error.code, error.message
            else:
                code, message = 'INPUT_INVALID', str(error)
            with self.store.db(True) as db:
                task, proposal, previous = self.tasks.proposal(db, pid)
                if previous: return {'status': previous['status'], 'receipt': previous.get('receipt', {})}
            # A service may have committed before a response/receipt failed.
            # Reconcile its existing idempotency record before claiming that no
            # business write occurred. Recovery never executes a second action.
            receipt = self.recover(task, proposal)
            recorded_decision = 'approved' if receipt is not None else decision
            if receipt is None:
                receipt = {'status': 'failed', 'executed': False, 'error': redact({'code': code, 'message': message, **details}),
                           'workspace_id': task['workspace_id']}
                if proposal['action'] == 'propose_study_run':
                    receipt['study_id'] = proposal['arguments']['study_id']
            with self.store.db(True) as db:
                return self.complete(task, proposal, recorded_decision, marker, receipt, db)

    def run_receipt(self, task, proposal, run):
        receipt = {'workspace_id': task['workspace_id'], 'study_id': proposal['arguments']['study_id'],
                   'run_id': run['id'], 'kind': 'run', 'status': run['status'], 'executed': True,
                   'title': run['snapshot']['definition']['title']}
        if run['status'] == 'succeeded' and run.get('integrity') == 'verified':
            from .evidence import run_points
            receipt['result'] = run_points(self.research, run, all_quantities=True)
        else:
            receipt['error'] = run.get('error') or {'message': '运行未完整成功，请在工作台查看保存诊断。'}
        return receipt

    def recover(self, task, proposal):
        """Use the old services' durable operation IDs after a lost receipt."""
        pid, name, args, wid = proposal['id'], proposal['action'], proposal['arguments'], task['workspace_id']
        if name in IMPORT_ACTIONS:
            return StructureImports(self).recover(task, proposal)
        with self.store.db() as db:
            if name == 'propose_hpc_refinement' and db.execute("SELECT 1 FROM sqlite_master WHERE name='hpc_convergence'").fetchone():
                row = db.execute('SELECT state FROM hpc_convergence WHERE request_id=?', (pid,)).fetchone()
                if row:
                    from .external_hpc import receipt
                    return receipt(json.loads(row['state']))
            if name in workflow.hpc.ACTIONS:
                return workflow.hpc.recover(self, task, proposal, db)
            if name == 'propose_study_run':
                row = db.execute('SELECT id,study FROM study_runs WHERE workspace=? AND request_id=?', (wid, pid)).fetchone()
                if row:
                    if row['study'] != args['study_id']: fail('ACTION_IDENTITY_CHANGED', '运行回执不属于已接受研究。', status=409)
                    run = self.research.get_run(wid, row['id'])
                    return self.run_receipt(task, proposal, run)
            elif name == 'propose_delivery':
                if 'formal_request' in args:
                    return AgentFormalDeliveries(self).recover(task, proposal, db)
                # Preserve completed files issued before the formal export
                # adapter; an unexecuted old card must obtain a new preview.
                row = db.execute('SELECT d.id,d.digest FROM deliveries d JOIN delivery_requests r ON r.delivery=d.id WHERE r.workspace=? AND r.request_id=?', (wid, pid)).fetchone()
                if row:
                    return {'workspace_id': wid, 'delivery_id': row['id'], 'run_ids': args['run_ids'], 'kind': 'delivery', 'title': '计算书',
                            'href': '/deliveries?workspace=' + wid, 'download_url': f'/api/workspaces/{wid}/deliveries/{row["id"]}/file',
                            'media_type': 'text/html', 'digest': row['digest']}
            elif name == 'propose_type_create':
                row = db.execute('SELECT workspace FROM type_create_requests WHERE request_id=?', (pid,)).fetchone()
                if row:
                    saved = self.store.snapshot(row['workspace'], db)
                    return {'workspace_id': saved['id'], 'type_id': saved['id'], 'workspace_revision': saved['revision'],
                            'kind': 'type', 'title': args['request']['name']}
            elif name == 'propose_standard_structure':
                row = db.execute('SELECT payload FROM type_creation_proposals WHERE request_id=?', (pid,)).fetchone()
                if row:
                    result = json.loads(row['payload'])
                    return {'kind': 'structure', 'workspace_id': wid, 'proposal_id': result['id'],
                            'content_sha256': result['content_sha256'], 'rows': result['rows'], 'limitations': result['limitations']}
            elif name == 'propose_type_basis':
                row = db.execute('SELECT payload,digest FROM requirement_basis_queries WHERE workspace=? AND request_id=?', (wid, pid)).fetchone()
                if row:
                    result = json.loads(row['payload'])
                    if fingerprint(result) != row['digest']: fail('BASIS_INTEGRITY_FAILED', '依据查询回执摘要不一致。')
                    return {'kind': 'basis', 'workspace_id': wid, 'basis_request_id': pid, **result}
            elif name == 'propose_type_specification' and db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_external_files'").fetchone():
                if 'formal_request' in args:
                    return AgentFormalDeliveries(self).recover(task, proposal, db)
                row = db.execute('SELECT sha256 FROM agent_external_files WHERE proposal_id=? AND workspace=?', (pid, wid)).fetchone()
                if row: return self.specification_receipt(wid, pid, args['audience'], row['sha256'])
        return None

    @staticmethod
    def specification_receipt(wid, pid, audience, digest):
        url = '/api/agent/files/' + pid
        return {'kind': 'specification', 'workspace_id': wid,
                'title': '内部规格书' if audience == 'internal' else '客户规格书', 'href': url, 'download_url': url,
                'media_type': 'application/pdf', 'digest': digest, 'audience': audience}

    def execute_approved(self, pid, decision, marker):
        with self.store.db() as db:
            task, proposal, previous = self.tasks.proposal(db, pid)
        if previous: return {'status': previous['status'], 'receipt': previous.get('receipt', {})}
        existing = self.recover(task, proposal)
        if existing is not None:
            # A previously accepted action can already be durable when its
            # decision response was lost. Even a later rejection must report
            # that completed approval truthfully instead of claiming no write.
            with self.store.db(True) as db: return self.complete(task, proposal, 'approved', marker, existing, db)
        if decision == 'rejected':
            with self.store.db(True) as db: return self.complete(task, proposal, decision, marker, {}, db)
        self.current(task, mutable=proposal['action'] not in ('propose_project_create', 'propose_delivery', 'propose_type_specification'))
        name, args, wid = proposal['action'], proposal['arguments'], task['workspace_id']
        if name not in ACTION_SCOPES: fail('ACTION_NOT_ALLOWED', '此方案的操作不在已审查白名单。', status=403)
        if name in IMPORT_ACTIONS:
            receipt = StructureImports(self).execute(task, proposal)
            with self.store.db(True) as db: return self.complete(task, proposal, decision, marker, receipt, db)
        if name in workflow.ACTIONS:
            return workflow.apply(self, task, proposal, decision, marker)
        if name in ('propose_study', 'propose_rating_table'):
            if args.get('source_study_id'):
                original, _ = self.study(task, args['source_study_id'])
                if original['revision'] != args['source_study_revision']:
                    fail('PROPOSAL_STALE', '被复制的研究在审阅期间已变化；未创建研究。', status=409)
            with self.store.db(True) as db:
                saved = self.research.save(wid, CreateStudy.model_validate({**args['definition'],
                    'expected_revision': proposal['workspace_revision']}), connection=db)
                receipt = {'workspace_id': wid, 'study_id': saved['id'], 'study_revision': saved['revision'],
                           'kind': 'study', 'title': saved['definition']['title']}
                return self.complete(task, proposal, decision, marker, receipt, db)
        if name == 'propose_hpc_refinement':
            from .external_hpc import submit
            receipt = submit(self, task, proposal)
            with self.store.db(True) as db: return self.complete(task, proposal, decision, marker, receipt, db)
        if name in ('propose_section_layout', 'propose_rating_project', 'propose_rating_model'):
            from .external_workspace import save_workspace
            with self.store.db(True) as db:
                receipt = save_workspace(self, task, name, args, db)
                return self.complete(task, proposal, decision, marker, receipt, db)
        if name in ('propose_study_preview', 'propose_study_run'):
            saved, selected = self.study(task, args['study_id'], args.get('module'))
            if saved['revision'] != args['study_revision'] or selected['method'] != args['method']:
                fail('PROPOSAL_STALE', '研究配置在审阅期间已变化；未运行。', status=409)
            from .external_execution import require_local
            require_local(self.research, selected)
            if name == 'propose_study_preview':
                from backend.kernel.preview import preview
                result = preview(self.research, wid, saved['id'], PreviewStudy(expected_revision=task['workspace_revision'],
                    expected_study_revision=saved['revision'], module=args.get('module')))
                receipt = {key: result[key] for key in ('status', 'persisted', 'method', 'input_digest', 'headlines', 'execution_id')}
                receipt.update(kind='preview', workspace_id=wid, study_id=saved['id'])
                if result['status'] != 'succeeded':
                    receipt['error'] = {'message': '快速试算未完整成功。', 'cases': [c.get('diagnostics', []) for c in result['cases']]}
                with self.store.db(True) as db: return self.complete(task, proposal, decision, marker, receipt, db)
            checked = self.research.preflight(wid, saved['id'], task['workspace_revision'], saved['revision'], args.get('module'))
            if not checked['ready'] or checked.get('partial'):
                from .external_preflight import refusal
                raise HTTPException(422, refusal(self.research, wid, saved, selected, checked))
            run = self.research.execute(wid, saved['id'], RunStudy(request_id=UUID(pid),
                expected_revision=task['workspace_revision'], expected_study_revision=saved['revision'],
                lock_digest=checked['lock_digest'], scope_acknowledged=True, module=args.get('module')), checked_preflight=checked)
            receipt = self.run_receipt(task, proposal, run)
        elif name == 'propose_delivery':
            runs = self.research.verified_runs(wid, args['run_ids'])
            sources = [{'run_id': run['id'], 'input_digest': run['input_digest'], 'output_digest': run['output_digest']} for run in runs]
            if sources != args['sources']: fail('DELIVERY_SOURCE_CHANGED', '保存运行来源摘要变化，未导出。', status=409)
            receipt = AgentFormalDeliveries(self).execute(task, proposal)
        elif name == 'propose_type_create':
            request = {**args['request'], 'human_confirmed': args['request']['origin'] == 'standard'}
            # This method is reachable only from the existing human decision
            # route; the ordinary type service resolves the local operator.
            saved = self.types.create_type(NewType.model_validate(request), 'human')
            receipt = {'workspace_id': saved['id'], 'type_id': saved['id'], 'workspace_revision': saved['revision'],
                       'kind': 'type', 'title': args['request']['name']}
        elif name == 'propose_standard_structure':
            from backend.kernel.type_versions import NewTypeProposal
            self.research.resolve(args['method'])
            result = self.types.propose_type(NewTypeProposal.model_validate(args['request']))
            receipt = {'kind': 'structure', 'workspace_id': wid, 'proposal_id': result['id'],
                       'content_sha256': result['content_sha256'], 'rows': result['rows'], 'limitations': result['limitations']}
        elif name == 'propose_type_basis':
            from backend.kernel.requirements import Requirements, ResolveBasis
            result = Requirements(self.research).resolve_basis(wid, ResolveBasis(request_id=UUID(pid), expected_revision=task['workspace_revision']))
            receipt = {'kind': 'basis', 'workspace_id': wid, 'basis_request_id': pid, **result}
        elif name == 'propose_type_specification':
            spec = self.types.specification(wid, args['audience'])
            self.check_specification(task, spec, args['audience'])
            if spec['digest'] != args['specification_digest']:
                fail('SPECIFICATION_CHANGED', '规格书内容在审阅期间变化，未导出。', status=409)
            receipt = AgentFormalDeliveries(self).execute(task, proposal)
        else: fail('ACTION_NOT_ALLOWED', '没有可执行的已接受动作。', status=403)
        with self.store.db(True) as db: return self.complete(task, proposal, decision, marker, receipt, db)
