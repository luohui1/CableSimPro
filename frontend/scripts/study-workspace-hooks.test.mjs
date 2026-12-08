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
  globalThis.Node = {
    DOCUMENT_POSITION_DISCONNECTED: 1,
    DOCUMENT_POSITION_PRECEDING: 2,
    DOCUMENT_POSITION_FOLLOWING: 4,
  };
  globalThis.MutationObserver = class MutationObserver {
    observe() {}
    disconnect() {}
    takeRecords() { return []; }
  };
  const resizeObservers = new Set();
  globalThis.ResizeObserver = class ResizeObserver {
    constructor(callback) {
      this._cb = callback;
      this._targets = new Set();
      resizeObservers.add(this);
    }
    observe(target) { this._targets.add(target); }
    unobserve(target) { this._targets.delete(target); }
    disconnect() { this._targets.clear(); resizeObservers.delete(this); }
  };
  globalThis.__PANEL_GROUP_WIDTH__ = 1300;
  globalThis.__NOTIFY_PANEL_GROUP_RESIZE__ = () => {
    for (const observer of [...resizeObservers]) {
      const entries = [...observer._targets].map(target => ({
        target,
        borderBoxSize: [{ inlineSize: target.offsetWidth, blockSize: target.offsetHeight }],
      }));
      if (entries.length > 0) observer._cb(entries);
    }
  };
  globalThis.getComputedStyle = () => ({
    display: 'flex',
    direction: 'ltr',
    fontSize: '16px',
    zIndex: '0',
    getPropertyValue: () => '0',
  });
  globalThis.matchMedia = () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  });
  const panelWeight = (panel) => {
    const fg = Number.parseFloat(panel.style?.flexGrow);
    if (Number.isFinite(fg)) return fg;
    const fb = Number.parseFloat(panel.style?.flexBasis);
    if (Number.isFinite(fb)) return fb;
    return 1;
  };
  const rootOf = (node) => {
    let cur = node;
    while (cur?.parentNode) cur = cur.parentNode;
    return cur;
  };
  const flattenSubtree = (node, out = []) => {
    out.push(node);
    for (const child of node.children || []) {
      if (child && typeof child === 'object') flattenSubtree(child, out);
    }
    return out;
  };
  const makeNode = (tag) => ({
    nodeType: 1,
    tagName: String(tag).toUpperCase(),
    style: {
      setProperty(k, v) { this[k] = String(v ?? ''); },
      removeProperty(k) { delete this[k]; },
    },
    dataset: {},
    attributes: new Map(),
    listeners: new Map(),
    props: {},
    children: [],
    parentNode: null,
    _text: '',
    get offsetHeight() { return 768; },
    get offsetTop() { return 0; },
    get offsetWidth() {
      const groupWidth = globalThis.__PANEL_GROUP_WIDTH__ ?? 1300;
      if (this.attributes.has('data-group')) return groupWidth;
      if (this.attributes.has('data-panel') && this.parentNode?.attributes?.has('data-group')) {
        const panels = this.parentNode.children.filter(c => c?.attributes?.has('data-panel'));
        const weights = panels.map(panelWeight);
        const total = weights.reduce((sum, w) => sum + w, 0);
        const idx = panels.indexOf(this);
        if (idx === -1) return 0;
        return total > 0 ? (weights[idx] / total) * groupWidth : groupWidth / Math.max(1, panels.length);
      }
      return groupWidth;
    },
    get offsetLeft() {
      if (this.attributes.has('data-panel') && this.parentNode?.attributes?.has('data-group')) {
        const panels = this.parentNode.children.filter(c => c?.attributes?.has('data-panel'));
        const idx = panels.indexOf(this);
        let left = 0;
        for (let i = 0; i < idx; i++) left += panels[i].offsetWidth;
        return left;
      }
      return 0;
    },
    getBoundingClientRect() {
      const left = this.offsetLeft;
      const width = this.offsetWidth;
      return { left, top: 0, width, height: 768, right: left + width, bottom: 768, x: left, y: 0 };
    },
    compareDocumentPosition(other) {
      if (!other || other === this) return 0;
      const root = rootOf(this);
      if (!root || root !== rootOf(other)) return 1;
      const order = flattenSubtree(root);
      const a = order.indexOf(this);
      const b = order.indexOf(other);
      if (a === -1 || b === -1) return 1;
      return a < b ? 4 : 2;
    },
    get textContent() {
      return this._text + this.children.map(c => (c.nodeType === 3 ? c.nodeValue : c.textContent)).join('');
    },
    set textContent(val) {
      this.children = [];
      this._text = String(val ?? '');
    },
    get inert() {
      return this.attributes.has('inert');
    },
    set inert(val) {
      if (val) this.attributes.set('inert', '');
      else this.attributes.delete('inert');
    },
    ownerDocument: null,
    get parentElement() {
      return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
    },
    focus() {
      for (let cur = this; cur; cur = cur.parentElement) {
        if (cur.hasAttribute?.('inert') || cur.inert) return;
      }
      if (this.ownerDocument) this.ownerDocument.activeElement = this;
    },
    matches(selector) {
      const parts = String(selector).split(',').map(s => s.trim()).filter(Boolean);
      return parts.some(part => {
        if (part === '[data-field-path]') return this.attributes.has('data-field-path');
        if (part === '[role="combobox"]') return this.getAttribute('role') === 'combobox';
        if (part === '[tabindex="0"]') return this.getAttribute('tabindex') === '0';
        return this.tagName === part.toUpperCase();
      });
    },
    querySelectorAll(selector) {
      const all = flattenSubtree(this).filter(n => n !== this && n.nodeType === 1);
      if (selector === '[role="dialog"] [data-preflight-dialog="true"]') {
        return all.filter(n => {
          if (n.getAttribute('data-preflight-dialog') !== 'true') return false;
          for (let p = n.parentElement; p; p = p.parentElement) {
            if (p.getAttribute('role') === 'dialog') return true;
          }
          return false;
        });
      }
      return all.filter(n => n.matches(selector));
    },
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    },
    appendChild(child) {
      this._text = '';
      if (child && typeof child === 'object') child.parentNode = this;
      this.children.push(child);
      return child;
    },
    removeChild(child) {
      if (child && typeof child === 'object' && child.parentNode === this) child.parentNode = null;
      this.children = this.children.filter(item => item !== child);
      return child;
    },
    insertBefore(child, before) {
      if (child && typeof child === 'object') child.parentNode = this;
      const idx = this.children.indexOf(before);
      if (idx === -1) this.children.push(child);
      else this.children.splice(idx, 0, child);
      return child;
    },
    setAttribute(key, value) {
      const str = String(value);
      this.attributes.set(key, str);
      if (key === 'data-field-path') this.dataset.fieldPath = str;
      if (key !== 'inert') this[key] = str;
    },
    getAttribute(key) {
      return this.attributes.has(key) ? this.attributes.get(key) : null;
    },
    hasAttribute(key) {
      return this.attributes.has(key);
    },
    removeAttribute(key) {
      this.attributes.delete(key);
      if (key !== 'inert') delete this[key];
    },
    contains(target) {
      if (!target) return false;
      if (target === this) return true;
      return this.children.some(child =>
        typeof child.contains === 'function' ? child.contains(target) : child === target,
      );
    },
    addEventListener(type, fn) {
      const list = this.listeners.get(type) || [];
      list.push(fn);
      this.listeners.set(type, list);
    },
    removeEventListener(type, fn) {
      const list = this.listeners.get(type) || [];
      this.listeners.set(type, list.filter(item => item !== fn));
    },
  });
  const windowListeners = new Map();
  const doc = {
    nodeType: 9,
    defaultView: globalThis,
    activeElement: null,
    body: makeNode('body'),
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
    querySelectorAll(selector) {
      return doc.body.querySelectorAll(selector);
    },
    querySelector(selector) {
      return doc.body.querySelector(selector);
    },
    addEventListener() {},
    removeEventListener() {},
  };
  doc.body.ownerDocument = doc;
  doc.documentElement.ownerDocument = doc;
  globalThis.document = doc;
  globalThis.window = globalThis;
  globalThis.requestAnimationFrame ||= (cb) => setTimeout(() => cb(Date.now()), 0);
  globalThis.cancelAnimationFrame ||= (id) => clearTimeout(id);
  globalThis.addEventListener = (type, fn) => {
    const list = windowListeners.get(type) || [];
    list.push(fn);
    windowListeners.set(type, list);
  };
  globalThis.removeEventListener = (type, fn) => {
    const list = windowListeners.get(type) || [];
    windowListeners.set(type, list.filter(item => item !== fn));
  };
  globalThis.dispatchWindowEvent = (type, event) => {
    for (const fn of [...(windowListeners.get(type) || [])]) {
      fn(event);
    }
  };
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
    navigations: [],
  };

  const stubModules = new Map([
    ['virtual:router', `
      const state = globalThis.__STUDY_WORKSPACE_TEST_STATE__;
      export const studyModuleRoute = {
        useParams: () => state.params,
        useSearch: () => state.search,
        useNavigate: () => (arg) => { state.navigations.push(arg); return Promise.resolve(); },
      };
      export const studyRootRoute = studyModuleRoute;
    `],
    ['virtual:study-provider', `
      export const useStudy = () => globalThis.__STUDY_WORKSPACE_TEST_STATE__.context;
    `],
    ['virtual:presentation-stubs', `
      import React from 'react';
      export const AppShell = ({ title, actions, command, customBody, children }) =>
        React.createElement('div', { 'data-shell': customBody ? 'resizable' : 'early' },
          React.createElement('header', { className: 'topbar' }, title, actions),
          command,
          customBody || children);
      export const Redirect = ({ to, params }) =>
        React.createElement('div', { 'data-redirect': to }, params?.module || '');
      export const Dialog = () => null;
      export const Button = ({ children, variant, size, ...rest }) =>
        React.createElement('button', { type: 'button', ...rest }, children);
      export const IconButton = ({ label, variant, icon, ...rest }) =>
        React.createElement('button', { type: 'button', 'aria-label': label, ...rest }, label);
      export const Tabs = ({ children }) => React.createElement('div', null, children);
      export const TabsList = ({ children }) => React.createElement('div', null, children);
      export const TabsTrigger = ({ children }) => React.createElement('button', { type: 'button' }, children);
      export const TabsContent = ({ children }) => React.createElement('div', null, children);
      export const RunRecordsDrawer = () => null;
      export const CommandBar = ({ status, leading }) => React.createElement('div', null, leading, status || '');
      export const StudyGeometryProposal = () => null;
      export const StatusMark = ({ label }) => React.createElement('span', null, label);
      export const InformationNotice = ({ title }) => React.createElement('div', null, title);
      export const EmptyState = ({ title }) => React.createElement('div', null, title);
      export const InlineEmpty = ({ title }) => React.createElement('div', null, title);
      export const LoadingState = ({ title }) => React.createElement('div', null, title);
      export const StudyErrorState = ({ title, description }) =>
        React.createElement('div', null, [title, description].filter(Boolean).join(' · '));
      export const studyErrorDescription = (value) => String(value || '');
      export const WorkbenchInspector = ({ document: docModel, historical, inputStatus, selection }) => {
        const cable = docModel?.cable_types?.[0];
        const load = docModel?.load_cases?.[0];
        const firstCurrent = load ? Object.values(load.currents || {})[0] : undefined;
        return React.createElement(
          'aside',
          null,
          'inspector',
          selection ? React.createElement('span', { 'data-testid': 'inspector-selection' }, '已选结果') : null,
          React.createElement('button', { type: 'button', 'data-testid': 'inspector-inner-btn' }, '检查器内部项'),
          historical && !docModel && inputStatus === 'loading' ? '检查器:正在读取该工况保存输入' : null,
          historical && !docModel && inputStatus === 'unavailable' ? '检查器:该工况输入未取得' : null,
          cable ? React.createElement('span', { 'data-testid': 'inspector-cable-label' }, String(cable.label || '')) : null,
          firstCurrent !== undefined ? React.createElement('span', { 'data-testid': 'inspector-load-current' }, String(firstCurrent) + ' A') : null,
          cable ? React.createElement('input', { 'data-field-path': '/cable_types/' + cable.id + '/rating/u0' }) : null,
        );
      };
      export const RelationPanel = () => null;
      export const ProjectExplorer = () =>
        React.createElement('nav', null, 'explorer', React.createElement('button', { type: 'button', 'data-testid': 'explorer-inner-btn' }, '工程树内部项'));
      export const useIdleStart = () => false;
      export const useInView = () => [{ current: null }, false];
      export const singleAnswer = () => true;
      export const AddStudyDialog = () => null;
      export const StudyDrawing = ({ document: docModel, annotations }) =>
        React.createElement('div', { 'data-testid': 'study-drawing', 'data-annotations': Object.values(annotations || {}).map(item => item.text).join(',') }, 'drawing:' + String(docModel?.cable_types?.[0]?.label || 'none'));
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
      export const StudyResults = ({ run, part, onSelect }) =>
        React.createElement('div', null,
          run ? 'results-' + part + ':' + run.id : 'results-empty',
          part === 'details' && onSelect
            ? React.createElement('button', {
                type: 'button',
                'data-testid': 'select-input-btn',
                onClick: () => onSelect({ kind: 'cable', index: 0 }),
              }, '选中电缆输入')
            : null);
      export const SimulationSetup = () => null;
      export const StudyRunControl = () => React.createElement('button', null, '预检并运行');
      export const StudyPhysicsComparison = () => null;
      export const StudyCompare = () => React.createElement('div', null, 'compare-stub');
      export const AgentPanel = () => null;
      export const WorkbenchSplitter = () => null;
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
    ['@/components/study-compare', 'virtual:presentation-stubs'],
    ['@/features/agent/agent-panel', 'virtual:presentation-stubs'],
    ['@/components/workbench-splitter', 'virtual:presentation-stubs'],
    ['@/lib/use-deferred-start', 'virtual:presentation-stubs'],
  ]);

  globalThis.__STUDY_WORKSPACE_TEST_STATE__ = state;
  const server = await createServer({
    root: frontendRoot,
    server: { middlewareMode: true, watch: null, hmr: false, ws: false },
    ssr: { noExternal: ['@tanstack/react-router'] },
    logLevel: 'error',
    plugins: [
      {
        name: 'study-workspace-hook-test-stubs',
        enforce: 'pre',
        resolveId(id, importer) {
          if (id.endsWith('?real')) return path.join(frontendRoot, id.slice(1, -5));
          const candidate = id.startsWith('.') && importer && !importer.startsWith('\0')
            ? path.resolve(path.dirname(importer), id)
            : id;
          const normalized = candidate.replaceAll('\\', '/').replace(/\.(tsx?|jsx?)$/, '');
          const srcPrefix = path.join(frontendRoot, 'src/').replaceAll('\\', '/');
          const key = normalized.startsWith(srcPrefix)
            ? '@/' + normalized.slice(srcPrefix.length)
            : normalized;
          if (id === '@tanstack/react-router') return '\0virtual:tanstack-router-shell';
          if (key === '@/components/workbench-sidebar') return '\0virtual:workbench-sidebar-shell';
          if (redirectedImports.has(key)) return '\0' + redirectedImports.get(key);
          if (stubModules.has(id)) return '\0' + id;
          return null;
        },
        load(id) {
          if (id === 'virtual:tanstack-router-shell' || id === '\0virtual:tanstack-router-shell') {
            return `
              import React from 'react';
              export const Link = ({ children, className, ...rest }) => React.createElement('a', { className, href: '/', ...rest }, children);
              export const Outlet = () => React.createElement('main', { 'data-testid': 'shell-outlet' }, '工作区正文');
              export const useNavigate = () => () => Promise.resolve();
              export const useRouterState = ({ select }) => select({ status: 'idle' });
              export const useSearch = () => ({ theme: 'light' });
            `;
          }
          if (id === 'virtual:workbench-sidebar-shell' || id === '\0virtual:workbench-sidebar-shell') {
            return `
              import React from 'react';
              export const WorkbenchSidebar = ({ onCollapse }) =>
                React.createElement('aside', { className: 'workbench-sidebar', 'aria-label': '导航' },
                  React.createElement('button', { type: 'button', 'aria-label': '侧栏切换', 'data-testid': 'sidebar-collapse-btn', onClick: () => onCollapse?.() }, '侧栏'),
                  React.createElement('button', { type: 'button', 'aria-label': '新建', 'data-testid': 'sidebar-new-btn' }, '新建'));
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
  let rootMounted = true;
  t.after(async () => {
    if (rootMounted) {
      rootMounted = false;
      await React.act(async () => { root.unmount(); });
    }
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

  // 辅助 DOM 查询与 Tab 可达性遍历（遵循 HTML inert 规范：跳过任意 [inert] 子树）
  function findAllNodes(node, predicate, results = []) {
    if (!node || node.nodeType !== 1) return results;
    if (predicate(node)) results.push(node);
    for (const child of node.children || []) findAllNodes(child, predicate, results);
    return results;
  }
  function findNode(node, predicate) {
    return findAllNodes(node, predicate)[0] || null;
  }
  function collectTabbableTestIds(node, inheritedInert = false, out = []) {
    if (!node || node.nodeType !== 1) return out;
    const isInert = inheritedInert || node.hasAttribute('inert');
    if (isInert) return out;
    const tag = node.tagName;
    const tabIdx = node.getAttribute('tabindex');
    const focusable = (['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'A'].includes(tag) && !node.hasAttribute('disabled'))
      || (tabIdx !== null && Number(tabIdx) >= 0);
    if (focusable) {
      out.push(node.getAttribute('data-testid') || node.getAttribute('aria-label') || node.textContent.trim());
    }
    for (const child of node.children || []) collectTabbableTestIds(child, isInert, out);
    return out;
  }
  function getReactProps(domNode) {
    const key = Object.keys(domNode).find(k => k.startsWith('__reactProps$'));
    return key ? domNode[key] : null;
  }

  // 5. Item 3：顶栏“工程树”“检查器”按钮 aria-expanded / aria-controls 与折叠面板 inert + Tab 跳过验证
  const explorerPanel = findNode(container, n => n.getAttribute('id') === 'explorer');
  const inspectorPanel = findNode(container, n => n.getAttribute('id') === 'inspector');
  assert.ok(explorerPanel && inspectorPanel, '应渲染 #explorer 与 #inspector 面板容器');
  assert.equal(explorerPanel.hasAttribute('inert'), false, '展开态下 #explorer 不应带 inert');
  assert.equal(inspectorPanel.hasAttribute('inert'), false, '展开态下 #inspector 不应带 inert');

  const explorerToggle = findNode(container, n => n.tagName === 'BUTTON' && n.getAttribute('aria-controls') === 'explorer');
  const inspectorToggle = findNode(container, n => n.tagName === 'BUTTON' && n.getAttribute('aria-controls') === 'inspector');
  assert.ok(explorerToggle, '顶栏工程树按钮应设置 aria-controls="explorer"');
  assert.ok(inspectorToggle, '顶栏检查器按钮应设置 aria-controls="inspector"');
  assert.equal(explorerToggle.getAttribute('aria-expanded'), 'true');
  assert.equal(inspectorToggle.getAttribute('aria-expanded'), 'true');

  const initialTabStops = collectTabbableTestIds(container);
  assert.ok(initialTabStops.includes('explorer-inner-btn'), '展开时 Tab 可进入工程树内部控件');
  assert.ok(initialTabStops.includes('inspector-inner-btn'), '展开时 Tab 可进入检查器内部控件');

  // 键盘收起两栏
  await React.act(async () => {
    getReactProps(explorerToggle).onClick();
    getReactProps(inspectorToggle).onClick();
  });
  assert.equal(explorerToggle.getAttribute('aria-expanded'), 'false', '收起后工程树按钮 aria-expanded 应为 false');
  assert.equal(inspectorToggle.getAttribute('aria-expanded'), 'false', '收起后检查器按钮 aria-expanded 应为 false');
  assert.equal(explorerPanel.hasAttribute('inert'), true, '折叠后 #explorer 应设置 inert');
  assert.equal(inspectorPanel.hasAttribute('inert'), true, '折叠后 #inspector 应设置 inert');

  const collapsedTabStops = collectTabbableTestIds(container);
  assert.equal(collapsedTabStops.includes('explorer-inner-btn'), false, '两栏收起后 Tab 应跳过工程树隐藏内容');
  assert.equal(collapsedTabStops.includes('inspector-inner-btn'), false, '两栏收起后 Tab 应跳过检查器隐藏内容');
  assert.ok(collapsedTabStops.includes('预检并运行'), '两栏收起后命令栏控件仍可由 Tab 访问');
  assert.ok(collapsedTabStops.includes('运行记录'), '两栏收起后中间工作区控件仍可由 Tab 访问');

  // 键盘再次展开两栏
  await React.act(async () => {
    getReactProps(explorerToggle).onClick();
    getReactProps(inspectorToggle).onClick();
  });
  assert.equal(explorerToggle.getAttribute('aria-expanded'), 'true', '重新展开后工程树按钮 aria-expanded 应恢复 true');
  assert.equal(inspectorToggle.getAttribute('aria-expanded'), 'true', '重新展开后检查器按钮 aria-expanded 应恢复 true');
  assert.equal(explorerPanel.hasAttribute('inert'), false, '重新展开后 #explorer 应移除 inert');
  assert.equal(inspectorPanel.hasAttribute('inert'), false, '重新展开后 #inspector 应移除 inert');

  const reopenedTabStops = collectTabbableTestIds(container);
  assert.ok(reopenedTabStops.includes('explorer-inner-btn'), '重新展开后 Tab 可再次进入工程树');
  assert.ok(reopenedTabStops.includes('inspector-inner-btn'), '重新展开后 Tab 可再次进入检查器');

  // 5b. WP3 第四轮回归（阻断 1）：空间不足导致 expand() 未生效时，零宽面板必须保持 aria-expanded="false" 与 inert，不重新进入 Tab 顺序
  // 先在 1300 px 下收起两栏（0 / 100 / 0）
  await React.act(async () => {
    getReactProps(explorerToggle).onClick();
    getReactProps(inspectorToggle).onClick();
  });
  assert.equal(explorerToggle.getAttribute('aria-expanded'), 'false');
  assert.equal(inspectorToggle.getAttribute('aria-expanded'), 'false');
  assert.equal(explorerPanel.hasAttribute('inert'), true);
  assert.equal(inspectorPanel.hasAttribute('inert'), true);

  // 缩窄可用宽度到 880 px（176 + 720 = 896 > 880），此时连工程树按钮请求展开也无法满足最小宽度
  globalThis.__PANEL_GROUP_WIDTH__ = 880;
  await React.act(async () => {
    globalThis.__NOTIFY_PANEL_GROUP_RESIZE__();
  });
  await React.act(async () => {
    getReactProps(explorerToggle).onClick();
  });
  assert.equal(explorerPanel.offsetWidth, 0, '880 px 下工程树展开被约束拒绝，实际宽度仍为 0');
  assert.equal(explorerToggle.getAttribute('aria-expanded'), 'false', '工程树展开未生效时 aria-expanded 须保持 false');
  assert.equal(explorerToggle.getAttribute('aria-label'), '展开工程树');
  assert.equal(explorerPanel.hasAttribute('inert'), true, '工程树展开未生效时须继续保持 inert');
  assert.equal(collectTabbableTestIds(container).includes('explorer-inner-btn'), false, '零宽工程树不得进入 Tab 顺序');

  // 放宽到 1100 px（工程树 176 + 工作区 720 = 896 <= 1100，但再加检查器 240 = 1136 > 1100）：
  // 依次展开工程树（成功）与检查器（空间不足被库拒绝），复现审阅中的精确场景
  globalThis.__PANEL_GROUP_WIDTH__ = 1100;
  await React.act(async () => {
    globalThis.__NOTIFY_PANEL_GROUP_RESIZE__();
  });
  await React.act(async () => {
    getReactProps(explorerToggle).onClick();
  });
  assert.ok(explorerPanel.offsetWidth >= 175, '1100 px 下工程树单独展开应成功');
  assert.equal(explorerToggle.getAttribute('aria-expanded'), 'true');
  assert.equal(explorerPanel.hasAttribute('inert'), false);

  await React.act(async () => {
    getReactProps(inspectorToggle).onClick();
  });
  assert.equal(inspectorPanel.offsetWidth, 0, '1100 px 下工程树已展开时检查器展开被库拒绝，实际宽度仍为 0');
  assert.equal(inspectorToggle.getAttribute('aria-expanded'), 'false', '检查器按钮展开未生效时 aria-expanded 须保持 false');
  assert.equal(inspectorToggle.getAttribute('aria-label'), '展开检查器');
  assert.equal(inspectorPanel.hasAttribute('inert'), true, '检查器按钮展开未生效时须保持 inert');
  const tightTabStops = collectTabbableTestIds(container);
  assert.ok(tightTabStops.includes('explorer-inner-btn'), '已展开的工程树可由 Tab 访问');
  assert.equal(tightTabStops.includes('inspector-inner-btn'), false, '展开失败的零宽检查器不得重新进入 Tab 顺序');

  // 自动展开路径（search.inspector = 'method' / 'agent' 与 inputSelection）在 1100 px 空间不足时同样不得移除 inert
  state.search = { ...state.search, inspector: 'method' };
  await renderPass();
  assert.equal(inspectorPanel.offsetWidth, 0);
  assert.equal(inspectorToggle.getAttribute('aria-expanded'), 'false', '自动展开（inspector=method）未生效时 aria-expanded 须保持 false');
  assert.equal(inspectorPanel.hasAttribute('inert'), true, '自动展开（inspector=method）未生效时须保持 inert');

  state.search = { ...state.search, inspector: 'agent' };
  await renderPass();
  assert.equal(inspectorToggle.getAttribute('aria-expanded'), 'false', '自动展开（inspector=agent）未生效时 aria-expanded 须保持 false');
  assert.equal(inspectorPanel.hasAttribute('inert'), true, '自动展开（inspector=agent）未生效时须保持 inert');

  state.search = { run: 'run-1', theme: 'light', workspace: 'ws-1' };
  await renderPass();
  const selectInputBtn = findNode(container, n => n.getAttribute('data-testid') === 'select-input-btn');
  assert.ok(selectInputBtn, '结果区应渲染触发 inputSelection 的控件');
  await React.act(async () => {
    getReactProps(selectInputBtn).onClick();
  });
  assert.equal(inspectorToggle.getAttribute('aria-expanded'), 'false', '自动展开（inputSelection）未生效时 aria-expanded 须保持 false');
  assert.equal(inspectorPanel.hasAttribute('inert'), true, '自动展开（inputSelection）未生效时须保持 inert');
  assert.equal(collectTabbableTestIds(container).includes('inspector-inner-btn'), false, '自动展开失败后零宽检查器仍被 Tab 跳过');

  // 恢复到 1300 px 后点击检查器按钮即可正常展开
  globalThis.__PANEL_GROUP_WIDTH__ = 1300;
  await React.act(async () => {
    globalThis.__NOTIFY_PANEL_GROUP_RESIZE__();
  });
  await React.act(async () => {
    getReactProps(inspectorToggle).onClick();
  });
  assert.ok(inspectorPanel.offsetWidth >= 239, '恢复 1300 px 后检查器可正常展开');
  assert.equal(inspectorToggle.getAttribute('aria-expanded'), 'true');
  assert.equal(inspectorPanel.hasAttribute('inert'), false);
  rootMounted = false;
  await React.act(async () => { root.unmount(); });

  // 6. Item 2 & 第四轮阻断 2：safeLayoutStorage 对当前格式与旧版 layout 数组共用比例校验（有限、非负、总和 100±0.5、workspace > 0；全零拒绝；0/100/0 保留）
  const { safeLayoutStorage, isValidStoredLayout } = await server.ssrLoadModule('/src/components/ui/resizable.tsx?real');
  const key3Pane = 'react-resizable-panels:cablesim:study-workspace:3pane:explorer:workspace:inspector';
  const key2Pane = 'react-resizable-panels:cablesim:study-workspace:2pane:explorer:workspace';
  const key3PaneLegacy = 'react-resizable-panels:cablesim:study-workspace:3pane';
  assert.equal(isValidStoredLayout({ explorer: Number.NaN, workspace: 100, inspector: 0 }), false);
  assert.equal(isValidStoredLayout({ explorer: Number.POSITIVE_INFINITY, workspace: 100, inspector: 0 }), false);
  for (const bad of [
    '{',
    '',
    'null',
    '123',
    'true',
    '"str"',
    '{}',
    '[]',
    '[17,59,24]',
    '{"explorer":"17"}',
    '{"explorer":null}',
    '{"explorer":0,"workspace":0,"inspector":0}',
    '{"explorer":-10,"workspace":110,"inspector":0}',
    '{"explorer":100,"workspace":0,"inspector":0}',
    '{"explorer":40,"workspace":0,"inspector":60}',
    '{"explorer":40,"inspector":60}',
    '{"explorer":17,"workspace":59,"inspector":23.4}',
    '{"explorer":17,"workspace":59,"inspector":24.6}',
    '{"explorer":10,"workspace":20,"inspector":30}',
  ]) {
    globalThis.localStorage.setItem(key3Pane, bad);
    assert.equal(safeLayoutStorage.getItem(key3Pane), null, `不合法的当前格式布局缓存 ${bad} 应返回 null`);
  }
  for (const badLegacy of [
    '{"explorer,workspace,inspector":{"layout":[0,0,0]}}',
    '{"explorer,workspace,inspector":{"layout":[-10,110,0]}}',
    '{"explorer,workspace,inspector":{"layout":[40,0,60]}}',
    '{"explorer,inspector":{"layout":[40,60]}}',
    '{"explorer,workspace,inspector":{"layout":[17,59,23.4]}}',
    '{"explorer,workspace,inspector":{"layout":[17,59,24.6]}}',
    '{"explorer,workspace,inspector":{"layout":[20,80]}}',
  ]) {
    globalThis.localStorage.setItem(key3PaneLegacy, badLegacy);
    assert.equal(safeLayoutStorage.getItem(key3PaneLegacy), null, `不合法的旧版布局缓存 ${badLegacy} 应返回 null`);
  }
  const validV4 = '{"explorer":20,"workspace":56,"inspector":24}';
  globalThis.localStorage.setItem(key3Pane, validV4);
  assert.equal(safeLayoutStorage.getItem(key3Pane), validV4, '合法 v4 布局对象应原样返回');
  const validRoundedV4 = '{"explorer":17.2,"workspace":58.6,"inspector":24}';
  globalThis.localStorage.setItem(key3Pane, validRoundedV4);
  assert.equal(safeLayoutStorage.getItem(key3Pane), validRoundedV4, '总和在 100±0.5 容差内的合法布局应原样返回');
  const validDualCollapsedV4 = '{"explorer":0,"workspace":100,"inspector":0}';
  globalThis.localStorage.setItem(key3Pane, validDualCollapsedV4);
  assert.equal(safeLayoutStorage.getItem(key3Pane), validDualCollapsedV4, '合法双侧收起 0/100/0 布局应保留');
  const valid2PaneCollapsed = '{"explorer":0,"workspace":100}';
  globalThis.localStorage.setItem(key2Pane, valid2PaneCollapsed);
  assert.equal(safeLayoutStorage.getItem(key2Pane), valid2PaneCollapsed, '两栏模式下工程树收起 0/100 布局应保留');
  const validLegacy = '{"explorer,workspace,inspector":{"layout":[20,56,24]}}';
  globalThis.localStorage.setItem(key3PaneLegacy, validLegacy);
  assert.equal(safeLayoutStorage.getItem(key3PaneLegacy), validLegacy, '合法 v4 兼容旧版布局对象应允许读取迁移');
  const validLegacyDualCollapsed = '{"explorer,workspace,inspector":{"layout":[0,100,0]}}';
  globalThis.localStorage.setItem(key3PaneLegacy, validLegacyDualCollapsed);
  assert.equal(safeLayoutStorage.getItem(key3PaneLegacy), validLegacyDualCollapsed, '旧版合法双侧收起 0/100/0 布局应允许读取迁移');

  // 缓存值为 "{" 或全零 {"explorer":0,"workspace":0,"inspector":0} 时挂载全新 StudyWorkspace 均回退默认布局（两栏展开），不误收起两侧
  for (const invalidRaw of ['{', '{"explorer":0,"workspace":0,"inspector":0}']) {
    globalThis.localStorage.setItem(key3Pane, invalidRaw);
    globalThis.localStorage.setItem(key3PaneLegacy, invalidRaw === '{' ? '{' : '{"explorer,workspace,inspector":{"layout":[0,0,0]}}');
    const corruptLayoutContainer = doc.createElement('div');
    const corruptLayoutRoot = createRoot(corruptLayoutContainer);
    await React.act(async () => {
      corruptLayoutRoot.render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(StudyWorkspace),
        ),
      );
    });
    const groupEl = findNode(corruptLayoutContainer, n => n.getAttribute('id') === 'study-workspace-3pane');
    const expEl = findNode(corruptLayoutContainer, n => n.getAttribute('id') === 'explorer');
    const inspEl = findNode(corruptLayoutContainer, n => n.getAttribute('id') === 'inspector');
    const expBtn = findNode(corruptLayoutContainer, n => n.tagName === 'BUTTON' && n.getAttribute('aria-controls') === 'explorer');
    const inspBtn = findNode(corruptLayoutContainer, n => n.tagName === 'BUTTON' && n.getAttribute('aria-controls') === 'inspector');
    assert.ok(groupEl && expEl && inspEl && expBtn && inspBtn, `缓存为 ${invalidRaw} 时 StudyWorkspace 应正常挂载`);
    assert.ok(expEl.offsetWidth > 0 && inspEl.offsetWidth > 0, `缓存为 ${invalidRaw} 时应回退默认三栏展开布局而非零宽收起`);
    assert.equal(expBtn.getAttribute('aria-expanded'), 'true');
    assert.equal(inspBtn.getAttribute('aria-expanded'), 'true');
    assert.equal(expEl.hasAttribute('inert'), false);
    assert.equal(inspEl.hasAttribute('inert'), false);
    await React.act(async () => { corruptLayoutRoot.unmount(); });
  }

  // 缓存为合法双侧收起 {"explorer":0,"workspace":100,"inspector":0} 时挂载全新 StudyWorkspace 应保留双侧收起状态
  globalThis.localStorage.setItem(key3Pane, validDualCollapsedV4);
  globalThis.localStorage.removeItem(key3PaneLegacy);
  const dualCollapsedContainer = doc.createElement('div');
  const dualCollapsedRoot = createRoot(dualCollapsedContainer);
  await React.act(async () => {
    dualCollapsedRoot.render(
      React.createElement(
        QueryClientProvider,
        { client: queryClient },
        React.createElement(StudyWorkspace),
      ),
    );
  });
  const dcExpEl = findNode(dualCollapsedContainer, n => n.getAttribute('id') === 'explorer');
  const dcInspEl = findNode(dualCollapsedContainer, n => n.getAttribute('id') === 'inspector');
  const dcExpBtn = findNode(dualCollapsedContainer, n => n.tagName === 'BUTTON' && n.getAttribute('aria-controls') === 'explorer');
  const dcInspBtn = findNode(dualCollapsedContainer, n => n.tagName === 'BUTTON' && n.getAttribute('aria-controls') === 'inspector');
  assert.equal(dcExpEl.offsetWidth, 0, '合法 0/100/0 缓存下工程树应保持收起');
  assert.equal(dcInspEl.offsetWidth, 0, '合法 0/100/0 缓存下检查器应保持收起');
  assert.equal(dcExpBtn.getAttribute('aria-expanded'), 'false');
  assert.equal(dcInspBtn.getAttribute('aria-expanded'), 'false');
  assert.equal(dcExpEl.hasAttribute('inert'), true);
  assert.equal(dcInspEl.hasAttribute('inert'), true);
  await React.act(async () => { dualCollapsedRoot.unmount(); });
  globalThis.localStorage.removeItem(key3Pane);
  globalThis.localStorage.removeItem(key2Pane);
  globalThis.localStorage.removeItem(key3PaneLegacy);

  // 7. BrandIntro 全窗口开屏：sessionStorage 会话单次播放、≤1.6s、减弱动态 300ms、焦点离屏即收屏
  const brand = await server.ssrLoadModule('/src/components/brand.tsx');
  const { ShellLayout } = await server.ssrLoadModule('/src/components/shell-layout.tsx');
  assert.ok(brand.INTRO_TOTAL_MS <= 1600, `开屏总时长须 ≤1600ms，实际 ${brand.INTRO_TOTAL_MS}`);
  assert.equal(brand.INTRO_REDUCED_MS, 300, 'prefers-reduced-motion 静态显示时长须为 300ms');

  const sessionMap = new Map();
  const localMap = new Map();
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    writable: true,
    value: {
      getItem: key => (sessionMap.has(key) ? sessionMap.get(key) : null),
      setItem: (key, val) => { sessionMap.set(key, String(val)); },
      removeItem: key => { sessionMap.delete(key); },
    },
  });
  globalThis.localStorage = {
    getItem: key => (localMap.has(key) ? localMap.get(key) : null),
    setItem: (key, val) => { localMap.set(key, String(val)); },
    removeItem: key => { localMap.delete(key); },
  };
  const mediaListeners = new Set();
  let reducedMatches = false;
  globalThis.matchMedia = () => ({
    get matches() { return reducedMatches; },
    addEventListener(_type, fn) { mediaListeners.add(fn); },
    removeEventListener(_type, fn) { mediaListeners.delete(fn); },
  });
  brand.resetBrandIntroMemory();
  assert.equal(brand.hasSeenBrandIntro(), false);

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

  // 8. Item 6：焦点离开开屏遮罩即刻收屏
  sessionMap.clear();
  brand.resetBrandIntroMemory();
  const focusShellContainer = doc.createElement('div');
  const focusShellRoot = createRoot(focusShellContainer);
  await React.act(async () => {
    focusShellRoot.render(
      React.createElement(
        QueryClientProvider,
        { client: queryClient },
        React.createElement(ShellLayout),
      ),
    );
  });
  assert.ok(findNode(focusShellContainer, n => n.getAttribute('aria-label') === '品牌开屏'), '初始挂载应显示品牌开屏');
  const outsideBtn = findNode(focusShellContainer, n => n.getAttribute('data-testid') === 'sidebar-new-btn');
  assert.ok(outsideBtn, '外壳侧栏按钮应存在');
  await React.act(async () => {
    globalThis.dispatchWindowEvent('focusin', { target: outsideBtn });
  });
  assert.equal(
    findNode(focusShellContainer, n => n.getAttribute('aria-label') === '品牌开屏'),
    null,
    '焦点移到遮罩外控件时应立即收起品牌开屏',
  );
  await React.act(async () => { focusShellRoot.unmount(); });

  // 8b. Item 6：开屏计时按首次显示时间算剩余时长（切换 reduced motion 不重新计满时长，守住 ≤1.6s）
  sessionMap.clear();
  brand.resetBrandIntroMemory();
  reducedMatches = false;
  const scheduledTimeouts = [];
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  let fakePerfNow = 10_000;
  const origPerfNow = globalThis.performance.now.bind(globalThis.performance);
  globalThis.performance.now = () => fakePerfNow;
  globalThis.setTimeout = (fn, ms, ...args) => {
    scheduledTimeouts.push(Number(ms));
    return origSetTimeout(fn, Math.min(Number(ms) || 0, 5000), ...args);
  };
  try {
    const timerContainer = doc.createElement('div');
    const timerRoot = createRoot(timerContainer);
    await React.act(async () => {
      timerRoot.render(React.createElement(brand.BrandIntro, { theme: 'dark' }));
    });
    assert.ok(scheduledTimeouts.length >= 1, '首次显示应安排收屏计时器');
    assert.ok(scheduledTimeouts[0] <= 1600, `首次计时应 ≤1600ms，实际 ${scheduledTimeouts[0]}`);
    // 模拟已显示 500ms 后触发 reduced-motion 变化（从 false -> true -> false），剩余时长必须扣减已流逝 500ms
    fakePerfNow = 10_500;
    reducedMatches = true;
    await React.act(async () => {
      for (const listener of [...mediaListeners]) listener();
    });
    assert.equal(
      findNode(timerContainer, n => n.getAttribute('aria-label') === '品牌开屏'),
      null,
      '已显示 500ms 后切换 reduced-motion（300ms 上限已过）应按剩余时长立即收屏而非重开新计时',
    );
    await React.act(async () => { timerRoot.unmount(); });

    // 再验证已显示 200ms 后重算普通模式剩余时长 ≤ 1200ms（总时长守住 1.4s ≤ 1.6s）
    scheduledTimeouts.length = 0;
    sessionMap.clear();
    brand.resetBrandIntroMemory();
    reducedMatches = true;
    fakePerfNow = 20_000;
    const timerContainer2 = doc.createElement('div');
    const timerRoot2 = createRoot(timerContainer2);
    await React.act(async () => {
      timerRoot2.render(React.createElement(brand.BrandIntro, { theme: 'dark' }));
    });
    assert.ok(scheduledTimeouts.at(-1) <= 300, '减弱动态初始计时应 ≤300ms');
    fakePerfNow = 20_200;
    reducedMatches = false;
    await React.act(async () => {
      for (const listener of [...mediaListeners]) listener();
    });
    const remaining = scheduledTimeouts.at(-1);
    assert.ok(remaining <= brand.INTRO_TOTAL_MS - 200 + 5 && 200 + remaining <= 1600, `剩余计时应按首次显示时间扣减且总时长 ≤1600ms，实际剩余 ${remaining}`);
    await React.act(async () => { timerRoot2.unmount(); });
  } finally {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
    globalThis.performance.now = origPerfNow;
    reducedMatches = false;
  }

  // 9. Item 1：window.sessionStorage 属性 getter 本身抛 SecurityError 时应用外壳仍正常渲染、开屏只播一次
  brand.resetBrandIntroMemory();
  let sessionGetterThrows = 0;
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    get() {
      sessionGetterThrows += 1;
      const err = new Error('Failed to read the sessionStorage property from Window: Access is denied');
      err.name = 'SecurityError';
      throw err;
    },
  });

  const secContainer1 = doc.createElement('div');
  const secRoot1 = createRoot(secContainer1);
  await React.act(async () => {
    secRoot1.render(
      React.createElement(
        QueryClientProvider,
        { client: queryClient },
        React.createElement(ShellLayout),
      ),
    );
  });
  assert.ok(sessionGetterThrows >= 1, '应实际触发抛 SecurityError 的 sessionStorage getter');
  assert.match(collectText(secContainer1), /工作区正文/, 'sessionStorage getter 抛 SecurityError 时应用外壳仍应正常渲染');
  assert.ok(
    findNode(secContainer1, n => n.getAttribute('aria-label') === '品牌开屏'),
    'sessionStorage getter 抛错时首次进入应正常播放一次开屏',
  );
  await React.act(async () => { secRoot1.unmount(); });

  const secContainer2 = doc.createElement('div');
  const secRoot2 = createRoot(secContainer2);
  await React.act(async () => {
    secRoot2.render(
      React.createElement(
        QueryClientProvider,
        { client: queryClient },
        React.createElement(ShellLayout),
      ),
    );
  });
  assert.match(collectText(secContainer2), /工作区正文/, '再次挂载时应用外壳仍正常渲染');
  assert.equal(
    findNode(secContainer2, n => n.getAttribute('aria-label') === '品牌开屏'),
    null,
    'sessionStorage getter 抛 SecurityError 时应回退到模块内 sessionSeen，开屏只播一次',
  );
  await React.act(async () => { secRoot2.unmount(); });

  // 10. Item 4：侧栏“新建”触发按钮带稳定 aria-label="新建"（折叠态隐藏文字后仍具稳定可访问名）
  const sidebarSource = fs.readFileSync(path.join(frontendRoot, 'src/components/workbench-sidebar.tsx'), 'utf8');
  assert.match(
    sidebarSource,
    /className="sidebar-new"[^>]*aria-label="新建"|aria-label="新建"[^>]*className="sidebar-new"/,
    'WorkbenchSidebar 的“新建”触发按钮必须设置稳定的 aria-label="新建"',
  );

  // 11. WP3 第四轮建议（shell-layout.tsx:57）：localStorage 写入失败时，本次挂载期间记住用户手动切换，仅在尚无手动选择时跟随断点
  let sidebarWriteFailures = 0;
  let compactViewportMatches = true;
  globalThis.innerWidth = 1280;
  const compactMediaListeners = new Set();
  globalThis.matchMedia = (query) => {
    if (String(query).includes('max-width')) {
      return {
        get matches() { return compactViewportMatches; },
        addEventListener(_type, fn) { compactMediaListeners.add(fn); },
        removeEventListener(_type, fn) { compactMediaListeners.delete(fn); },
      };
    }
    return {
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    };
  };
  globalThis.localStorage = {
    getItem: () => null,
    setItem: () => {
      sidebarWriteFailures += 1;
      const err = new Error('QuotaExceededError');
      err.name = 'QuotaExceededError';
      throw err;
    },
    removeItem: () => {},
  };

  const manualShellContainer = doc.createElement('div');
  const manualShellRoot = createRoot(manualShellContainer);
  await React.act(async () => {
    manualShellRoot.render(
      React.createElement(
        QueryClientProvider,
        { client: queryClient },
        React.createElement(ShellLayout),
      ),
    );
  });
  const shellRootEl = findNode(manualShellContainer, n => String(n.getAttribute('class') || '').includes('shell-workbench'));
  assert.ok(shellRootEl, '应渲染 .shell-workbench 外壳容器');
  assert.equal(shellRootEl.hasAttribute('data-collapsed'), true, '1280 px 初次挂载无存储偏好时应默认折叠侧栏');

  // 尚无手动选择时：放大到 1600 px 与缩回 1280 px 均跟随断点
  globalThis.innerWidth = 1600;
  compactViewportMatches = false;
  await React.act(async () => {
    for (const fn of [...compactMediaListeners]) fn();
    globalThis.dispatchWindowEvent('resize', {});
  });
  assert.equal(shellRootEl.hasAttribute('data-collapsed'), false, '尚无手动选择时放大到 ≥1440 px 应跟随断点自动展开');

  globalThis.innerWidth = 1280;
  compactViewportMatches = true;
  await React.act(async () => {
    for (const fn of [...compactMediaListeners]) fn();
    globalThis.dispatchWindowEvent('resize', {});
  });
  assert.equal(shellRootEl.hasAttribute('data-collapsed'), true, '尚无手动选择时缩回 <1440 px 应跟随断点自动折叠');

  // 用户在 1280 px 下手动展开侧栏，此时 localStorage.setItem 抛错失败（readStored 仍返回 null）
  const sidebarCollapseBtn = findNode(manualShellContainer, n => n.getAttribute('data-testid') === 'sidebar-collapse-btn');
  assert.ok(sidebarCollapseBtn, '应渲染侧栏切换触发按钮');
  await React.act(async () => {
    getReactProps(sidebarCollapseBtn).onClick();
  });
  assert.ok(sidebarWriteFailures >= 1, '手动切换侧栏应尝试写入 localStorage 并命中抛错分支');
  assert.equal(shellRootEl.hasAttribute('data-collapsed'), false, '手动切换后侧栏应立即展开');

  // 随后触发多次 resize 与断点监听回调：本次挂载已记录手动切换，不得按 <1440 px 断点重置回折叠态
  await React.act(async () => {
    globalThis.dispatchWindowEvent('resize', {});
    for (const fn of [...compactMediaListeners]) fn();
  });
  assert.equal(shellRootEl.hasAttribute('data-collapsed'), false, '存储写入失败后触发 resize 不得重置用户刚手动展开的侧栏状态');
  await React.act(async () => { manualShellRoot.unmount(); });

  // 7. WP5 阻断 6 & 5：未配置方法对比不借用其他模块运行、交付完成须核验 sources 命中 activeRun.runId、交付页点击方法参数缺项跳回计算模块检查器
  const wp5Store = new Map();
  globalThis.localStorage = {
    getItem: key => (wp5Store.has(key) ? wp5Store.get(key) : null),
    setItem: (key, val) => { wp5Store.set(key, String(val)); },
    removeItem: key => { wp5Store.delete(key); },
  };
  globalThis.localStorage.removeItem(key3Pane);
  globalThis.localStorage.removeItem(key3PaneLegacy);
  globalThis.localStorage.removeItem(key2Pane);
  globalThis.__PANEL_GROUP_WIDTH__ = 1366;

  const wp5Container = doc.createElement('div');
  doc.body.appendChild(wp5Container);
  const wp5Root = createRoot(wp5Container);
  const renderWp5Pass = async (workspaceKey) => {
    await React.act(async () => {
      wp5Root.render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(StudyWorkspace, { key: workspaceKey }),
        ),
      );
    });
    return collectText(wp5Container);
  };

  // 7a. 未配置 method-compare 时，即使研究在 ampacity 有 completedRun，顶栏与步骤条“计算”均保持未运行/待运行，绝不借用其他模块运行显示“已计算”
  state.params = { sid: 'study-1', module: 'method-compare', tab: 'inputs' };
  state.search = { run: '', theme: 'light', workspace: 'ws-1' };
  state.context = makeContext({ runs: [completedRun], latestRun: completedRun });
  await renderWp5Pass();
  const compareCalcStep = findNode(wp5Container, n => n.getAttribute('data-step') === 'calculation');
  assert.ok(compareCalcStep, 'method-compare 应渲染流程步骤条“计算”项');
  assert.match(collectText(compareCalcStep), /待运行/, '未配置 method-compare 时步骤条“计算”不得借用其他运行显示已计算');
  assert.doesNotMatch(collectText(compareCalcStep), /已计算/);

  // 7b. 交付页仅凭非空 search.delivery 不能标为“已生成”；只有已加载交付记录 sources 命中当前 activeRun.runId 才标为“已生成”
  state.params = { sid: 'study-1', module: 'report', tab: 'preview' };
  state.search = { run: '', delivery: 'unverified-delivery-999', theme: 'light', workspace: 'ws-1' };
  queryClient.setQueryData(['deliveries', 'ws-1'], [
    { id: 'other-book', sources: [{ run_id: 'other-run-id' }] },
  ]);
  await renderWp5Pass();
  let deliveryStepNode = findNode(wp5Container, n => n.getAttribute('data-step') === 'delivery');
  assert.ok(deliveryStepNode, 'report 页应渲染流程步骤条“交付”项');
  assert.match(collectText(deliveryStepNode), /可出书/, '未经 sources 核验的 search.delivery 不得标为已生成');
  assert.doesNotMatch(collectText(deliveryStepNode), /已生成/);

  queryClient.setQueryData(['deliveries', 'ws-1'], [
    { id: 'verified-book', sources: [{ run_id: 'run-1' }] },
  ]);
  await renderWp5Pass();
  deliveryStepNode = findNode(wp5Container, n => n.getAttribute('data-step') === 'delivery');
  assert.match(collectText(deliveryStepNode), /已生成/, '已加载且 sources 命中 activeRun.runId 的交付记录应标为已生成');

  // 7c. 在交付页（无检查器）点击方法参数缺项时，须跳回产生该缺项的计算模块（ampacity）并打开 method 检查器，不能停留在 report
  state.navigations.length = 0;
  state.params = { sid: 'study-1', module: 'report', tab: 'preview' };
  state.search = { run: '', delivery: '', theme: 'light', workspace: 'ws-1' };
  state.context = makeContext({ runs: [] });
  const contractKey = ['input-contract', baseDefinition.method.plugin_id, baseDefinition.method.capability, baseDefinition.method.release_digest];
  queryClient.setQueryData(contractKey, {
    parameter_schema: {
      type: 'object',
      required: ['electromagnetic_options'],
      properties: {
        electromagnetic_options: {
          type: 'object',
          title: '电磁求解选项',
          required: ['frequency_hz'],
          properties: { frequency_hz: { type: 'number', title: '频率' } },
        },
      },
    },
  });
  queryClient.setQueryData(['study-flow-preflight', 'ws-1', 'study-1', 1, 1, ''], {
    ready: false,
    input_ready: false,
    local_only: true,
    cases: [
      {
        case_id: 'case-0',
        status: 'failed',
        error: {
          code: 'INPUT_INVALID',
          issues: [{ path: '/parameters/electromagnetic_options', message: '未填写' }],
        },
      },
    ],
  });
  queryClient.setQueryData(['deliveries', 'ws-1'], []);
  await renderWp5Pass();
  const locateMissingBtn = findNode(
    wp5Container,
    n => n.tagName === 'BUTTON' && collectText(n).includes('前往填写（缺 1 项）'),
  );
  assert.ok(locateMissingBtn, '交付页存在方法参数缺项时步骤条应显示“前往填写（缺 1 项）”');
  await React.act(async () => {
    getReactProps(locateMissingBtn).onClick();
  });
  assert.ok(state.navigations.length >= 1, '点击“前往填写”应触发路由跳转');
  const navTarget = state.navigations.at(-1);
  assert.equal(navTarget.params?.module, 'ampacity', '在交付页点击方法参数缺项必须跳转到计算模块而非停留 report');
  assert.equal(navTarget.params?.tab, 'results');
  assert.equal(navTarget.search?.inspector, 'method');

  // 7d. 预检缺项聚焦：从无检查器的交付页点击型号缺项时进入实际输入模块 cable/layers，展开 #inspector 移除 inert 并聚焦目标字段；方法参数缺项在 3pane inspector: 0 缓存下也展开移除 inert
  state.navigations.length = 0;
  globalThis.localStorage.setItem(
    key3Pane,
    JSON.stringify({ explorer: 17, workspace: 83, inspector: 0 }),
  );
  doc.activeElement = null;
  state.params = { sid: 'study-1', module: 'report', tab: 'preview' };
  state.search = { run: '', delivery: '', theme: 'light', workspace: 'ws-1' };
  state.context = makeContext({ runs: [] });
  queryClient.setQueryData(['study-flow-preflight', 'ws-1', 'study-1', 1, 1, ''], {
    ready: false,
    input_ready: false,
    local_only: true,
    cases: [
      {
        case_id: 'case-0',
        status: 'failed',
        error: {
          code: 'INPUT_INVALID',
          issues: [{ path: '/cable_types/cable-1/rating/u0', message: '相电压未填写' }],
        },
      },
    ],
  });
  await renderWp5Pass();
  assert.equal(
    findNode(wp5Container, n => n.getAttribute('id') === 'inspector'),
    null,
    '交付页为双栏布局，此时尚无 #inspector 面板',
  );
  const reportMissingBtn = findNode(
    wp5Container,
    n => n.tagName === 'BUTTON' && collectText(n).includes('前往填写（缺 1 项）'),
  );
  assert.ok(reportMissingBtn, '交付页应显示型号缺项的“前往填写（缺 1 项）”按钮');
  await React.act(async () => {
    getReactProps(reportMissingBtn).onClick();
  });
  const cableNav = state.navigations.at(-1);
  assert.ok(cableNav, '点击型号缺项应触发跨页导航');
  assert.equal(cableNav.params?.module, 'cable', '型号缺项应进入实际承载字段的 cable 输入模块，避免落入只读运行快照');
  assert.equal(cableNav.params?.tab, 'layers');
  assert.equal(cableNav.search?.inspector, 'input', '型号缺项使用 input 检查器页签');

  // 模拟路由器提交跳转：挂载目标输入页并展开输入检查器
  state.params = cableNav.params;
  state.search = { ...state.search, ...cableNav.search };
  await renderWp5Pass();

  const mountedInspector = findNode(wp5Container, n => n.getAttribute('id') === 'inspector');
  assert.ok(mountedInspector, '跳转到目标输入页后应挂载 #inspector 面板');
  assert.equal(
    mountedInspector.hasAttribute('inert'),
    false,
    '目标页挂载后必须展开并移除 inert 属性',
  );
  assert.ok(
    mountedInspector.offsetWidth > 0,
    '目标页检查器面板应为正宽度',
  );
  assert.ok(doc.activeElement, '展开移除 inert 后应将键盘焦点送到目标输入控件');
  assert.equal(
    doc.activeElement.getAttribute('data-field-path'),
    '/cable_types/cable-1/rating/u0',
    '焦点必须准确落到 #inspector 内的目标型号额定电压字段',
  );

  // 同步验证 3pane 保存 inspector: 0 折叠缓存时，方法参数缺项跳转后临时展开移除 inert
  state.params = { sid: 'study-1', module: 'ampacity', tab: 'results' };
  state.search = { run: '', delivery: '', theme: 'light', workspace: 'ws-1', inspector: 'method' };
  await renderWp5Pass();
  const methodInspector = findNode(wp5Container, n => n.getAttribute('id') === 'inspector');
  assert.ok(methodInspector, '方法参数页应挂载 3pane #inspector 面板');
  assert.equal(methodInspector.hasAttribute('inert'), false, '方法参数临时展开时必须移除 inert');
  assert.ok(methodInspector.offsetWidth > 0, '方法参数临时展开后检查器应为正宽度');

  // 7e. 预审 2 阻断 2：查看多工况历史运行时，右侧属性栏与模型视图共同使用已核验的工况输入，未取得时显示明确不可用状态，绝不回退基础模型
  const baseHistDomain = structuredClone(domain);
  baseHistDomain.cable_types[0].label = 'YJL02 1×185（基础模型）';
  baseHistDomain.load_cases = [{ id: 'load-1', currents: { 'circuit-1': 300 } }];

  const caseBHistDomain = structuredClone(domain);
  caseBHistDomain.cable_types[0].label = 'YJL02 1×400（工况B）';
  caseBHistDomain.load_cases = [{ id: 'load-1', currents: { 'circuit-1': 620 } }];

  const histRun1 = {
    id: 'run-hist-multi',
    workspace: 'ws-1',
    study: 'study-1',
    sequence: 1,
    status: 'succeeded',
    integrity: 'verified',
    freshness: 'historical',
    input_digest: 'd'.repeat(64),
    snapshot: {
      module: '',
      definition: baseDefinition,
      workspace_state: { domain: baseHistDomain },
      cases: [
        {
          case_id: 'case-a',
          input_ref: {
            url: '/api/workspaces/ws-1/studies/study-1/runs/run-hist-multi/cases/case-a/input',
            sha256: '1'.repeat(64),
          },
        },
        {
          case_id: 'case-b',
          input_ref: {
            url: '/api/workspaces/ws-1/studies/study-1/runs/run-hist-multi/cases/case-b/input',
            sha256: '2'.repeat(64),
          },
        },
      ],
    },
    output: {
      cases: [
        { case_id: 'case-a', status: 'succeeded', results: [] },
        { case_id: 'case-b', status: 'succeeded', results: [] },
      ],
    },
  };
  const latestRun2 = {
    ...completedRun,
    id: 'run-latest-2',
    sequence: 2,
  };

  // 先模拟工况 B 输入尚未取得（无缓存且无浏览器 origin 发起请求 -> status: unavailable）
  state.params = { sid: 'study-1', module: 'ampacity', tab: 'results' };
  state.search = { run: 'run-hist-multi', case: 'case-b', view: 'section', theme: 'light', workspace: 'ws-1' };
  state.context = makeContext({ runs: [histRun1, latestRun2], latestRun: latestRun2 });
  const unhydratedText = await renderWp5Pass();
  assert.match(unhydratedText, /检查器:该工况输入未取得/, '历史属性栏在工况输入未取得时必须显示不可用状态');
  assert.match(unhydratedText, /该工况输入未取得/, '历史模型视图与快照摘要均应显示不可用提示');
  assert.doesNotMatch(unhydratedText, /1×185/, '任何历史视图均不得回退显示基础模型 1×185');

  // 写入已核验的工况 B 输入后，历史快照摘要、右侧属性栏和模型画布统一显示工况 B 的 1×400 与 620 A
  queryClient.setQueryData(['drawing-saved-input', 'run-hist-multi', 'case-b'], {
    ...histRun1,
    snapshot: {
      ...histRun1.snapshot,
      cases: [
        histRun1.snapshot.cases[0],
        { ...histRun1.snapshot.cases[1], input: caseBHistDomain },
      ],
    },
  });
  const hydratedText = await renderWp5Pass();
  const inspectorCableNode = findNode(wp5Container, n => n.getAttribute('data-testid') === 'inspector-cable-label');
  const inspectorLoadNode = findNode(wp5Container, n => n.getAttribute('data-testid') === 'inspector-load-current');
  const drawingNode = findNode(wp5Container, n => n.getAttribute('data-testid') === 'study-drawing');
  assert.equal(collectText(inspectorCableNode), 'YJL02 1×400（工况B）', '历史属性栏应展示工况 B 的核验型号');
  assert.equal(collectText(inspectorLoadNode), '620 A', '历史属性栏应展示工况 B 的核验负荷');
  assert.equal(collectText(drawingNode), 'drawing:YJL02 1×400（工况B）', '历史模型画布应展示工况 B 的核验模型');
  assert.doesNotMatch(hydratedText, /1×185/, '加载工况 B 后全页不得残留基础模型 1×185');

  const trialRun = {
    ...completedRun,
    snapshot: { ...completedRun.snapshot, cases: [
      { case_id: 'case-a', input: baseHistDomain },
      { case_id: 'case-b', input: caseBHistDomain },
    ] },
    output: { cases: [
      { case_id: 'case-a', status: 'succeeded', artifacts: { 'x-cablesim.temperature-field': { source: { binding: 'iec-trace' } } },
        results: [{ key: 'conductor_temperature', entity: 'cable/a', case: 'operating', status: 'available', value: 343.15 }] },
      { case_id: 'case-b', status: 'succeeded',
        results: [{ key: 'conductor_temperature', entity: 'cable/a', case: 'operating', status: 'available', value: 353.15 }] },
    ] },
  };
  await t.test('试用 5：当前载流量运行的截面与标注随工况更新，缺场显示对应状态', async () => {
    state.context = makeContext({ runs: [trialRun], latestRun: trialRun });
    state.search = { run: '', case: 'case-a', view: 'section', theme: 'light', workspace: 'ws-1' };
    await renderWp5Pass();
    const drawing = () => findNode(wp5Container, n => n.getAttribute('data-testid') === 'study-drawing');
    assert.match(collectText(drawing()), /基础模型/);
    assert.equal(drawing().getAttribute('data-annotations'), '70.0 °C');
    state.search = { ...state.search, case: 'case-b' };
    await renderWp5Pass();
    assert.match(collectText(drawing()), /工况B/);
    assert.equal(drawing().getAttribute('data-annotations'), '80.0 °C');
    state.search = { ...state.search, view: 'field' };
    assert.match(await renderWp5Pass(), /该工况没有温度场/);
    assert.equal(drawing(), null);
  });

  await t.test('试用 7：切换工况或更换最新运行时清空属性栏选择', async () => {
    state.search = { ...state.search, case: 'case-a', view: 'section' };
    await renderWp5Pass();
    const selectResult = async () => {
      const button = findNode(wp5Container, n => n.getAttribute('data-testid') === 'select-input-btn');
      await React.act(async () => { getReactProps(button).onClick(); });
      assert.ok(findNode(wp5Container, n => n.getAttribute('data-testid') === 'inspector-selection'));
    };
    await selectResult();
    state.search = { ...state.search, case: 'case-b' };
    assert.doesNotMatch(await renderWp5Pass(), /已选结果/);
    await selectResult();
    const nextRun = { ...trialRun, id: 'next-run', sequence: 2 };
    state.context = makeContext({ runs: [trialRun, nextRun], latestRun: nextRun });
    assert.doesNotMatch(await renderWp5Pass(), /已选结果/);
  });

  await t.test('结果检查器偏好：缓存 inspector: 0 不阻断手动展开与宽屏断点，临时展开两方向都不落偏好', async () => {
    const inspectorOverrideKey = 'cablesim:study-result-inspector';
    const prevInnerWidth = globalThis.innerWidth;
    const prevInnerHeight = globalThis.innerHeight;
    const inspectorNode = () => findNode(wp5Container, n => n.getAttribute('id') === 'inspector');
    const inspectorButton = () => findNode(wp5Container, n => n.tagName === 'BUTTON' && n.getAttribute('aria-controls') === 'inspector');
    const clickInspector = async () => {
      const button = inspectorButton();
      assert.ok(button, '结果页应提供检查器收起/展开按钮');
      await React.act(async () => { getReactProps(button).onClick(); });
    };
    let mount = 0;
    const renderResultPage = async (search) => {
      state.params = { sid: 'study-1', module: 'ampacity', tab: 'results' };
      state.search = { run: 'run-1', theme: 'light', workspace: 'ws-1', ...search };
      state.context = makeContext({ runs: [completedRun], latestRun: completedRun });
      await renderWp5Pass(++mount);
    };
    try {
      // 缓存为零 + 手动展开偏好：偏好优先于布局缓存，面板必须真正展开且不 inert。
      globalThis.innerWidth = 1366;
      globalThis.localStorage.setItem(key3Pane, JSON.stringify({ explorer: 17, workspace: 83, inspector: 0 }));
      globalThis.localStorage.setItem(inspectorOverrideKey, 'expanded');
      await renderResultPage({});
      const expandedInspector = inspectorNode();
      assert.ok(expandedInspector, '结果页应挂载 #inspector');
      assert.ok(expandedInspector.offsetWidth > 0, '缓存 inspector: 0 + 手动展开偏好时检查器必须展开');
      assert.equal(expandedInspector.hasAttribute('inert'), false, '展开后不得保留 inert');
      assert.equal(inspectorButton().getAttribute('aria-expanded'), 'true');

      // 缓存为零 + 窄屏无偏好：合法的缓存收起状态保留（不被偏好逻辑反向展开）。
      globalThis.localStorage.removeItem(inspectorOverrideKey);
      globalThis.localStorage.setItem(key3Pane, JSON.stringify({ explorer: 17, workspace: 83, inspector: 0 }));
      globalThis.innerWidth = 1366;
      await renderResultPage({});
      const narrowInspector = inspectorNode();
      assert.equal(narrowInspector.offsetWidth, 0, '缓存 inspector: 0 + 1366 无偏好时保留缓存收起状态');
      assert.equal(narrowInspector.hasAttribute('inert'), true);
      assert.equal(inspectorButton().getAttribute('aria-expanded'), 'false');

      // 缓存为零 + 宽屏无偏好：按 1600px 断点展开（缓存不再压过断点判定）。
      globalThis.localStorage.setItem(key3Pane, JSON.stringify({ explorer: 17, workspace: 83, inspector: 0 }));
      globalThis.innerWidth = 1920;
      await renderResultPage({});
      const wideInspector = inspectorNode();
      assert.ok(wideInspector.offsetWidth > 0, '缓存 inspector: 0 + 1920 宽屏无偏好时检查器应按断点展开');
      assert.equal(wideInspector.hasAttribute('inert'), false);
      assert.equal(inspectorButton().getAttribute('aria-expanded'), 'true');

      // 临时展开（方法面板）期间点“展开/收起”两个方向都只改临时忽略状态，不写 localStorage 偏好。
      globalThis.localStorage.removeItem(inspectorOverrideKey);
      globalThis.innerWidth = 1366;
      await renderResultPage({ inspector: 'method' });
      assert.ok(inspectorNode().offsetWidth > 0, '方法面板临时展开时检查器应展开');
      await clickInspector();
      assert.equal(inspectorNode().offsetWidth, 0, '临时展开期间点收起应真正收起');
      assert.equal(inspectorButton().getAttribute('aria-expanded'), 'false');
      assert.equal(
        globalThis.localStorage.getItem(inspectorOverrideKey),
        null,
        '临时展开期间收起不得写入手动偏好',
      );
      await clickInspector();
      assert.ok(inspectorNode().offsetWidth > 0, '临时展开期间再次点展开应重新展开');
      assert.equal(inspectorButton().getAttribute('aria-expanded'), 'true');
      assert.equal(
        globalThis.localStorage.getItem(inspectorOverrideKey),
        null,
        '临时展开期间展开也不得写入手动偏好',
      );
    } finally {
      globalThis.localStorage.removeItem(inspectorOverrideKey);
      globalThis.localStorage.removeItem(key3Pane);
      if (prevInnerWidth === undefined) delete globalThis.innerWidth;
      else globalThis.innerWidth = prevInnerWidth;
      if (prevInnerHeight === undefined) delete globalThis.innerHeight;
      else globalThis.innerHeight = prevInnerHeight;
    }
  });

  doc.body.removeChild(wp5Container);
  await React.act(async () => { wp5Root.unmount(); });
});
