import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatContextRunLabel,
  hostContextFromMessage,
  hostContextFromSearch,
  toFusionChatContext,
} from '../../studio/ui/fusion/open.ts';

const HOST_MESSAGE = { source: 'cablesim-agent', type: 'active-run' };

test('上下文按真实对象类型解析：工程、型号设计与研究各自成项，未给出时不猜', () => {
  const study = hostContextFromSearch('?workspace=w1&study=s1&objectKind=study&objectTitle=直埋载流量研究&run=r1&case=c1&historical=1');
  assert.equal(study.workspaceId, 'w1');
  assert.equal(study.studyId, 's1');
  assert.equal(study.objectKind, 'study');
  assert.equal(study.objectTitle, '直埋载流量研究');
  assert.equal(study.runId, 'r1');
  assert.equal(study.caseId, 'c1');
  assert.equal(study.isHistorical, true);

  const project = hostContextFromSearch('?workspace=w2&objectKind=project&objectTitle=某电缆厂工程');
  assert.equal(project.objectKind, 'project');
  assert.equal(project.objectTitle, '某电缆厂工程');
  assert.equal(project.studyId, undefined);

  const type = hostContextFromSearch('?workspace=w3&objectKind=type&objectTitle=YJV22-8.7/15 kV 3×240');
  assert.equal(type.objectKind, 'type');
  assert.equal(type.objectTitle, 'YJV22-8.7/15 kV 3×240');

  // 未绑定的入口：没有任何对象，就不给对象类型。
  const unbound = hostContextFromSearch('');
  assert.equal(unbound.workspaceId, undefined);
  assert.equal(unbound.studyId, undefined);
  assert.equal(unbound.objectKind, undefined);
  assert.equal(unbound.objectTitle, undefined);
  assert.equal(unbound.isHistorical, false, '缺省不是历史');

  // 只有 workspace 时仍是未核对类型，不能因为少了 study 就当成型号工作区。
  const workspaceOnly = hostContextFromSearch('?workspace=w4');
  assert.equal(workspaceOnly.workspaceId, 'w4');
  assert.equal(workspaceOnly.objectKind, undefined);

  // 未知类型不被当作已知类型接收。
  assert.equal(hostContextFromSearch('?workspace=w5&objectKind=unknown').objectKind, undefined);
});

test('宿主消息补齐对象类型与名称，未声明的字段沿用上一个上下文', () => {
  const previous = hostContextFromSearch('?workspace=w1&study=s1&objectKind=study&objectTitle=原研究&label=原上下文');
  const next = hostContextFromMessage(previous, {
    ...HOST_MESSAGE,
    workspaceId: 'w1',
    studyId: 's1',
    objectKind: 'study',
    objectTitle: '改后的研究名',
    activeRun: { module: 'ampacity', runId: 'r9', sequence: 3, isHistorical: false },
  });
  assert.equal(next?.objectKind, 'study');
  assert.equal(next?.objectTitle, '改后的研究名');
  assert.equal(next?.runId, 'r9');
  assert.equal(next?.module, 'ampacity');
  assert.equal(next?.sequence, 3);
  assert.equal(next?.isHistorical, false);

  // 消息没给类型/名称时保留上一个上下文，而不是清空。
  const kept = hostContextFromMessage(previous, { ...HOST_MESSAGE, workspaceId: 'w1', studyId: 's1' });
  assert.equal(kept?.objectKind, 'study');
  assert.equal(kept?.objectTitle, '原研究');

  // 类型/名称与绑定一样是粘性的：消息没给、或给的不是字符串时沿用上一个上下文，不强制转换。
  const coerced = hostContextFromMessage(previous, { ...HOST_MESSAGE, objectKind: 7, objectTitle: { name: 'x' } });
  assert.equal(coerced?.objectKind, 'study');
  assert.equal(coerced?.objectTitle, '原研究');

  // 是字符串但不在闭集里：丢弃，既不透传也不沿用上一个（对象类型只认三种）。
  const outside = hostContextFromMessage(previous, { ...HOST_MESSAGE, objectKind: 'cable' });
  assert.equal(outside?.objectKind, undefined);
  assert.equal(outside?.objectTitle, '原研究', '名称不受类型取值影响');

  // 上一个上下文也没有类型时，不会凭空编造一个。
  const stillUnbound = hostContextFromMessage(hostContextFromSearch('?workspace=w1'), { ...HOST_MESSAGE, objectKind: 7 });
  assert.equal(stillUnbound?.objectKind, undefined);
  assert.equal(stillUnbound?.objectTitle, undefined);

  // 不是本应用的 active-run 消息不参与。
  assert.equal(hostContextFromMessage(previous, { ...HOST_MESSAGE, type: 'theme' }), undefined);
  assert.equal(hostContextFromMessage(previous, { source: 'another-app', type: 'active-run' }), undefined);
  assert.equal(hostContextFromMessage(previous, null), undefined);
});

test('边车按原回合绑定对象类型和标签，不传运行的展示状态', () => {
  const context = hostContextFromSearch('?workspace=w1&study=s1&objectKind=study&objectTitle=直埋研究&context=标签&run=r1&case=c1&historical=1');
  const payload = toFusionChatContext(context);
  assert.ok(payload);
  assert.deepEqual(payload, { workspace_id: 'w1', study_id: 's1', objectKind: 'study', label: '标签', run_id: 'r1', case_id: 'c1' });
  assert.deepEqual(Object.keys(payload).sort(), ['case_id', 'label', 'objectKind', 'run_id', 'study_id', 'workspace_id']);

  // 工程上下文带有明确的对象类型。
  assert.deepEqual(toFusionChatContext(hostContextFromSearch('?workspace=w2&objectKind=project&objectTitle=工程')), { workspace_id: 'w2', objectKind: 'project', label: '工程' });
  // 没有工程就没有绑定。
  assert.equal(toFusionChatContext(hostContextFromSearch('?objectKind=type&objectTitle=X')), undefined);
  assert.equal(toFusionChatContext(hostContextFromSearch('')), undefined);
});

test('运行标签：只有真实序号才写“第几次运行”，历史与缺序号如实标明', () => {
  assert.equal(formatContextRunLabel({ runId: 'r1', sequence: 3, isHistorical: false }), '第 3 次运行');
  assert.equal(formatContextRunLabel({ runId: 'r1', sequence: 3, isHistorical: true }), '第 3 次运行（历史）');
  // 有运行但没有序号：说明序号没提供，不编造一个。
  assert.equal(formatContextRunLabel({ runId: 'r1' }), '运行序号未提供');
  assert.equal(formatContextRunLabel({ runId: 'r1', sequence: 0 }), '运行序号未提供', '序号 0 不是一次真实运行');
  assert.equal(formatContextRunLabel({}), '尚无保存运行');
  assert.equal(formatContextRunLabel(), '尚无保存运行');
});
