"""Scoped, audited tool bridge and a credential-free model transport for pi.

The kernel owns the model loop, the conversation file and the page. Every tool it calls is still one of this registry's tools, run by
the same ToolBroker inside a persisted session and turn, so argument validation, session scope, budgets, redaction and the audit
trail (agent_steps, agent_events) are those of the in-process loop. Business writes only create proposals; the existing human
decision route executes their fixed action. The model key never leaves this process: the kernel sends requests to /internal/llm/v1 and this process
adds the key, so neither the browser nor the kernel ever holds it.

Everything is off until CABLESIM_AGENT_SIDECAR_TOKEN is set; the token is what the kernel presents on every call it makes here.
"""
from copy import deepcopy
from dataclasses import dataclass
import asyncio
import hmac
import json
import logging
import os
import ssl
import re
from pathlib import Path
from threading import Lock
from typing import Literal
from time import perf_counter
from urllib.parse import urlsplit
from uuid import UUID, uuid4

import httpx
from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import HTMLResponse, JSONResponse, StreamingResponse
from pydantic import Field, JsonValue, ValidationError
from starlette.staticfiles import StaticFiles

from backend.schemas import StrictModel

from .contracts import CreateSession
from .recipe_compiler import compile_calls
from .security import redact, remember_secret
from .tool_broker import ToolBroker, failure
from .external_actions import SCOPES as ACTION_SCOPES, tools as action_tools
from .external_stream import event as model_event, safe_sse, MAX_RESPONSE
from .external_imports import AttachmentInput, stage_attachment
from . import external_results
from backend.kernel.workspace import stamp

# The tools offered, and where the scope of each comes from: nothing (global), a project (workspace) or a cable-type design (type).
READ_TOOLS = {
    'object_find': 'global', 'object_relations': 'global', 'workspace_list': 'global', 'cable_model_read': 'global', 'inbox_read': 'global',
    'workspace_read': 'workspace', 'study_list': 'workspace', 'project_digest': 'workspace', 'study_read': 'workspace',
    'run_list': 'workspace', 'run_read': 'workspace', 'type_read': 'type',
    'plugin_inspect': 'workspace', 'plugin_query': 'workspace',
    'draft_read': 'workspace', 'draft_update': 'workspace', 'draft_geometry': 'workspace',
    'simulation_prepare': 'workspace', 'study_preflight': 'workspace', 'study_preview': 'workspace',
    'study_baseline': 'workspace', 'task_plan': 'workspace', 'fem_comparison_read': 'workspace',
}
PROPOSAL_TOOLS = {'propose_domain_changes': 'workspace', 'propose_method_parameters': 'workspace', 'propose_type_changes': 'type',
                  'draft_propose': 'workspace', 'propose_fem_verification': 'workspace'}
TOOL_SCOPES = {**READ_TOOLS, **PROPOSAL_TOOLS, **ACTION_SCOPES}
# What a call outside any session reads has no session to hold: the cards and type structures it returns carry their own identity.
STATELESS_TASK = {'id': 'external-stateless', 'workspace_id': None, 'workspace_revision': None, 'study_id': None, 'study_revision': None,
                  'context': {'kind': 'project'}}
MAX_MODEL_REQUEST = 8 * 1024 * 1024
MAX_FORWARD_BODY = 2 * 1024 * 1024
DISABLED = ('Agent 的对话服务没有启用。安装包请检查 release.toml 的 [agent]（enabled = true）后重新启动；'
            '开发环境需要设置边车令牌并启动它，方法见 studio/README.md 的“并入老版本的 Agent”一节。')
STARTING = 'Agent 的对话服务正在启动并核验端口归属，请稍候。'
UNREACHABLE = ('Agent 的对话服务没有运行，暂时不能使用。安装包请重新启动，并查看启动窗口里的边车输出；'
               '开发环境方法见 studio/README.md 的“并入老版本的 Agent”一节。')
LOGGER = logging.getLogger(__name__)


@dataclass(frozen=True)
class Link:
    token: str
    sidecar: str
    ui: Path
    require_verified: bool = False
    gate_token: str = ''
    certificate: str = ''

    @classmethod
    def from_environment(cls, root):
        return cls(os.environ.get('CABLESIM_AGENT_SIDECAR_TOKEN', '').strip(),
                   os.environ.get('CABLESIM_AGENT_SIDECAR_URL', 'http://127.0.0.1:8111').strip().rstrip('/'),
                   Path(os.environ.get('CABLESIM_AGENT_UI', str(root / 'studio/dist-fusion'))),
                   os.environ.get('CABLESIM_AGENT_SIDECAR_GATE', '').strip() == '1',
                   os.environ.get('CABLESIM_AGENT_GATE_TOKEN', '').strip(),
                   os.environ.get('CABLESIM_AGENT_TLS_CERT', '').strip())


class SidecarOwnershipGate:
    def __init__(self, link: Link):
        self.state = 'starting' if link.require_verified else 'ready'


class OpenSession(StrictModel):
    workspace_id: UUID
    study_id: UUID | None = None
    conversation_id: UUID | None = None
    message: str = Field(min_length=1, max_length=8000)


class ResumeSession(StrictModel):
    message: str = Field(min_length=1, max_length=8000)


class ExternalCall(StrictModel):
    session: UUID | None = None
    turn: str | None = Field(default=None, max_length=64)
    tool: str = Field(pattern=r'^[a-zA-Z0-9_-]{1,64}$')
    arguments: dict[str, JsonValue] = Field(default_factory=dict)
    discovery: UUID | None = None


class DiscoveryAudit:
    """Durable global reads before an actual workspace has been selected.

No artificial project is created just to search. Each discovery message has its
own budget and intent/receipt, and still executes through ToolBroker.
"""
    def __init__(self, harness, body):
        self.tasks = harness.tasks
        self.discovery = str(body.discovery or uuid4())
        self.identifier = str(uuid4())
        self.started = perf_counter()
        with harness.research.store.db(True) as db:
            db.execute('''CREATE TABLE IF NOT EXISTS agent_external_reads (
                id TEXT PRIMARY KEY, discovery TEXT NOT NULL, tool TEXT NOT NULL,
                arguments TEXT NOT NULL, state TEXT NOT NULL, result TEXT,
                events TEXT NOT NULL, elapsed_ms REAL, created TEXT NOT NULL)''')
            count = db.execute('SELECT COUNT(*) FROM agent_external_reads WHERE discovery=?', (self.discovery,)).fetchone()[0]
            if count >= harness.tasks.limits.max_tool_calls:
                raise HTTPException(429, {'code': 'BUDGET_EXCEEDED', 'message': '本轮全局查询达到工具预算，请先核对已有结果。'})
            db.execute('INSERT INTO agent_external_reads VALUES (?,?,?,?,?,?,?,?,?)',
                (self.identifier, self.discovery, body.tool, json.dumps(redact(body.arguments), ensure_ascii=False),
                 'running', None, '[]', None, stamp()))

    def emit(self, _tid, kind, data):
        with self.tasks.db(True) as db:
            current = json.loads(db.execute('SELECT events FROM agent_external_reads WHERE id=?', (self.identifier,)).fetchone()[0])
            current.append({'type': kind, 'data': redact(data)})
            db.execute('UPDATE agent_external_reads SET events=? WHERE id=?', (json.dumps(current, ensure_ascii=False), self.identifier))

    def finish(self, value):
        with self.tasks.db(True) as db:
            db.execute('UPDATE agent_external_reads SET state=?,result=?,elapsed_ms=? WHERE id=?',
                ('succeeded' if value['status'] == 'ok' else 'failed', json.dumps(redact(value), ensure_ascii=False),
                 (perf_counter() - self.started) * 1000, self.identifier))


def refusal(code, message, path=None):
    return failure(code, message, path).model_dump(mode='json')


class ExternalTools:
    def __init__(self, harness):
        self.harness = harness
        self.hosts = {tool.name: tool for tool in harness.registry.hosts}
        self.hosts.update(action_tools())
        harness.proposals.external_broker = harness.broker
        self.session_locks = {}

    def catalog(self):
        from .external_actions import approval_level
        rows = []
        for name, scope in TOOL_SCOPES.items():
            tool = self.hosts[name]
            definition = tool.model()['function']
            rows.append({'name': name, 'title': tool.title, 'kind': tool.kind, 'scope': scope, 'approval_level': approval_level(name),
                         'description': definition['description'], 'parameters': external_results.parameters(tool, definition['parameters'])})
        return rows

    def open(self, body):
        """One question, one session on one project: the project's revision is pinned when the question starts, not when the chat did."""
        created = self.harness.create(CreateSession(workspace_id=body.workspace_id, study_id=body.study_id))
        self.harness.tasks.emit(created['id'], 'external.session.opened', {'workspace_id': str(body.workspace_id),
            'study_id': str(body.study_id) if body.study_id else None,
            **({'conversation_id': str(body.conversation_id)} if body.conversation_id else {})})
        turn = self.harness.tasks.begin_turn(created['id'], redact(body.message))
        return {'session': created['id'], 'turn': turn, 'context': created['context']}

    def finish(self, session, turn):
        self.harness.tasks.finish_turn(session, turn, 'completed', None)
        return {'finished': True}

    def resume(self, session, body):
        with self.harness.tasks.db() as db:
            task = self.harness.tasks.load(db, session)
            suspended = db.execute("SELECT data FROM agent_events WHERE task_id=? AND type='external.turn.suspended' ORDER BY sequence DESC LIMIT 1", (session,)).fetchone()
        if not suspended or task['active_turn']:
            raise HTTPException(409, {'code': 'TURN_NOT_SUSPENDED', 'message': '没有可继续的待审回合。'})
        saved = json.loads(suspended['data'])
        with self.harness.tasks.db() as db:
            _, _, decision = self.harness.tasks.proposal(db, saved['proposal_id'])
            resumed = db.execute("SELECT 1 FROM agent_events WHERE task_id=? AND type='external.turn.resumed' AND json_extract(data,'$.proposal_id')=?", (session, saved['proposal_id'])).fetchone()
        if decision is None or resumed:
            raise HTTPException(409, {'code': 'PROPOSAL_DECISION_REQUIRED', 'message': '方案尚未决定或这一回合已经继续。'})
        turn = self.harness.tasks.begin_turn(session, redact(body.message))
        # An approval is part of the same model task: it cannot replenish the
        # tool/step budget. Only time spent waiting for the human is excluded.
        with self.harness.tasks.db(True) as db:
            budget = saved['budget']
            db.execute('UPDATE agent_tasks SET tool_calls=?,model_requests=?,steps_used=?,elapsed_ms=?,prompt_tokens=?,completion_tokens=? WHERE id=?',
                tuple(budget[key] for key in ('tool_calls', 'model_requests', 'steps_used', 'elapsed_ms', 'prompt_tokens', 'completion_tokens')) + (session,))
            self.harness.tasks.event(db, session, 'external.turn.resumed', {'turn_id': turn, 'proposal_id': saved['proposal_id']})
        return {'session': session, 'turn': turn, 'context': task['context']}

    def proposal(self, pid, session):
        with self.harness.tasks.db() as db:
            task, proposal, decision = self.harness.tasks.proposal(db, pid)
        if task['id'] != session:
            raise HTTPException(403, {'code': 'SCOPE_VIOLATION', 'message': '此方案不属于请求中的会话。'})
        return {'session': session, 'proposal': proposal['public'], 'status': decision['status'] if decision else 'pending',
                'receipt': decision.get('receipt', {key: decision[key] for key in ('workspace_revision','study_id','study_revision','type_id') if key in decision}) if decision else None}

    def call(self, body):
        scope = TOOL_SCOPES.get(body.tool)
        if scope is None:
            raise HTTPException(403, {'code': 'TOOL_NOT_ALLOWED', 'message': '这个工具不在外部 Agent 的白名单中；不能调用批准、发布或任意接口。'})
        tool = self.hosts[body.tool]
        arguments, selection = external_results.split(tool, body.arguments)
        if body.session is None:
            if scope != 'global':
                raise HTTPException(422, {'code': 'SESSION_REQUIRED', 'message': body.tool + ' 要在绑定工程的会话里调用；先开会话。'})
            audit = DiscoveryAudit(self.harness, body)
            broker = ToolBroker(self.harness.research, audit, self.harness.registry, self.harness.proposals)
            broker.platform = self.harness.platform
            node = {'id': audit.identifier, 'tool': body.tool, 'arguments': arguments, 'input_identity': {}}
            value = broker.execute(STATELESS_TASK, node, self.hosts[body.tool]).model_dump(mode='json')
            # Audit the complete response, including the identity used by later
            # pages. Pagination must not replace the saved source evidence.
            value = external_results.project(tool, arguments, value, None)
            audit.finish(value)
            return external_results.project(tool, arguments, value, selection) if selection is not None else value
        # Parallel provider tool calls must not create several pending actions
        # before the first one suspends its turn. A second request rechecks the
        # persisted turn after the first has finished and is refused if needed.
        session = str(body.session)
        with self.session_locks.setdefault(session, Lock()):
            value = self.in_session(session, body.turn, body.tool, arguments)
            projected = external_results.project(tool, arguments, value, selection)
            if selection is not None and projected.get('status') == 'ok':
                self.harness.tasks.emit(session, 'external.result.projected', {
                    'turn_id': body.turn, 'tool': body.tool, **selection,
                    'result_digest': projected.get('result_digest'),
                })
            return projected

    def in_session(self, session, turn, name, arguments):
        harness = self.harness
        with harness.tasks.db() as db:
            task = harness.tasks.load(db, session)
        if not turn or task['active_turn'] != turn:
            raise HTTPException(409, {'code': 'TURN_NOT_ACTIVE', 'message': '这个会话的这一回合已经结束或不存在；请重新开会话。'})
        record = harness.tasks.record(session, model_context=True)
        visible = harness.registry.visible(record)
        tools = {name: visible.get(name, tool) for name, tool in self.hosts.items() if name in TOOL_SCOPES}
        tools.update(action_tools())
        if name in ('type_read', 'propose_type_changes'):
            # Cross-type inspection remains possible through its own explicitly
            # bound session; one external call cannot borrow a foreign scope.
            tools[name] = deepcopy(tools[name])
            tools[name].parameters['properties']['type_id']['const'] = task['workspace_id']
        plan = compile_calls([{'id': 'external-' + uuid4().hex[:12], 'name': name, 'arguments': arguments}],
                             tools, record['workspace_id'], record['workspace_revision'])
        node = plan['nodes'][0]['id']
        try:
            # The same loop step the in-process agent runs: identity, intent, execution, receipt and audit events.
            for _ in harness.execute_plan(session, turn, plan, tools, record, source='external'):
                pass
        except HTTPException as error:
            # A spent budget or a repeated diagnostic: said to the model as a result, not as a failure of the host.
            detail = error.detail if isinstance(error.detail, dict) else {'message': str(error.detail)}
            return self.receipt(session, node) or refusal(detail.get('code', 'HOST_REQUEST_REJECTED'),
                                                          redact(detail.get('message') or '请求被拒绝。'), detail.get('path'))
        result = self.receipt(session, node) or refusal('NO_RECEIPT', '没有取得这一步的回执；未生成替代结果。')
        proposal = result.get('data', {}).get('proposal')
        if result['status'] == 'ok' and proposal:
            with harness.tasks.db() as db: current = harness.tasks.load(db, session)
            harness.tasks.emit(session, 'external.turn.suspended', {'turn_id': turn, 'proposal_id': proposal['id'],
                'budget': {key: current[key] for key in ('tool_calls', 'model_requests', 'steps_used', 'elapsed_ms', 'prompt_tokens', 'completion_tokens')}})
            harness.tasks.finish_turn(session, turn, 'reviewing', 'human_review')
        return result

    def receipt(self, session, node):
        with self.harness.tasks.db() as db:
            row = db.execute('SELECT result FROM agent_steps WHERE task_id=? AND node_id=? ORDER BY attempt DESC LIMIT 1',
                             (session, node)).fetchone()
        return json.loads(row['result']) if row and row['result'] else None


def upstream_failure(message, status, code=None):
    return JSONResponse({'error': {'message': message, 'type': 'upstream_error', **({'code': code} if code else {})}}, status_code=status)


def completion_events_from_json(value):
    choices = value.get('choices') if isinstance(value, dict) else None
    invalid = not isinstance(choices, list) or not choices
    if not invalid:
        for choice in choices:
            message = choice.get('message') if isinstance(choice, dict) else None
            calls = message.get('tool_calls') if isinstance(message, dict) else None
            if not isinstance(message, dict) or (calls is not None and (
                not isinstance(calls, list) or any(
                    not isinstance(call, dict) or not isinstance(call.get('function'), dict) for call in calls
                )
            )):
                invalid = True
                break
    if invalid:
        yield model_event({'error': {'message': '模型返回了无效响应。', 'type': 'invalid_response'}})
        yield 'data: [DONE]\n\n'
        return

    metadata = {
        'id': value.get('id'),
        'object': 'chat.completion.chunk',
        'created': value.get('created'),
        'model': value.get('model'),
    }
    for number, choice in enumerate(choices):
        message = choice['message']
        delta = {'role': 'assistant', 'content': message.get('content') or ''}
        if 'reasoning_content' in message:
            delta['reasoning_content'] = message['reasoning_content']
        calls = message.get('tool_calls')
        if calls:
            delta['tool_calls'] = [{
                'index': index,
                'id': call.get('id'),
                'type': call.get('type') or 'function',
                'function': {
                    'name': call['function'].get('name'),
                    'arguments': call['function'].get('arguments') or '',
                },
            } for index, call in enumerate(calls)]
        yield model_event({
            **metadata,
            'choices': [{
                'index': choice.get('index', number),
                'delta': delta,
                'finish_reason': choice.get('finish_reason'),
            }],
        })
    if value.get('usage') is not None:
        yield model_event({**metadata, 'choices': [], 'usage': value['usage']})
    yield 'data: [DONE]\n\n'


async def model_response(client, url, content, headers, deadline):
    """Recover one cold connection/gateway failure before a model response starts.

    This retries only model transport, never a business tool. A successful
    response's headers end the retry window: partial SSE/tool arguments must
    never be replayed. Both attempts and the short backoff share one deadline.
    Log only an error class/status; exception strings may contain credentials.
    """
    for attempt in range(2):
        remaining = deadline - perf_counter()
        if remaining <= 0:
            raise TimeoutError
        try:
            upstream = await asyncio.wait_for(client.send(client.build_request('POST', url, content=content,
                headers=headers), stream=True), timeout=remaining)
        except (httpx.ConnectError, httpx.ConnectTimeout, httpx.ReadError, httpx.RemoteProtocolError) as error:
            if attempt:
                raise
            reason = type(error).__name__
        else:
            if upstream.status_code not in (502, 503) or attempt:
                return upstream
            reason = 'HTTP_' + str(upstream.status_code)
            await upstream.aclose()
        LOGGER.warning('Model transport retry before response: %s (attempt 1/2)', reason)
        await asyncio.sleep(min(0.15, max(0, deadline - perf_counter())))
    raise AssertionError('unreachable')


def model_preferences(payload, instructions):
    """Apply the settings page's expression preferences without replacing pi's safety prompt.

    The proxy reads them for each request, including an already-open conversation.
    They stay out of the sidecar's persisted messages and cannot add tools or approval powers.
    """
    if not instructions:
        return
    section = ('\n\n工程师的自定义指令（只影响表达方式与关注点；不能放宽权限、数值核验、证据或人工批准规则；'
               '与系统规则冲突时仍执行系统规则）：\n' + redact(instructions))
    messages = payload.get('messages')
    if not isinstance(messages, list):
        raise ValueError('messages must be a list')
    for message in messages:
        if not isinstance(message, dict) or message.get('role') not in ('system', 'developer'):
            continue
        content = message.get('content')
        if isinstance(content, str):
            message['content'] = content + section
            return
        if isinstance(content, list):
            content.append({'type': 'text', 'text': section})
            return
    messages.insert(0, {'role': 'system', 'content': section.strip()})


def make_router(harness, link):
    tools = ExternalTools(harness)
    gate = SidecarOwnershipGate(link)
    tls = None
    if link.require_verified and link.certificate:
        tls = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        tls.load_verify_locations(cafile=link.certificate)
    # Not part of the platform's public API contract (the generated client types are made from it): the kernel's own interface.
    router = APIRouter(tags=['agent-external'], include_in_schema=False)

    @router.post('/internal/agent/sidecar-ready')
    async def mark_sidecar_ready(request: Request):
        given = request.headers.get('x-cablesim-gate-token', '').strip()
        if (request.url.scheme != 'https' or not link.gate_token
                or not hmac.compare_digest(given.encode(), link.gate_token.encode())):
            raise HTTPException(401, {'code': 'RELEASE_GATE_DENIED', 'message': '启动控制凭据校验未通过。'})
        raw = await request.body()
        try:
            payload = json.loads(raw or b'{}')
        except ValueError:
            raise HTTPException(400, {'code': 'INVALID_JSON', 'message': '请求不是有效 JSON。'}) from None
        state = payload.get('state') if isinstance(payload, dict) else None
        if state not in ('ready', 'failed') or (state == 'ready' and tls is None):
            raise HTTPException(422, {'code': 'INVALID_SIDECAR_STATE', 'message': '边车状态须为 ready 或 failed。'})
        gate.state = state
        return {'status': 'ok', 'sidecar_state': gate.state}

    def authorized(request: Request):
        if not link.token:
            raise HTTPException(503, {'code': 'AGENT_SIDECAR_DISABLED', 'message': DISABLED})
        header = request.headers.get('authorization', '')
        given = header[7:] if header.lower().startswith('bearer ') else ''
        if ((link.require_verified and request.url.scheme != 'https')
                or not hmac.compare_digest(given.encode(), link.token.encode())):
            raise HTTPException(401, {'code': 'AGENT_SIDECAR_TOKEN_INVALID', 'message': '边车令牌不对。'})

    @router.get('/api/agent/external/tools', dependencies=[Depends(authorized)])
    def catalog():
        return tools.catalog()

    @router.post('/api/agent/external/sessions', dependencies=[Depends(authorized)])
    def open_session(body: OpenSession):
        return tools.open(body)

    @router.post('/api/agent/external/attachments', dependencies=[Depends(authorized)])
    async def attachment(request: Request):
        raw = await request.body()
        if len(raw) > MAX_FORWARD_BODY:
            raise HTTPException(413, {'code': 'IMPORT_ATTACHMENT_SIZE', 'message': '附件请求过大；请选择不超过 1 MiB 的 CSV 或 XLSX 文件。'})
        try:
            body = AttachmentInput.model_validate_json(raw)
        except ValidationError as error:
            # FastAPI's default validation detail echoes `input`, which may be
            # the complete base64 file. Neither errors nor the model get bytes.
            fields = ['/'.join(map(str, item['loc'])) or 'body' for item in error.errors(include_input=False, include_url=False)]
            raise HTTPException(422, {'code': 'IMPORT_ATTACHMENT_INVALID',
                'message': '附件字段不合法，请重新选择原始文件；单个文件不得超过 1 MiB。', 'fields': fields}) from None
        from starlette.concurrency import run_in_threadpool
        return await run_in_threadpool(stage_attachment, harness.research.store, body)

    @router.post('/api/agent/external/sessions/{session}/resume', dependencies=[Depends(authorized)])
    def resume(session: UUID, body: ResumeSession):
        return tools.resume(str(session), body)

    @router.get('/api/agent/external/proposals/{pid}', dependencies=[Depends(authorized)])
    def proposal(pid: UUID, session: UUID):
        return tools.proposal(str(pid), str(session))

    @router.post('/api/agent/proposals/{pid}/type-impact')
    def impact(pid: UUID):
        from .type_impact import type_impact
        return type_impact(harness, str(pid))

    @router.get('/api/agent/files/{pid}')
    def file(pid: UUID, format: Literal['pdf', 'xlsx'] = 'pdf'):
        from hashlib import sha256
        from fastapi.responses import Response
        from urllib.parse import quote
        with harness.research.store.db() as db:
            if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_external_files'").fetchone():
                raise HTTPException(404, '没有此已生成文件。')
            key = str(pid) if format == 'pdf' else str(pid) + '/xlsx'
            row = db.execute('SELECT * FROM agent_external_files WHERE proposal_id=?', (key,)).fetchone()
        if not row: raise HTTPException(404, '没有此已生成文件。')
        with harness.tasks.db() as db:
            task, _, decision = harness.tasks.proposal(db, str(pid))
        if task['workspace_id'] != row['workspace'] or not decision or decision['status'] != 'approved':
            raise HTTPException(403, '文件尚未完成此会话的人工接受。')
        content = bytes(row['content'])
        if sha256(content).hexdigest() != row['sha256']: raise HTTPException(409, '文件完整性校验未通过。')
        disposition = 'attachment' if format == 'xlsx' else 'inline'
        headers = {'Content-Disposition': f'{disposition}; filename="CableSimPro.{format}"; filename*=UTF-8\'\'' + quote(row['filename'], safe=''),
                   'X-Artifact-SHA256': row['sha256'], 'Cache-Control': 'no-store'}
        receipt = decision.get('receipt') or {}
        for field, header in (('source_digest', 'X-Delivery-Source-SHA256'), ('model_digest', 'X-Delivery-Model-SHA256')):
            if receipt.get(field):
                headers[header] = receipt[field]
        return Response(content, media_type=row['media_type'], headers=headers)

    @router.post('/api/agent/external/sessions/{session}/turns/{turn}/finish', dependencies=[Depends(authorized)])
    def finish(session: UUID, turn: str):
        return tools.finish(str(session), turn)

    @router.post('/api/agent/external/calls', dependencies=[Depends(authorized)])
    def call(body: ExternalCall):
        return tools.call(body)

    @router.get('/internal/agent/model', dependencies=[Depends(authorized)])
    def model():
        """Which model, never with the key."""
        current = harness.settings.resolve()
        configured = bool(current['base_url'] and current['model'] and current['api_key'])
        return {'configured': configured, 'source': current['source'], 'model': current['model'] if configured else None,
                'provider': urlsplit(current['base_url']).hostname if configured else None, **harness.settings.token_limits()}

    @router.post('/internal/llm/v1/chat/completions', dependencies=[Depends(authorized)])
    async def completions(request: Request):
        """The kernel's model request, sent on with the key this process holds. The kernel's own token is not passed on."""
        current = harness.settings.resolve()
        if not (current['base_url'] and current['model'] and current['api_key']):
            return upstream_failure('模型未配置；请在“设置 · AI 模型”里填写服务地址、模型名与密钥。', 409)
        raw = await request.body()
        if len(raw) > MAX_MODEL_REQUEST:
            return upstream_failure('请求太大。', 413)
        try:
            payload = json.loads(raw)
            if not isinstance(payload, dict):
                raise ValueError('object required')
        except ValueError:
            return upstream_failure('请求不是 JSON 对象。', 400)
        payload['model'] = current['model']
        downgraded = current.get('key_source') == 'cloud_account' and payload.get('stream') is True
        if downgraded:
            payload['stream'] = False
            payload.pop('stream_options', None)
        try:
            model_preferences(payload, harness.settings.instructions())
        except ValueError:
            return upstream_failure('模型请求缺少有效的消息列表。', 400)
        base = current['base_url']
        parsed = urlsplit(base)
        if parsed.scheme not in ('http', 'https') or not parsed.hostname or parsed.username or parsed.password or parsed.query or parsed.fragment:
            return upstream_failure('模型配置不合法；地址须为无凭据、查询串或片段的 HTTP(S) API 基址。', 409)
        tls = getattr(harness.model, 'tls', None)
        remember_secret(current['api_key'])
        remember_secret(link.token)
        timeout = harness.settings.model_timeout() or harness.tasks.limits.model_timeout_s
        deadline = perf_counter() + timeout
        from backend.kernel.cloud_account import build_cloud_async_http_client, is_explicit_loopback_host
        client_timeout = httpx.Timeout(timeout, connect=min(8.0, timeout))
        # Plain HTTP never upgrades to TLS because redirects are disabled.
        # Avoid reading the CA store from the model request's timeout budget.
        tls_verify = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT) if parsed.scheme == 'http' else (tls() if tls else True)
        try:
            if current.get('key_source') == 'cloud_account' or is_explicit_loopback_host(parsed.hostname):
                client = build_cloud_async_http_client(base, timeout=client_timeout, verify=tls_verify)
            else:
                client = httpx.AsyncClient(timeout=client_timeout, follow_redirects=False, verify=tls_verify)
        except httpx.HTTPError as error:
            LOGGER.warning('Model transport rejected target URL: %s', type(error).__name__)
            return upstream_failure('连不上模型服务；请检查网络、代理或地址。', 502, 'LLM_CONNECTION_FAILED')
        try:
            upstream = await model_response(client, base.rstrip('/') + '/chat/completions', json.dumps(payload).encode(),
                {'Authorization': 'Bearer ' + current['api_key'], 'Content-Type': 'application/json',
                 'Accept': request.headers.get('accept', '*/*')}, deadline)
        except (TimeoutError, httpx.TimeoutException):
            await client.aclose()
            return upstream_failure('模型服务没有及时响应。', 504, 'LLM_TIMEOUT')
        except httpx.HTTPError as error:
            await client.aclose()
            LOGGER.warning('Model transport failed before response: %s', type(error).__name__)
            return upstream_failure('连不上模型服务；请检查网络、代理或地址。', 502, 'LLM_CONNECTION_FAILED')
        except BaseException:
            # Cancellation must close an in-flight connection and propagate;
            # it cannot turn into a retry or leave a provider request running.
            await client.aclose()
            raise
        if upstream.status_code != 200:
            try:
                text = (await asyncio.wait_for(upstream.aread(), timeout=max(0, deadline - perf_counter()))).decode('utf-8', 'replace')[:4000]
            except (TimeoutError, httpx.TimeoutException):
                return upstream_failure('模型服务没有及时响应。', 504)
            finally:
                await upstream.aclose()
                await client.aclose()
            return upstream_failure(redact(' '.join(text.split()))[:1000] or '模型服务拒绝了请求。', upstream.status_code,
                                    'LLM_AUTH_FAILED' if upstream.status_code in (401, 403) else 'LLM_PROVIDER_ERROR')

        async def relay():
            streaming = downgraded or upstream.headers.get('content-type', '').split(';')[0].strip() == 'text/event-stream'
            try:
                # A provider sending occasional chunks must not extend a single
                # request indefinitely beyond the engineer's configured limit.
                async with asyncio.timeout(max(0, deadline - perf_counter())):
                    if downgraded:
                        content = await upstream.aread()
                        if len(content) > MAX_RESPONSE:
                            yield model_event({'error': {'message': '模型响应超过大小限制，已停止接收。', 'type': 'response_too_large'}})
                            yield 'data: [DONE]\n\n'
                        else:
                            try:
                                value = json.loads(content)
                            except ValueError:
                                value = None
                            if not isinstance(value, dict):
                                yield model_event({'error': {'message': '模型返回了无效响应。', 'type': 'invalid_response'}})
                                yield 'data: [DONE]\n\n'
                            else:
                                for chunk in completion_events_from_json(redact(value)):
                                    yield chunk
                    elif streaming:
                        async for chunk in safe_sse(upstream, (current['api_key'], link.token)):
                            yield chunk
                    else:
                        content = await upstream.aread()
                        if len(content) > MAX_RESPONSE:
                            yield json.dumps({'error': {'message': '模型响应超过大小限制。', 'type': 'response_too_large'}})
                        else:
                            try: value = json.loads(content)
                            except ValueError: value = {'error': {'message': '模型返回了无效响应。', 'type': 'invalid_response'}}
                            yield json.dumps(redact(value), ensure_ascii=False)
            except (TimeoutError, httpx.TimeoutException):
                error = {'error': {'message': '模型请求超过设置的时间限制；请在“设置 · AI 模型”调整超时后重试。', 'type': 'timeout'}}
                yield model_event(error) if streaming else json.dumps(error, ensure_ascii=False)
                if streaming:
                    yield 'data: [DONE]\n\n'
            except httpx.HTTPError as error:
                LOGGER.warning('Model response interrupted without replay: %s', type(error).__name__)
                failure = {'error': {'message': '模型响应中途断开，未重新请求；请核对已显示的步骤后重试。',
                                     'type': 'upstream_transport_error', 'code': 'LLM_STREAM_INTERRUPTED'}}
                yield model_event(failure) if streaming else json.dumps(failure, ensure_ascii=False)
                if streaming:
                    yield 'data: [DONE]\n\n'
            finally:
                await upstream.aclose()
                await client.aclose()
        media_type = 'text/event-stream' if downgraded else upstream.headers.get('content-type', 'text/event-stream')
        return StreamingResponse(relay(), media_type=media_type,
                                 headers={'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no'})

    @router.api_route('/agent-sidecar/{path:path}', methods=['GET', 'POST'], include_in_schema=False)
    async def sidecar(path: str, request: Request):
        """The page's way to the kernel: the same origin as the page, so the kernel is never exposed to a browser directly."""
        if not link.token:
            return JSONResponse({'error': {'code': 'AGENT_SIDECAR_DISABLED', 'message': DISABLED}}, status_code=503)
        if gate.state == 'starting':
            return JSONResponse({'error': {'code': 'SIDECAR_STARTING', 'message': STARTING}}, status_code=503,
                                headers={'Retry-After': '1'})
        if gate.state != 'ready':
            return JSONResponse({'error': {'code': 'SIDECAR_UNREACHABLE', 'message': UNREACHABLE}}, status_code=502)
        if not re.fullmatch(r'api/(?:status|events|chat/(?:messages|sessions(?:/[A-Za-z0-9_-]+(?:/stop)?)?)|proposals/[A-Za-z0-9_-]+/decision)', path):
            return JSONResponse({'error': {'code': 'SIDECAR_PATH_REJECTED', 'message': '此地址不是对话界面接口。'}}, status_code=404)
        body = await request.body() if request.method != 'GET' else None
        if body is not None and len(body) > MAX_FORWARD_BODY:
            return JSONResponse({'error': {'code': 'REQUEST_TOO_LARGE', 'message': '请求太大。'}}, status_code=413)
        url = link.sidecar + '/' + path + ('?' + request.url.query if request.url.query else '')
        headers = {name: request.headers[name] for name in ('content-type', 'accept') if name in request.headers}
        headers['authorization'] = 'Bearer ' + link.token
        client = httpx.AsyncClient(verify=tls or True, timeout=httpx.Timeout(connect=3.0, read=None, write=30.0, pool=3.0),
                                   follow_redirects=False, trust_env=False)
        try:
            upstream = await client.send(client.build_request(request.method, url, headers=headers, content=body), stream=True)
        except httpx.HTTPError:
            if link.require_verified:
                gate.state = 'failed'
            await client.aclose()
            return JSONResponse({'error': {'code': 'SIDECAR_UNREACHABLE', 'message': UNREACHABLE}}, status_code=502)

        async def relay():
            try:
                async for chunk in upstream.aiter_raw():
                    yield chunk
            except httpx.TransportError:
                if link.require_verified:
                    gate.state = 'failed'
                raise
            finally:
                await upstream.aclose()
                await client.aclose()
        response_headers = {'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no'}
        if 'content-disposition' in upstream.headers:
            response_headers['Content-Disposition'] = upstream.headers['content-disposition']
        return StreamingResponse(relay(), status_code=upstream.status_code,
                                 media_type=upstream.headers.get('content-type', 'application/json'), headers=response_headers)

    return router


def install(app, harness, root):
    """Routes and the built page; called once by create_app, before its catch-all."""
    link = Link.from_environment(root)
    app.include_router(make_router(harness, link))
    if link.ui.is_dir():
        app.mount('/agent-app', StaticFiles(directory=link.ui, html=True), name='agent-app')
    else:
        @app.get('/agent-app/{rest:path}', include_in_schema=False)
        def unbuilt(rest: str):
            return HTMLResponse('<p style="font:14px sans-serif;padding:24px">对话界面尚未构建：在 studio 目录运行 npm run build:fusion。</p>', status_code=503)
