import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import { hostContextFromMessage, MESSAGE_SOURCE } from '../ui/fusion/open.ts';

test('host context keeps study, model, run ordinal, and case labels for the Agent empty state', () => {
  const context = hostContextFromMessage({ workspaceId: 'workspace-1', studyId: 'study-1' }, {
    source: MESSAGE_SOURCE,
    type: 'active-run',
    workspaceId: 'workspace-1',
    studyId: 'study-1',
    context: '城南线路 · 110 kV 直埋单回校核',
    studyTitle: '城南线路载流量研究',
    modelLabel: 'YJV22-110kV',
    activeRun: {
      module: 'ampacity',
      moduleLabel: '载流量',
      runId: 'run-2',
      sequence: 2,
      caseId: 'case-1',
      caseLabel: '直埋单回',
      isHistorical: false,
    },
  });

  assert.equal(context?.studyTitle, '城南线路载流量研究');
  assert.equal(context?.modelLabel, 'YJV22-110kV');
  assert.equal(context?.sequence, 2);
  assert.equal(context?.caseLabel, '直埋单回');
  assert.equal(context?.isHistorical, false);
});

test('ContextChipBar renders single-line study and run summary while compact AgentEmpty avoids duplicating the full context card', async t => {
  const server = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    configFile: fileURLToPath(new URL('../vite.fusion.config.ts', import.meta.url)),
    server: { middlewareMode: true, watch: null, hmr: false, ws: false },
    logLevel: 'error',
  });
  t.after(() => server.close());

  const { ContextChipBar } = await server.ssrLoadModule('/ui/kit/chat/context-chip-bar.tsx');
  const { AgentEmpty, TaskStarter } = await server.ssrLoadModule('/ui/kit/chat/empty.tsx');

  const context = {
    workspaceId: 'workspace-1',
    studyId: 'study-1',
    studyTitle: '城南线路载流量研究',
    modelLabel: 'YJV22-110kV',
    runId: 'run-2',
    sequence: 2,
    caseLabel: '直埋单回',
    isHistorical: false,
  };

  const chipHtml = renderToStaticMarkup(createElement(ContextChipBar, { context }));
  assert.match(chipHtml, /data-slot="context-chip-bar"/);
  assert.match(chipHtml, /城南线路载流量研究/);
  assert.match(chipHtml, /第 2 次运行/);

  const compactEmptyHtml = renderToStaticMarkup(
    createElement(AgentEmpty, {
      compact: true,
      context,
      groups: [
        {
          label: '载流量研究',
          icon: 'calc/ampacity',
          tasks: createElement(TaskStarter, {
            icon: 'calc/ampacity',
            title: '解释当前允许电流',
            result: '按保存运行拆解温升与热阻',
          }),
        },
      ],
    }),
  );
  assert.doesNotMatch(compactEmptyHtml, /aria-label="当前上下文"/);
  assert.match(compactEmptyHtml, /data-slot="button"/);
  assert.match(compactEmptyHtml, /解释当前允许电流/);

  const workspaceOnly = {
    workspaceId: 'workspace-1',
    label: '型号工作区',
    modelLabel: 'YJQ02-64/110 kV',
    runId: 'run-2',
    sequence: 2,
    caseLabel: '直埋单回',
  };
  const workspaceChipHtml = renderToStaticMarkup(
    createElement(ContextChipBar, { context: workspaceOnly }),
  );
  assert.match(workspaceChipHtml, /型号工作区：YJQ02-64\/110 kV/);
  assert.doesNotMatch(workspaceChipHtml, /第 2 次运行|当前研究|直埋单回/);
  const workspaceEmptyHtml = renderToStaticMarkup(
    createElement(AgentEmpty, {
      context: workspaceOnly,
      groups: [],
    }),
  );
  assert.match(workspaceEmptyHtml, /型号工作区/);
  assert.match(workspaceEmptyHtml, /YJQ02-64\/110 kV/);
  assert.doesNotMatch(workspaceEmptyHtml, /第 2 次运行|直埋单回|当前研究/);
});
