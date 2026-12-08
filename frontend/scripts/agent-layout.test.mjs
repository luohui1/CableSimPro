import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AGENT_SINGLE_COLUMN_MAX,
  AGENT_THREAD_MAX,
  AGENT_THREE_COLUMN_MIN,
  AGENT_WIDE_MIN,
  agentPaneIsDrawer,
  agentPanePlacement,
  resolveAgentLayout,
} from '../../studio/ui/fusion/layout.ts';

test('Agent 工作区三档宽度边界：单列 / 左栏加检查器抽屉 / 三列 / 加宽档', () => {
  const single = resolveAgentLayout({ width: AGENT_SINGLE_COLUMN_MAX - 1 });
  assert.equal(single.tier, 'compact');
  assert.equal(single.sidebar, 'sheet');
  assert.equal(single.inspector, 'sheet');
  assert.equal(single.sheetFillsWidth, true);
  assert.equal(single.gutter, 12);

  // 800 px：对话列表成为固定列，检查器仍是右侧抽屉。
  const drawers = resolveAgentLayout({ width: AGENT_SINGLE_COLUMN_MAX });
  assert.equal(drawers.tier, 'sheet');
  assert.equal(drawers.sidebar, 'column');
  assert.equal(drawers.sidebarWidth, 208);
  assert.equal(drawers.inspector, 'sheet');
  assert.equal(drawers.inspectorWidth, 320);
  assert.equal(drawers.sheetFillsWidth, false);
  assert.equal(drawers.gutter, 24);

  assert.equal(resolveAgentLayout({ width: AGENT_THREE_COLUMN_MIN - 1 }).tier, 'sheet');
  assert.equal(resolveAgentLayout({ width: AGENT_THREE_COLUMN_MIN - 1 }).inspector, 'sheet');

  // 1240 px：三列启用。
  const three = resolveAgentLayout({ width: AGENT_THREE_COLUMN_MIN });
  assert.equal(three.tier, 'three');
  assert.equal(three.inspector, 'column');
  assert.equal(three.sidebarWidth, 208);
  assert.equal(three.inspectorWidth, 320);

  assert.equal(resolveAgentLayout({ width: AGENT_WIDE_MIN - 1 }).tier, 'three');
  assert.equal(resolveAgentLayout({ width: AGENT_WIDE_MIN - 1 }).sidebarWidth, 208);

  // 1480 px：加宽档。
  const wide = resolveAgentLayout({ width: AGENT_WIDE_MIN });
  assert.equal(wide.tier, 'wide');
  assert.equal(wide.sidebarWidth, 240);
  assert.equal(wide.inspectorWidth, 384);

  // 方案第 2 节的两个目标视口（iframe 实际可用宽度）。
  assert.equal(resolveAgentLayout({ width: 1366 - 64 }).tier, 'three');
  assert.deepEqual(
    [resolveAgentLayout({ width: 1302 }).sidebarWidth, resolveAgentLayout({ width: 1302 }).inspectorWidth],
    [208, 320],
  );
  assert.deepEqual(
    [resolveAgentLayout({ width: 1920 - 280 }).sidebarWidth, resolveAgentLayout({ width: 1920 - 280 }).inspectorWidth],
    [240, 384],
  );

  // 1366 手动展开宿主导航后只剩 800–1239：检查器退回抽屉，对话列表仍是列。
  const expandedNav = resolveAgentLayout({ width: 1366 - 400 });
  assert.equal(expandedNav.tier, 'sheet');
  assert.equal(expandedNav.sidebar, 'column');
  assert.equal(expandedNav.inspector, 'sheet');

  for (const layout of [single, drawers, three, wide]) assert.equal(layout.threadMax, AGENT_THREAD_MAX);
});

test('compact 优先于宽度：工作台窄面板即使外窗很宽也是单列加抽屉', () => {
  const panel = resolveAgentLayout({ width: 1920, compact: true });
  assert.equal(panel.compact, true);
  assert.equal(panel.tier, 'compact');
  assert.equal(panel.sidebar, 'sheet');
  assert.equal(panel.inspector, 'sheet');
  assert.equal(panel.gutter, 12);
  assert.equal(panel.sheetFillsWidth, true);
  assert.equal(panel.sidebarWidth, 0);
  assert.equal(panel.inspectorWidth, 0);

  // 窄面板里的抽屉不重复留列宽：贴边占满可用宽度。
  assert.equal(resolveAgentLayout({ width: 640, compact: true }).sheetFillsWidth, true);
  // 非 compact 的窄框同样退回单列。
  assert.equal(resolveAgentLayout({ width: 640 }).tier, 'compact');
  // 未给宽度时不能编造列宽，按单列处理。
  for (const width of [Number.NaN, Number.POSITIVE_INFINITY, 0, -1]) {
    const layout = resolveAgentLayout({ width });
    assert.equal(layout.tier, 'compact', `width=${width}`);
    assert.equal(layout.width, 0);
    assert.equal(layout.sidebar, 'sheet');
  }
});

test('检查器抽屉回退：只有列宽不足时才是抽屉，且抽屉状态可查询', () => {
  const columnLayout = resolveAgentLayout({ width: AGENT_THREE_COLUMN_MIN });
  assert.equal(agentPanePlacement(columnLayout, 'inspector'), 'column');
  assert.equal(agentPaneIsDrawer(columnLayout, 'inspector'), false);
  assert.equal(agentPaneIsDrawer(columnLayout, 'sidebar'), false);

  const drawerLayout = resolveAgentLayout({ width: AGENT_SINGLE_COLUMN_MAX });
  assert.equal(agentPanePlacement(drawerLayout, 'inspector'), 'sheet');
  assert.equal(agentPaneIsDrawer(drawerLayout, 'inspector'), true);
  assert.equal(agentPaneIsDrawer(drawerLayout, 'sidebar'), false, '800 px 起对话列表是固定列');

  const singleLayout = resolveAgentLayout({ width: AGENT_SINGLE_COLUMN_MAX - 1 });
  assert.equal(agentPaneIsDrawer(singleLayout, 'sidebar'), true);
  assert.equal(agentPaneIsDrawer(singleLayout, 'inspector'), true);

  const wideLayout = resolveAgentLayout({ width: AGENT_WIDE_MIN });
  assert.equal(agentPaneIsDrawer(wideLayout, 'sidebar'), false);
  assert.equal(agentPaneIsDrawer(wideLayout, 'inspector'), false);
});
