import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

test('the saved ampacity card keeps its accessible temperature evidence without a hidden text probe', async t => {
  const server = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    configLoader: 'native',
    cacheDir: fileURLToPath(new URL('../../.tmp/fusion-ssr-' + process.pid, import.meta.url)),
    configFile: fileURLToPath(new URL('../vite.fusion.config.ts', import.meta.url)),
    server: { middlewareMode: true, watch: null, hmr: false, ws: false }, logLevel: 'error',
  });
  t.after(() => server.close());
  const { RatingCard } = await server.ssrLoadModule('/ui/kit/chat/cards.tsx');
  const props = {
    title: '直埋校核 · 第 2 条记录', tier: 'reference', current: '748.3', basis: '全回路共同能力 · IEC 60287 载流量 1.2.3',
    limiting: { name: '回路 1 · A 相', conductor: 65.5, limit: 90, ambient: 25, load: '600 A', margin: '148.3 A' },
  };
  const original = structuredClone(props);
  const html = renderToStaticMarkup(createElement(RatingCard, props));
  const text = html.replace(/<[^>]+>/g, ' ');
  for (const label of [props.title, props.basis, '748.3', '回路 1 · A 相', '65.5', '90', '600 A', '148.3 A']) assert.ok(text.includes(label));
  assert.doesNotMatch(text, /(?:^|\s)x(?:\s|$)/, 'Base UI meter used to append a literal x to copied and extracted card text');
  assert.match(html, /role="meter"/);
  assert.match(html, /aria-valuemin="25"/);
  assert.match(html, /aria-valuemax="90"/);
  assert.match(html, /aria-valuenow="65.5"/);
  assert.match(html, /aria-valuetext="65\.5 °C，限值 90 °C"/);
  const label = /aria-labelledby="([^"]+)"/.exec(html)?.[1];
  assert.ok(label && html.includes(`id="${label}"`), 'the meter must be labelled by the rendered conductor-temperature text');
  assert.ok(html.includes('data-icon="calc/ampacity"') && html.includes('<path'), 'the local SVG remains loaded');
  assert.deepEqual(props, original);

  const over = renderToStaticMarkup(createElement(RatingCard, { ...props, limiting: { ...props.limiting, conductor: 95 } }));
  assert.match(over, /aria-valuenow="90"/);
  assert.match(over, /aria-valuetext="95\.0 °C，限值 90 °C"/);
  assert.match(over, /<rect width="100"/);
  assert.match(over, /text-error/);
  assert.ok(over.replace(/<[^>]+>/g, ' ').includes('95.0'), 'an over-limit result remains visible and is not replaced by the clipped bar value');
});


test('landing card joins saved headlines to the same-case trace and suppresses unchecked numbers', async t => {
  const vite = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)), configLoader: 'native',
    configFile: fileURLToPath(new URL('../vite.fusion.config.ts', import.meta.url)),
    cacheDir: fileURLToPath(new URL('../../.tmp/fusion-ssr-' + process.pid, import.meta.url)), server: { middlewareMode: true, watch: null, hmr: false, ws: false },
  });
  t.after(() => vite.close());
  const { currentRun } = await vite.ssrLoadModule('/ui/fusion/current-object.tsx');
  const trace = 'x-cablesim.iec60287-trace';
  const witness = 'x-cablesim.headline-witness';
  const method = { plugin_id: 'cablesim.iec60287', version: 'test' };
  const identity = { id: 'saved-run', workspace: 'project', study: 'study', sequence: 4, integrity: 'verified' };
  const summary = { ...identity, snapshot: {}, method, headlines: [{ key: 'ampacity', case_id: 'one', display_value: 237,
    display_unit: 'A', source: { artifact_type: trace, sha256: 'source-hash', witness_sha256: 'witness-hash' } }] };
  const run = { ...identity, status: 'succeeded', input_digest: 'input', artifact_status: { one: { [witness]: { status: 'verified' } } },
    snapshot: { definition: { method }, cases: [{ case_id: 'one', input_ref: { sha256: 'frozen' } }] },
    output: { cases: [{ case_id: 'one', status: 'succeeded', artifact_digests: { [trace]: 'source-hash', [witness]: 'witness-hash' },
      artifacts: { [trace]: { goal_checks: [{ key: 'conductor_temperature', unit: 'K', margin: 8 }] } } }] } };
  const input = { case_id: 'one', run_id: identity.id, integrity: 'verified', input_digest: 'frozen', run_input_digest: 'input', input: {} };
  t.mock.method(globalThis, 'fetch', async (path: string) => Response.json(path.includes('?view=summary')
    ? { items: [summary], next_cursor: null } : path.endsWith('/input') ? input : run));
  const load = () => currentRun({ workspaceId: 'project', studyId: 'study', runId: identity.id, caseId: 'one' }, new AbortController().signal);
  assert.deepEqual((await load()).rows.map((r: {value: string}) => r.value), ['237 A', '8 K']);
  summary.headlines[0].source.sha256 = 'different-source';
  assert.deepEqual((await load()).rows.map((r: {value: string}) => r.value), ['237 A']);
  method.version = ' ';
  assert.deepEqual((await load()).rows, []);
});
