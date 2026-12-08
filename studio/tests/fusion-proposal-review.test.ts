import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Children, cloneElement, createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

test('large fusion proposals retain every reviewed change while keeping decisions in the same review surface', async t => {
  // Render the actual kit components and Base UI disclosure. Browser geometry and keyboard interaction remain in the real walk.
  const server = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    configLoader: 'native',
    cacheDir: fileURLToPath(new URL('../../.tmp/fusion-ssr-' + process.pid, import.meta.url)),
    configFile: fileURLToPath(new URL('../vite.fusion.config.ts', import.meta.url)),
    server: { middlewareMode: true, watch: null, hmr: false, ws: false }, logLevel: 'error',
  });
  t.after(() => server.close());
  const { ProposalCard } = await server.ssrLoadModule('/ui/kit/chat/cards.tsx');
  const { Disclosure } = await server.ssrLoadModule('/ui/kit/disclosure.tsx');
  const changes = (count: number) => Array.from({ length: count }, (_, index) => ({
    id: `change-${index}`, label: `工况 ${index + 1} 的输入字段与来源`,
    before: `${index + 1} K·m/W · 保存来源 ${index + 1}`, after: `${index + 2} K·m/W · 已声明的新来源 ${index + 1}`,
  }));
  // There is one review surface now: the length of the diff alone decides whether it opens through a disclosure.
  function render(count: number, extra: { busy?: boolean; operation?: string } = {}) {
    let tree: ReactNode;
    function Capture() {
      tree = ProposalCard({ action: '新建载流量表', subject: '保存的工况', phase: 'pending', changes: changes(count),
        onAccept() {}, onReject() {}, ...extra });
      return tree;
    }
    const html = renderToStaticMarkup(createElement(Capture));
    return { html, tree };
  }
  function disclosure(node: ReactNode): ReactElement<{ defaultOpen?: boolean; children?: ReactNode }> | undefined {
    if (!isValidElement<{ children?: ReactNode }>(node)) return undefined;
    if (node.type === Disclosure) return node;
    return Children.toArray(node.props.children).map(disclosure).find(Boolean);
  }
  function decisions(html: string) {
    const footer = /<footer\b[^>]*>([\s\S]*?)<\/footer>/.exec(html)?.[1];
    assert.ok(footer, 'decision controls must remain in the proposal footer');
    assert.match(footer, /批准/);
    assert.match(footer, /拒绝提案/);
    assert.doesNotMatch(footer, /data-slot="collapsible/);
    return footer;
  }
  await t.test('eight changes stay fully visible with their original values and enabled decisions', () => {
    const { html, tree } = render(8);
    assert.equal(disclosure(tree), undefined);
    for (const change of changes(8)) for (const value of [change.label, change.before, change.after]) assert.ok(html.includes(value));
    assert.doesNotMatch(decisions(html), /\sdisabled(?:\s|=|>)|\saria-disabled="true"/);
  });
  await t.test('twenty-four changes start collapsed and expand to every full value, unit and source', () => {
    const { html, tree } = render(24);
    const panel = disclosure(tree);
    assert.ok(panel);
    assert.match(html, /aria-expanded="false"/);
    assert.match(html, /查看全部 24 项/);
    assert.match(html, /共 24 项/);
    assert.ok(!html.includes(changes(24)[0].label), 'the large change list starts closed');
    decisions(html);
    const expanded = renderToStaticMarkup(cloneElement(panel, { defaultOpen: true }));
    assert.match(expanded, /aria-expanded="true"/);
    assert.match(expanded, /data-proposal-changes/);
    assert.equal((expanded.match(/<dt\b/g) ?? []).length, 24);
    for (const change of changes(24)) for (const value of [change.label, change.before, change.after]) assert.ok(expanded.includes(value));
    assert.doesNotMatch(expanded, /批准|拒绝提案/, 'human decision controls must not be inside the collapsible content');
  });
  await t.test('the diff length alone decides: there is no per-caller opt-in any more', () => {
    // The removed `collapseChangesAfter` prop used to keep every caller expanded. Now the same 24 changes always collapse.
    assert.ok(disclosure(render(24).tree), 'no caller can keep a long diff permanently expanded');
    // 超过八项才收起：八项仍然完整可见。
    assert.equal(disclosure(render(8).tree), undefined, 'eight changes is still within the visible limit');
    assert.ok(disclosure(render(8).tree) === undefined && render(8).html.includes(changes(8)[0].label));
    assert.ok(disclosure(render(9).tree), 'nine changes crosses the limit and folds');
  });
  await t.test('a decision in flight disables both sides, and the approve button names the operation', () => {
    const idle = decisions(render(1, { operation: 'propose_rating_table' }).html);
    assert.match(idle, /批准保存载流量表/);
    assert.doesNotMatch(idle, /\sdisabled(?:\s|=|>)/);

    const busy = decisions(render(1, { operation: 'propose_rating_table', busy: true }).html);
    assert.match(busy, /批准保存载流量表/);
    assert.match(busy, /拒绝提案/);
    assert.equal((busy.match(/disabled/g) ?? []).length >= 2, true, 'both sides are disabled while the request is in flight');

    // An operation the service does not map keeps its own name beside the fallback.
    assert.match(decisions(render(1, { operation: 'propose_something_new' }).html), /批准此提案（propose_something_new）/);
    assert.match(decisions(render(1).html), /批准此提案/);
  });
});
