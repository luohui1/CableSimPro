import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import ts from 'typescript';
import { createServer } from 'vite';

const frontendRoot = fileURLToPath(new URL('../', import.meta.url));

function isHookCall(node) {
  if (!ts.isCallExpression(node)) return false;
  const callee = node.expression;
  if (ts.isIdentifier(callee)) return /^use[A-Z0-9]/.test(callee.text);
  if (ts.isPropertyAccessExpression(callee)) return /^use[A-Z0-9]/.test(callee.name.text);
  return false;
}

function inspectComponentHooks(source, componentName) {
  const ast = ts.createSourceFile('study-workspace.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let targetFn = null;
  for (const stmt of ast.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === componentName) {
      targetFn = stmt;
      break;
    }
  }
  assert.ok(targetFn?.body, `未找到组件 ${componentName}`);

  const lineOf = pos => ast.getLineAndCharacterOfPosition(pos).line + 1;
  let earliestReturnLine = Infinity;
  const hooks = [];
  const conditionalHooks = [];

  function walk(node, conditionalContext) {
    if (node !== targetFn && (
      ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isClassLike(node)
    )) {
      return;
    }
    if (ts.isReturnStatement(node)) {
      earliestReturnLine = Math.min(earliestReturnLine, lineOf(node.getStart(ast)));
    }
    if (isHookCall(node)) {
      const line = lineOf(node.getStart(ast));
      const expr = node.expression.getText(ast);
      hooks.push({ line, expr });
      if (conditionalContext) conditionalHooks.push({ line, expr, reason: conditionalContext });
    }
    if (ts.isIfStatement(node)) {
      walk(node.expression, conditionalContext);
      walk(node.thenStatement, conditionalContext || 'if-branch');
      if (node.elseStatement) walk(node.elseStatement, conditionalContext || 'else-branch');
      return;
    }
    if (ts.isConditionalExpression(node)) {
      walk(node.condition, conditionalContext);
      walk(node.whenTrue, conditionalContext || 'ternary');
      walk(node.whenFalse, conditionalContext || 'ternary');
      return;
    }
    if (ts.isBinaryExpression(node) && [
      ts.SyntaxKind.AmpersandAmpersandToken,
      ts.SyntaxKind.BarBarToken,
      ts.SyntaxKind.QuestionQuestionToken,
    ].includes(node.operatorToken.kind)) {
      walk(node.left, conditionalContext);
      walk(node.right, conditionalContext || 'short-circuit');
      return;
    }
    if (
      ts.isForStatement(node) ||
      ts.isForOfStatement(node) ||
      ts.isForInStatement(node) ||
      ts.isWhileStatement(node) ||
      ts.isDoStatement(node) ||
      ts.isSwitchStatement(node)
    ) {
      ts.forEachChild(node, child => walk(child, conditionalContext || 'loop-or-switch'));
      return;
    }
    ts.forEachChild(node, child => walk(child, conditionalContext));
  }

  walk(targetFn.body, null);
  const hooksAfterReturn = hooks.filter(hook => hook.line >= earliestReturnLine);
  return { earliestReturnLine, hooks, hooksAfterReturn, conditionalHooks };
}

test('StudyWorkspace 与 StudyEntry 的所有 React Hook 均位于任何条件 return 之前且不在分支内', () => {
  const file = path.join(frontendRoot, 'src/pages/study-workspace.tsx');
  const source = fs.readFileSync(file, 'utf8');

  for (const name of ['StudyWorkspace', 'StudyEntry']) {
    const result = inspectComponentHooks(source, name);
    assert.deepEqual(
      result.conditionalHooks,
      [],
      `${name} 存在位于条件或循环分支内的 Hook: ${JSON.stringify(result.conditionalHooks)}`,
    );
    assert.deepEqual(
      result.hooksAfterReturn,
      [],
      `${name} 存在位于第 ${result.earliestReturnLine} 行提前 return 之后的 Hook: ${JSON.stringify(result.hooksAfterReturn)}`,
    );
  }
});

function installMinimalDom() {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.HTMLIFrameElement = class HTMLIFrameElement {};
  const makeNode = (tag) => ({
    nodeType: 1,
    tagName: String(tag).toUpperCase(),
    style: {},
    dataset: {},
    children: [],
    _text: '',
    get textContent() {
      return this._text + this.children.map(c => (c.nodeType === 3 ? c.nodeValue : c.textContent)).join('');
    },
    set textContent(val) {
      this.children = [];
      this._text = String(val ?? '');
    },
    ownerDocument: null,
    appendChild(child) {
      this._text = '';
      this.children.push(child);
      return child;
    },
    removeChild(child) {
      this.children = this.children.filter(item => item !== child);
      return child;
    },
    insertBefore(child, before) {
      const idx = this.children.indexOf(before);
      if (idx === -1) this.children.push(child);
      else this.children.splice(idx, 0, child);
      return child;
    },
    setAttribute(key, value) {
      this[key] = String(value);
    },
    removeAttribute(key) {
      delete this[key];
    },
    addEventListener() {},
    removeEventListener() {},
  });
  const doc = {
    nodeType: 9,
    defaultView: globalThis,
    activeElement: null,
    documentElement: makeNode('html'),
    createElement(tag) {
      const el = makeNode(tag);
      el.ownerDocument = doc;
      return el;
    },
    createElementNS(_ns, tag) {
      const el = makeNode(tag);
      el.ownerDocument = doc;
      return el;
    },
    createTextNode(value) {
      return { nodeType: 3, nodeValue: String(value), ownerDocument: doc };
    },
    addEventListener() {},
    removeEventListener() {},
  };
  doc.documentElement.ownerDocument = doc;
  globalThis.document = doc;
  globalThis.window = globalThis;
  globalThis.addEventListener = () => {};
  globalThis.removeEventListener = () => {};
  const store = new Map();
  globalThis.localStorage = {
    getItem: key => (store.has(key) ? store.get(key) : null),
    setItem: (key, val) => { store.set(key, String(val)); },
    removeItem: key => { store.delete(key); },
  };
  return doc;
}

function collectText(node) {
  if (!node) return '';
  if (node.nodeType === 3) return node.nodeValue || '';
  return (node._text || '') + (node.children || []).map(collectText).join('');
}

test('StudyWorkspace 在「空态 → 运行中提前返回 → 运行完成有结果 → 参数深链重定向」连续重渲染中 Hook 数量恒定不崩溃', async t => {
  const doc = installMinimalDom();
  const state = {
    params: { sid: 'study-1', module: 'ampacity', tab: 'results' },
    search: { run: '', theme: 'light', workspace: 'ws-1' },
    context: null,
  };

  const stubModules = new Map([
    ['virtual:router', `
      const state = globalThis.__STUDY_WORKSPACE_TEST_STATE__;
      export const studyModuleRoute = {
        useParams: () => state.params,
        useSearch: () => state.search,
        useNavigate: () => () => Promise.resolve(),
      };
      export const studyRootRoute = studyModuleRoute;
    `],
    ['virtual:study-provider', `
      export const useStudy = () => globalThis.__STUDY_WORKSPACE_TEST_STATE__.context;
    `],
    ['virtual:presentation-stubs', `
      import React from 'react';
      export const AppShell = ({ title, customBody, children }) =>
        React.createElement('div', { 'data-shell': customBody ? 'resizable' : 'early' }, title, customBody || children);
      export const Redirect = ({ to, params }) =>
        React.createElement('div', { 'data-redirect': to }, params?.module || '');
      export const Dialog = () => null;
      export const Button = ({ children }) => React.createElement('button', null, children);
      export const IconButton = ({ label }) => React.createElement('button', null, label);
      export const Tabs = ({ children }) => React.createElement('div', null, children);
      export const TabsList = ({ children }) => React.createElement('div', null, children);
      export const TabsTrigger = ({ children }) => React.createElement('button', null, children);
      export const TabsContent = ({ children }) => React.createElement('div', null, children);
      export const RunRecordsDrawer = () => null;
      export const CommandBar = ({ status }) => React.createElement('div', null, status || '');
      export const StudyGeometryProposal = () => null;
      export const StatusMark = ({ label }) => React.createElement('span', null, label);
      export const InformationNotice = ({ title }) => React.createElement('div', null, title);
      export const EmptyState = ({ title }) => React.createElement('div', null, title);
      export const InlineEmpty = ({ title }) => React.createElement('div', null, title);
      export const LoadingState = ({ title }) => React.createElement('div', null, title);
      export const StudyErrorState = ({ description }) => React.createElement('div', null, description);
      export const studyErrorDescription = (value) => String(value || '');
      export const WorkbenchInspector = () => React.createElement('aside', null, 'inspector');
      export const RelationPanel = () => null;
      export const ProjectExplorer = () => React.createElement('nav', null, 'explorer');
      export const singleAnswer = () => true;
      export const AddStudyDialog = () => null;
      export const StudyDrawing = () => React.createElement('div', null, 'drawing');
      export const StudySelection = () => null;
      export const selectedProperties = () => [];
      export const StudyReport = () => null;
      export const Icon = () => null;
      export const Select = () => null;
      export const StudyHeatDetail = () => null;
      export const StudyValidation = () => null;
      export const SavedRunConclusion = () => React.createElement('div', null, 'saved-conclusion');
      export const FemConclusionBar = () => null;
      export const FemSavedComparison = () => null;
      export const CableInputs = () => null;
      export const ConditionsInputs = () => null;
      export const SectionInputs = () => null;
      export const StudyMethodForm = () => React.createElement('div', null, 'method-form');
      export const StudyResults = ({ run, part }) =>
        React.createElement('div', null, run ? 'results-' + part + ':' + run.id : 'results-empty');
      export const SimulationSetup = () => null;
      export const StudyRunControl = () => React.createElement('button', null, '预检并运行');
      export const StudyPhysicsComparison = () => null;
      export const WorkbenchSplitter = () => null;
      export const ResizablePanelGroup = ({ children }) => React.createElement('div', null, children);
      export const ResizablePanel = ({ children }) => React.createElement('div', null, children);
      export const ResizableHandle = () => null;
    `],
  ]);

  const redirectedImports = new Map([
    ['@/router', 'virtual:router'],
    ['@/components/study-provider', 'virtual:study-provider'],
    ['@/components/app-shell', 'virtual:presentation-stubs'],
    ['@/components/redirect', 'virtual:presentation-stubs'],
    ['@/components/ui/button', 'virtual:presentation-stubs'],
    ['@/components/ui/dialog', 'virtual:presentation-stubs'],
    ['@/components/ui/tabs', 'virtual:presentation-stubs'],
    ['@/components/ui/select', 'virtual:presentation-stubs'],
    ['@/components/run-records-drawer', 'virtual:presentation-stubs'],
    ['@/components/command-bar', 'virtual:presentation-stubs'],
    ['@/components/study-geometry-proposal', 'virtual:presentation-stubs'],
    ['@/components/status-mark', 'virtual:presentation-stubs'],
    ['@/components/information-notice', 'virtual:presentation-stubs'],
    ['@/components/states', 'virtual:presentation-stubs'],
    ['@/components/study-error-state', 'virtual:presentation-stubs'],
    ['@/components/workbench-inspector', 'virtual:presentation-stubs'],
    ['@/components/relation-panel', 'virtual:presentation-stubs'],
    ['@/components/project-explorer', 'virtual:presentation-stubs'],
    ['@/components/add-study-dialog', 'virtual:presentation-stubs'],
    ['@/components/study-drawing', 'virtual:presentation-stubs'],
    ['@/components/study-selection', 'virtual:presentation-stubs'],
    ['@/components/study-report', 'virtual:presentation-stubs'],
    ['@/components/icon', 'virtual:presentation-stubs'],
    ['@/components/study-heat-detail', 'virtual:presentation-stubs'],
    ['@/components/study-validation', 'virtual:presentation-stubs'],
    ['@/components/study-saved-conclusion', 'virtual:presentation-stubs'],
    ['@/components/study-fem-conclusion', 'virtual:presentation-stubs'],
    ['@/components/study-inputs', 'virtual:presentation-stubs'],
    ['@/components/study-method-form', 'virtual:presentation-stubs'],
    ['@/components/study-results', 'virtual:presentation-stubs'],
    ['@/components/simulation-setup', 'virtual:presentation-stubs'],
    ['@/components/study-run-control', 'virtual:presentation-stubs'],
    ['@/components/study-physics-comparison', 'virtual:presentation-stubs'],
    ['@/components/workbench-splitter', 'virtual:presentation-stubs'],
  ]);

  globalThis.__STUDY_WORKSPACE_TEST_STATE__ = state;
  const server = await createServer({
    root: frontendRoot,
    server: { middlewareMode: true, watch: null, hmr: false, ws: false },
    logLevel: 'error',
    plugins: [
      {
        name: 'study-workspace-hook-test-stubs',
        enforce: 'pre',
        resolveId(id, importer) {
          const candidate = id.startsWith('.') && importer && !importer.startsWith('\0')
            ? path.resolve(path.dirname(importer), id)
            : id;
          const normalized = candidate.replaceAll('\\', '/').replace(/\.(tsx?|jsx?)$/, '');
          const srcPrefix = path.join(frontendRoot, 'src/').replaceAll('\\', '/');
          const key = normalized.startsWith(srcPrefix)
            ? '@/' + normalized.slice(srcPrefix.length)
            : normalized;
          if (key === '@/components/ui/resizable') return '\0virtual:resizable-with-real-hooks';
          if (redirectedImports.has(key)) return '\0' + redirectedImports.get(key);
          if (stubModules.has(id)) return '\0' + id;
          return null;
        },
        load(id) {
          if (id === 'virtual:resizable-with-real-hooks' || id === '\0virtual:resizable-with-real-hooks') {
            return `
              import React from 'react';
              export { useDefaultLayout, usePanelRef } from 'react-resizable-panels';
              export const safeLayoutStorage = { getItem: () => null, setItem: () => {} };
              export const ResizablePanelGroup = ({ children }) => React.createElement('div', null, children);
              export const ResizablePanel = ({ children }) => React.createElement('div', null, children);
              export const ResizableHandle = () => null;
            `;
          }
          const clean = id.startsWith('\0') ? id.slice(1) : id;
          if (stubModules.has(clean)) return stubModules.get(clean);
          return null;
        },
      },
    ],
  });
  t.after(async () => {
    delete globalThis.__STUDY_WORKSPACE_TEST_STATE__;
    await server.close();
  });

  const { StudyWorkspace } = await server.ssrLoadModule('/src/pages/study-workspace.tsx');
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  queryClient.setQueryData(['methods', 'summary'], []);

  const releaseDigest = 'a'.repeat(64);
  const domain = {
    schema_version: 'cablesim.domain/1',
    name: '直埋回路工程',
    cable_types: [{ id: 'cable-1', cores: [{}], rating: { max_conductor_temperature: { normal: 363.15 } } }],
    sections: [],
    circuits: [],
    load_cases: [],
    materials: [],
  };
  const baseDefinition = {
    title: '载流量研究',
    task: 'rating',
    input_source: 'domain',
    driver: { kind: 'single', cases: [] },
    method: {
      plugin_id: 'cablesim.iec60287',
      capability: 'steady-rating',
      version: '1.2.1',
      release_digest: releaseDigest,
    },
    parameters: {},
  };

  function makeContext({ runs = [], latestRun = undefined, loadingRuns = false } = {}) {
    return {
      study: {
        id: 'study-1',
        workspace: 'ws-1',
        title: '载流量研究',
        task: '稳态载流量',
        revision: 1,
        definition: baseDefinition,
        raw: { id: 'study-1', latest_run: latestRun },
      },
      workspace: { id: 'ws-1', revision: 1, domain },
      domain,
      runs,
      draft: null,
      domainDraft: null,
      moduleInputs: {},
      dirty: false,
      saving: false,
      saveError: null,
      canUndo: false,
      canRedo: false,
      loadingRuns,
      runError: null,
      save: async () => {},
      undo: async () => {},
      redo: async () => {},
      discard: () => {},
      editTitle: () => {},
      refresh: () => {},
      notice: () => {},
    };
  }

  const container = doc.createElement('div');
  const root = createRoot(container);
  t.after(async () => {
    await React.act(async () => { root.unmount(); });
    queryClient.clear();
  });

  const renderPass = async () => {
    await React.act(async () => {
      root.render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(StudyWorkspace),
        ),
      );
    });
    return collectText(container);
  };

  // 1. 空态（尚未运行）
  state.params = { sid: 'study-1', module: 'ampacity', tab: 'results' };
  state.search = { run: '', theme: 'light', workspace: 'ws-1' };
  state.context = makeContext({ runs: [] });
  const emptyHtml = await renderPass();
  assert.match(emptyHtml, /results-empty/, '空态应正常渲染结果工作台');

  // 2. 点击「确认并运行」后切换至新运行 ID，此时运行尚在进行中 -> 命中 savedEntry 提前 return
  const pendingRun = {
    id: 'run-1',
    workspace: 'ws-1',
    study: 'study-1',
    status: 'running',
    integrity: 'pending',
    snapshot: {
      workspace_id: 'ws-1',
      study_id: 'study-1',
      workspace_revision: 1,
      study_revision: 1,
      definition: baseDefinition,
    },
  };
  state.search = { run: 'run-1', theme: 'light', workspace: 'ws-1' };
  state.context = makeContext({ runs: [pendingRun], latestRun: pendingRun });
  const pendingHtml = await renderPass();
  assert.match(pendingHtml, /指定运行尚未完成/, '运行中状态应命中 savedEntry 提前返回且不触发 Hook 数量错误');

  // 3. 运行完成（有运行结果） -> 从提前 return 切回完整三栏可拖拽工作台
  const completedRun = {
    ...pendingRun,
    status: 'succeeded',
    integrity: 'verified',
    freshness: 'current',
    input_digest: 'b'.repeat(64),
    output_digest: 'c'.repeat(64),
    headlines: { ampacity_a: 612 },
    snapshot: {
      ...pendingRun.snapshot,
      module: '',
      workspace_state: {
        study_cable_reference: { id: 'cable-1' },
        domain,
      },
      cases: [{ case_id: 'default', input: domain }],
    },
    output: {
      plugin_id: 'cablesim.iec60287',
      plugin_version: '1.2.1',
      cases: [{ case_id: 'default', status: 'succeeded', artifacts: {} }],
    },
  };
  state.context = makeContext({ runs: [completedRun], latestRun: completedRun });
  const completedHtml = await renderPass();
  assert.match(completedHtml, /results-conclusion:run-1/, '运行完成后应渲染结论条且不崩溃');
  assert.match(completedHtml, /results-details:run-1/, '运行完成后应渲染结果详情且不崩溃');

  // 4. 方法参数旧深链重定向（命中第 3 处提前 return）再切回有运行结果态
  state.params = { sid: 'study-1', module: 'ampacity', tab: 'parameters' };
  const redirectHtml = await renderPass();
  assert.match(redirectHtml, /ampacity/, '参数页深链应安全执行提前 return 重定向');

  state.params = { sid: 'study-1', module: 'ampacity', tab: 'results' };
  const restoredHtml = await renderPass();
  assert.match(restoredHtml, /results-details:run-1/, '从重定向切回结果页应保持稳定');

  // 5. BrandIntro 全窗口开屏：sessionStorage 会话单次播放、≤1.6s、减弱动态 300ms、无卡片弹窗
  const brand = await server.ssrLoadModule('/src/components/brand.tsx');
  assert.ok(brand.INTRO_TOTAL_MS <= 1600, `开屏总时长须 ≤1600ms，实际 ${brand.INTRO_TOTAL_MS}`);
  assert.equal(brand.INTRO_REDUCED_MS, 300, 'prefers-reduced-motion 静态显示时长须为 300ms');

  const sessionMap = new Map();
  const localMap = new Map();
  globalThis.sessionStorage = {
    getItem: key => (sessionMap.has(key) ? sessionMap.get(key) : null),
    setItem: (key, val) => { sessionMap.set(key, String(val)); },
    removeItem: key => { sessionMap.delete(key); },
  };
  globalThis.localStorage = {
    getItem: key => (localMap.has(key) ? localMap.get(key) : null),
    setItem: (key, val) => { localMap.set(key, String(val)); },
    removeItem: key => { localMap.delete(key); },
  };
  globalThis.matchMedia = () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  });
  brand.resetBrandIntroMemory();
  assert.equal(brand.hasSeenBrandIntro(globalThis.sessionStorage), false);

  const introContainer = doc.createElement('div');
  const introRoot = createRoot(introContainer);
  await React.act(async () => {
    introRoot.render(React.createElement(brand.BrandIntro, { theme: 'dark' }));
  });
  const introText = collectText(introContainer);
  assert.match(introText, /CableSimPro/, '开屏应显示居中标题 CableSimPro');
  assert.match(introText, /跳过/, '开屏右下角应提供跳过文字按钮');
  assert.equal(sessionMap.get(brand.INTRO_SEEN_KEY), '1', '开屏应写入 sessionStorage');
  assert.equal(localMap.has(brand.INTRO_SEEN_KEY), false, '开屏不应写入 localStorage');

  await React.act(async () => { introRoot.unmount(); });
  const secondContainer = doc.createElement('div');
  const secondRoot = createRoot(secondContainer);
  await React.act(async () => {
    secondRoot.render(React.createElement(brand.BrandIntro, { theme: 'light' }));
  });
  assert.equal(collectText(secondContainer), '', '同一会话内再次挂载不应重复播放开屏');
  await React.act(async () => { secondRoot.unmount(); });
});
