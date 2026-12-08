/**
 * 收敛作业与保存运行的关联匹配（纯逻辑，无渲染、无依赖，便于直接单测）。
 *
 * 后端 `continue_from` 会把父作业的 `rows` 原样复制进续作，并把父作业的尝试记入
 * `history_attempts`（backend/kernel/batch_convergence.py:133、:209），所以
 * `rows[].run_id` 既可能是「本作业执行的运行」，也可能是「续作继承的证据」。
 * 两者必须分开：只有前者才说明该运行由这个作业提交执行。
 */

type JobRecord = Record<string, unknown>;

// 与 api/client 的 text / optionalRecord 语义相同；此处不引入任何模块，
// 使本文件可被只加载纯 .ts 的测试直接导入。
const text = (value: unknown): string => (typeof value === 'string' ? value : '');

const optionalRecord = (value: unknown): JobRecord =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as JobRecord) : {};

const records = (value: unknown): JobRecord[] =>
  Array.isArray(value) ? value.map(optionalRecord) : [];

/** 本作业自己提交并执行的运行：来源运行锚点、逐级运行、最终载流量运行与执行回执。 */
export function convergenceJobOwnRunIds(row: JobRecord): Set<string> {
  const ids = new Set<string>();
  const add = (value: unknown) => {
    const id = text(value);
    if (id) ids.add(id);
  };
  add(row.source_run_id);
  add(row.rating_run_id);
  add(row.current_run_id);
  add(optionalRecord(row.pending).run_id);
  add(optionalRecord(row.current_execution).run_id);
  add(optionalRecord(row.current_grid_recheck).source_run_id);
  add(optionalRecord(row.current_grid_recheck).run_id);
  for (const entry of records(row.attempts)) add(entry.run_id);
  for (const key of Object.keys(optionalRecord(row.run_executions))) add(key);
  return ids;
}

/** 续作从父作业继承的观测行与尝试记录：这些运行由父作业执行，本作业只沿用其证据。 */
export function convergenceJobInheritedRunIds(row: JobRecord): Set<string> {
  const own = convergenceJobOwnRunIds(row);
  const ids = new Set<string>();
  const add = (value: unknown) => {
    const id = text(value);
    if (id && !own.has(id)) ids.add(id);
  };
  for (const entry of [
    ...records(row.rows),
    ...records(row.history_attempts),
    ...records(optionalRecord(row.validation_history).rows),
  ]) {
    add(entry.run_id);
  }
  return ids;
}

/** 该作业关联的全部运行：本作业执行的与续作继承的并集。 */
export function convergenceJobRunIds(row: JobRecord): Set<string> {
  return new Set([...convergenceJobOwnRunIds(row), ...convergenceJobInheritedRunIds(row)]);
}

export type ConvergenceJobMatch = {
  /** 本作业自己执行或锚定该运行的作业。 */
  executed: JobRecord[];
  /** 仅凭续作继承的观测行/尝试记录命中的作业；只在没有本作业命中时作为回退。 */
  inherited: JobRecord[];
  /** 用于唯一性判定与选择的候选；优先本作业执行的命中。 */
  candidates: JobRecord[];
  /** 目标唯一时可直接绑定的作业；多个候选时必须由人选定。 */
  job: JobRecord | undefined;
  ambiguous: boolean;
};

/**
 * 仅按所选运行与收敛作业的明确运行 ID 关联匹配，不回退到 `study === sid`；
 * 并区分本作业执行的运行与续作继承的观测行/尝试记录。
 */
export function matchConvergenceJobs(
  items: readonly JobRecord[],
  runId: string,
): ConvergenceJobMatch {
  const target = text(runId);
  const executed: JobRecord[] = [], inherited: JobRecord[] = [];
  if (target) {
    for (const row of items) {
      if (convergenceJobOwnRunIds(row).has(target)) executed.push(row);
      else if (convergenceJobInheritedRunIds(row).has(target)) inherited.push(row);
    }
  }
  // 有本作业执行/锚定的命中时，续作继承的命中不参与唯一性判定，
  // 否则网格运行会被父作业与续作同时认领。
  const candidates = executed.length ? executed : inherited;
  return {
    executed, inherited, candidates,
    job: candidates.length === 1 ? candidates[0] : undefined,
    ambiguous: candidates.length > 1,
  };
}

/** 未选定时只返回唯一匹配。 */
export function matchConvergenceJobForRun(
  items: readonly JobRecord[],
  runId: string,
): JobRecord | undefined {
  return matchConvergenceJobs(items, runId).job;
}

/** 停止/恢复请求的目标作业：请求必须带上作业 ID，未选定作业时不发出请求。 */
export function convergenceJobOperationRequest(
  job: JobRecord | undefined,
  action: 'cancel' | 'resume',
): { job_id: string; path: string } | null {
  const jobId = text(job?.id);
  if (!jobId) return null;
  return { job_id: jobId, path: `/convergence/${encodeURIComponent(jobId)}/${action}` };
}
