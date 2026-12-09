/** Exercise the production bundle with deterministic transport failures. No business data or writes. */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';
import { chromium } from 'playwright';

const root = resolve(import.meta.dirname, '../dist-fusion');
const original = { workspace_id: 'original-workspace', study_id: 'original-study', objectKind: 'study', run_id: 'original-run', case_id: 'original-case' };
const date = new Date().toISOString();
const summary = { id: 'review-session', title: '审阅工况', created: date, updated: date, message_count: 2, running: false, revision: 1, epoch: 'test', objectKind: 'study' };
const proposal = { id: 'review-decision', project_id: original.workspace_id, session_id: summary.id, step_id: 'step', title: '审阅敷设变化', operation: 'propose_section_layout',
  changes: Array.from({ length: 12 }, (_, i) => ({ part:'敷设', field:'/depth/' + i, label:'字段 ' + i, before:'before-' + i, after:'after-' + i })), status:'pending' };
const view = { ...summary, waiting:[proposal], items: [
  { id:'u0', role:'user', created: date, context:original, parts:[{ type:'text', text:'按原工况提交方案' }] },
  { id:'a1', role:'assistant', status:'error', created:date, parts:[{ type:'step', id:'step', tool:proposal.operation, label:'敷设提案', status:'waiting_review', proposal }] },
] };
const requests: { path: string; method?: string; body?: any }[] = [];
const server = createServer(async (req, res) => {
  const path = new URL(req.url || '/', 'http://localhost').pathname;
  if (path.startsWith('/agent-app/')) {
    const file = resolve(root, '.' + path.slice('/agent-app'.length));
    if (!file.startsWith(root + sep)) { res.writeHead(404).end(); return; }
    try {
      const bytes = await readFile(file);
      const mime: Record<string,string> = {'.html':'text/html','.js':'text/javascript','.css':'text/css','.woff2':'font/woff2'};
      res.writeHead(200, { 'Content-Type': mime[extname(file)] || 'application/octet-stream' }).end(bytes);
    } catch { res.writeHead(404).end(); }
    return;
  }
  if (path.endsWith('/events')) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write(': connected\n\n'); return;
  }
  let raw = '';
  for await (const chunk of req) raw += chunk;
  requests.push({ path, method:req.method, body:raw ? JSON.parse(raw) : undefined });
  if (process.argv.includes('--serve') && req.method === 'POST') console.log(path, raw);
  const json = (status:number, body:unknown) => res.writeHead(status, {'Content-Type':'application/json'}).end(JSON.stringify(body));
  if (path.endsWith('/api/status')) json(200, { agent:{ configured:true } });
  else if (path.endsWith('/chat/sessions')) json(200, [summary]);
  else if (path.endsWith('/chat/sessions/' + summary.id)) json(200, view);
  else if (path.endsWith('/chat/messages')) json(200, { session: summary.id, accepted:'started' });
  else if (path.includes('/proposals/')) res.destroy();
  else json(404, { error:{ code:'CHAT_UNKNOWN', message:'未找到记录' } });
});

await new Promise<void>((done, fail) => server.once('error', fail).listen(Number(process.env.FUSION_REVIEW_PORT || 0), '127.0.0.1', done));
const base = 'http://127.0.0.1:' + (server.address() as {port:number}).port + '/agent-app/fusion.html';
if (process.argv.includes('--serve')) {
  console.log(base);
} else {
  try {
    const browser = process.env.FUSION_REVIEW_CDP ? await chromium.connectOverCDP(process.env.FUSION_REVIEW_CDP)
      : await chromium.launch({ executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH });
    try {
      const page = await browser.newPage({ viewport:{width:1440,height:900} });
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.goto(base);
      const suggestion = page.locator('[data-slot=suggestions] button').first();
      await suggestion.click();
      assert.ok(await page.locator('textarea').inputValue());
      assert.equal(requests.filter(r => r.path.includes('/chat/sessions/') || r.method === 'POST').length, 0);
      await page.goto(base + '?workspace=different-workspace&study=different-study&run=other&case=other#/chat/' + summary.id);
      const accept = page.locator('[data-slot=approval-card-allow-once]');
      const deny = page.locator('[data-slot=approval-card-deny]');
      await accept.waitFor();
      assert.ok(await accept.isDisabled() && await deny.isDisabled());
      await page.getByRole('button', {name:'查看全部 12 项'}).click();
      assert.ok(await page.getByText('after-11', {exact:true}).first().isVisible());
      assert.ok(await accept.isEnabled() && await deny.isEnabled());
      await accept.click();
      await page.getByRole('button', { name:'重新读取状态' }).waitFor();
      await page.reload();
      await page.getByRole('button', { name:'重新读取状态' }).click();
      assert.equal(await accept.count(), 0);
      assert.equal(requests.filter(r => r.path.includes('/proposals/') && r.method === 'POST').length, 1);
      await Promise.all([page.waitForResponse(res => res.url().endsWith('/chat/messages')),
        page.getByRole('button', {name:'重新发送此问题'}).click()]);
      assert.deepEqual(requests.find(r => r.path.endsWith('/chat/messages'))?.body?.context, original);
      for (const width of [1440, 390]) {
        await page.setViewportSize({width,height:850});
        await page.getByRole('button', { name: width === 390 ? '工程舞台' : '收起工程舞台', exact:true }).waitFor();
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
        if (width === 390) {
          await page.getByRole('button',{name:'工程舞台',exact:true}).click();
          await page.getByRole('dialog').waitFor();
          assert.ok(await page.getByRole('dialog').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
        }
      }
      assert.deepEqual(errors, []);
      console.log('通过：新会话、草稿、展开审批、回执丢失、刷新核对、原工况重发与桌面/手机宽度。');
    } finally { await browser.close(); }
  } finally { server.closeAllConnections(); server.close(); }
}
