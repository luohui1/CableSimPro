// The Agent sidecar of the fused product. It runs the model loop (pi) and keeps the conversations; the old platform runs every tool and
// holds the model key. It speaks the same small protocol as Cable Studio's host (status, conversations, messages, events), so the
// conversation page is the same page, and it listens on the loopback only: the browser reaches it through the platform, never directly.
import { EventEmitter } from 'node:events';
import { timingSafeEqual } from 'node:crypto';
import { closeSync, readFileSync, writeFileSync, writeSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setDefaultCACertificates } from 'node:tls';
import type { StudioEvent } from '../shared/types.ts';
import type { ModelConfig } from './pi.ts';
import { failureText } from '../host/agent-tools.ts';
import { StudioError } from '../host/core.ts';
import { FusionAgent } from './agent.ts';
import { Backend, BackendError, type WorkbenchContext } from './backend.ts';
import { TOKEN_VARIABLE } from './model.ts';
import { attachmentInputs } from './attachments.ts';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

export interface Sidecar { agent: FusionAgent; server: Server; close(): Promise<void> }

async function body(request: IncomingMessage, maxBytes = 1_000_000): Promise<any> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) throw new StudioError({ code: 'REQUEST_TOO_LARGE', message: '内容太大；结构表附件合计不能超过 1 MiB。' }, 413);
    chunks.push(chunk as Buffer);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf-8'));
  } catch {
    throw new StudioError({ code: 'REQUEST_INVALID', message: '请求不是有效的 JSON。' }, 400);
  }
}

function send(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  response.end(JSON.stringify(value));
}

export function createSidecar(options: { backendUrl: string; token: string; home: string; port: number; launchNonce?: string; runtime?: ModelConfig; tls?: { cert: string; key: string } }): Sidecar {
  const events = new EventEmitter();
  const backend = new Backend(options.backendUrl, options.token);
  const agent = new FusionAgent({ home: options.home, backend, emit: event => events.emit('event', event), runtime: options.runtime });
  const hosts = new Set([`127.0.0.1:${options.port}`, `localhost:${options.port}`, `[::1]:${options.port}`]);

  async function api(request: IncomingMessage, response: ServerResponse, path: string[]): Promise<void> {
    const method = request.method ?? 'GET';
    // A page from another site must not reach this through a name that points at the loopback, nor drive it.
    if (!hosts.has(String(request.headers.host))) throw new StudioError({ code: 'HOST_REFUSED', message: '只接受本机地址。' }, 403);
    const [head, id, section, item] = path;
    if (options.launchNonce && method === 'GET' && head === 'ready' && !id) {
      return send(response, 200, { status: 'ready', nonce: options.launchNonce });
    }
    const received = Buffer.from(String(request.headers.authorization ?? ''));
    const expected = Buffer.from('Bearer ' + options.token);
    if (!options.token || received.length !== expected.length || !timingSafeEqual(received, expected)) {
      throw new StudioError({ code: 'SIDECAR_AUTH_REQUIRED', message: '请通过 CableSimPro 的 Agent 页面访问对话服务。' }, 401);
    }
    if (method === 'POST') {
      const origin = request.headers.origin;
      if (origin && new URL(origin).host !== request.headers.host) throw new StudioError({ code: 'ORIGIN_REFUSED', message: '拒绝来自其他站点的请求。' }, 403);
    }
    if (method === 'GET' && head === 'status') return send(response, 200, { agent: await agent.status(), home: '' });
    if (method === 'GET' && head === 'events') {
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive' });
      response.write(': connected\n\n');
      const forward = (event: StudioEvent) => response.write(`data: ${JSON.stringify(event)}\n\n`);
      const beat = setInterval(() => response.write(': beat\n\n'), 25_000);
      events.on('event', forward);
      request.on('close', () => { clearInterval(beat); events.off('event', forward); });
      return;
    }
    if (head === 'chat') {
      if (method === 'GET' && id === 'sessions' && !section) return send(response, 200, await agent.list());
      if (method === 'GET' && id === 'sessions' && section) return send(response, 200, await agent.view(section));
      if (method === 'POST' && id === 'messages') {
        const message = await body(request, 2_000_000);
        const attachments = attachmentInputs(message.attachments);
        if (typeof message.text !== 'string' || (!message.text.trim() && !attachments.length)) throw new StudioError({ code: 'INPUT_INVALID', message: '请写下要交办的事，或附上结构表。', path: '/text' });
        if (message.text.length > 8000) throw new StudioError({ code: 'INPUT_INVALID', message: '消息过长，请把任务拆成两段。', path: '/text' });
        if (message.session !== undefined && typeof message.session !== 'string') throw new StudioError({ code: 'INPUT_INVALID', message: '对话标识不对。', path: '/session' });
        let context: WorkbenchContext | undefined;
        if (message.context !== undefined) {
          const value = message.context;
          const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
          const safeId = (item: unknown) =>
            item === undefined || (typeof item === 'string' && item.length <= 120 && !/[\r\n\0]/.test(item));
          if (!value || typeof value !== 'object' || Array.isArray(value) || !uuid.test(String(value.workspace_id ?? ''))
            || (value.study_id !== undefined && !uuid.test(String(value.study_id)))
            || (value.label !== undefined && (typeof value.label !== 'string' || value.label.length > 300))
            || (value.objectKind !== undefined && !['study', 'type', 'project'].includes(value.objectKind))
            || !safeId(value.run_id)
            || !safeId(value.case_id)) {
            throw new StudioError({ code: 'INPUT_INVALID', message: '当前工作台对象不完整；请重新打开目标页面。' }, 422);
          }
          context = {
            workspace_id: value.workspace_id,
            ...(value.objectKind ? { objectKind: value.objectKind } : {}),
            ...(value.study_id ? { study_id: value.study_id } : {}),
            ...(value.label ? { label: value.label } : {}),
            ...(value.run_id ? { run_id: value.run_id } : {}),
            ...(value.case_id ? { case_id: value.case_id } : {}),
          };
        }
        return send(response, 200, await agent.send(message.session, message.text, context, attachments));
      }
      if (method === 'POST' && id === 'sessions' && section && item === 'stop') { await agent.stop(section); return send(response, 200, { stopped: true }); }
    }
    if (head === 'proposals' && id && section === 'decision' && method === 'POST') {
      const decision = await body(request);
      if (typeof decision.accept !== 'boolean' || (decision.note !== undefined && (typeof decision.note !== 'string' || decision.note.length > 2000))
        || typeof decision.session !== 'string' || !decision.session) {
        throw new StudioError({ code: 'INPUT_INVALID', message: '请选择接受或拒绝，并填写有效的说明。' }, 422);
      }
      if (decision.selected_items !== undefined && (!decision.accept || !Array.isArray(decision.selected_items)
        || !decision.selected_items.length || decision.selected_items.length > 12 || decision.selected_items.some((item: unknown) => typeof item !== 'string'))) {
        throw new StudioError({ code: 'INPUT_INVALID', message: '请选择待接受的阶段子项。' }, 422);
      }
      return send(response, 200, await agent.decide(id, decision.accept, decision.note, decision.session, decision.selected_items));
    }
    throw new StudioError({ code: 'NOT_FOUND', message: '没有这个接口。' }, 404);
  }

  const handle = (request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? '/', 'http://local');
    if (!url.pathname.startsWith('/api/')) return send(response, 404, { error: { code: 'NOT_FOUND', message: '这里只有接口；页面由老平台提供。' } });
    api(request, response, url.pathname.slice(5).split('/').filter(Boolean)).catch(error => {
      if (response.headersSent) return response.end();
      if (error instanceof StudioError) return send(response, error.status, { error: error.issue() });
      if (error instanceof BackendError) return send(response, error.status || 503, { error: { code: error.code, message: failureText(error, [options.home]) } });
      // Do not print arbitrary upstream errors or echo them to the browser: they can contain private URLs or credentials.
      send(response, 500, { error: { code: 'INTERNAL', message: '对话服务未能完成请求；请刷新查看待审状态和平台保存结果后继续。' } });
    });
  };
  const server = options.tls ? createSecureServer(options.tls, handle) : createServer(handle);

  return {
    agent, server,
    close: async () => {
      server.closeAllConnections();
      const stopped = new Promise<void>(done => server.close(() => done()));
      await agent.close();
      await stopped;
    },
  };
}

if (import.meta.main) {
  const token = process.env[TOKEN_VARIABLE]?.trim();
  if (!token) {
    console.error(`没有设置 ${TOKEN_VARIABLE}：边车只在拿到老平台的令牌时启动。`);
    process.exit(1);
  }
  const port = Number(process.env.FUSION_PORT ?? 8111);
  const home = process.env.FUSION_HOME ?? join(REPO, '.data', 'agent-fusion');
  const backendUrl = process.env.FUSION_BACKEND_URL ?? 'http://127.0.0.1:8100';
  const launchNonce = process.env.FUSION_LAUNCH_NONCE?.trim() || undefined;
  const readyPipe = process.env.FUSION_READY_PIPE?.trim() || undefined;
  const readyFd = process.env.FUSION_READY_FD?.trim() || undefined;
  const certPath = process.env.FUSION_TLS_CERT;
  const keyPath = process.env.FUSION_TLS_KEY;
  const tls = certPath && keyPath ? {
    cert: readFileSync(certPath, 'utf-8'),
    key: readFileSync(keyPath, 'utf-8'),
  } : undefined;
  if (launchNonce && (!tls || !backendUrl.startsWith('https://127.0.0.1:'))) {
    throw new Error('发行边车没有收到本次启动的 HTTPS 配置。');
  }
  if (tls) setDefaultCACertificates([tls.cert]);
  const sidecar = createSidecar({ backendUrl, token, home, port, launchNonce, tls });
  sidecar.server.listen(port, '127.0.0.1', async () => {
    if (launchNonce && (readyPipe || readyFd)) {
      const report = JSON.stringify({ service: 'agent', nonce: launchNonce, pid: process.pid, port }) + '\n';
      try {
        if (readyPipe) {
          writeFileSync(readyPipe, report, 'utf-8');
        } else if (readyFd) {
          const fd = Number(readyFd);
          if (Number.isInteger(fd) && fd >= 3) {
            writeSync(fd, report, undefined, 'utf-8');
            closeSync(fd);
          }
        }
      } catch (error) {
        console.error('未能通过启动管道回报边车身份：' + String((error as Error)?.message ?? error));
        process.exit(1);
      }
    }
    const status = await sidecar.agent.status();
    console.log(`Agent 边车  ${tls ? 'https' : 'http'}://127.0.0.1:${port}/  老平台 ${backendUrl}`);
    console.log(`对话目录    ${home}`);
    console.log(`Agent 模型  ${status.configured ? `${status.provider} · ${status.model}` : `暂未就绪（${status.hint}）`}`);
  });
  const shutdown = () => { sidecar.close().then(() => process.exit(0)); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  // The release launcher stops a Windows child with Ctrl+Break; without a handler Node would end at once and skip the close above.
  process.on('SIGBREAK', shutdown);
}
