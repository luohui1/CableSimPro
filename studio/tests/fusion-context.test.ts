import assert from 'node:assert/strict';
import { test } from 'node:test';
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
