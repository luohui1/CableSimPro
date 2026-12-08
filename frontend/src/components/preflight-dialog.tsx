import { ApiError, array, message, optionalRecord, text } from "@/api/client";
import {
  countUniqueEditablePreflightFields,
  isOutsidePreflightScope,
  rawPreflightIssues,
} from "@/lib/study-flow-steps";
import { Dialog } from "./ui/dialog";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import { Disclosure } from "./ui/disclosure";
import { Field, FieldDescription, FieldLabel } from "./ui/field";
import { ErrorState, LoadingState } from "./states";
import type { ReactNode } from "react";
import { AlertTriangleIcon as AlertTriangle, CheckCircle2Icon as CheckCircle2, XCircleIcon as XCircle } from "lucide-react";

function PreflightStatus({ kind, label }: { kind: "success" | "warning" | "error"; label: string }) {
  const StatusIcon = kind === "success" ? CheckCircle2 : kind === "warning" ? AlertTriangle : XCircle;
  return <span className={`preflight-status is-${kind}`}>{StatusIcon ? <StatusIcon aria-hidden="true" size={16} /> : <span aria-hidden="true" className="preflight-status-icon" />}{label}</span>;
}
export function needsScopeConfirmation(data?: Record<string, unknown>) {
  return data?.partial === true || [data?.cases, data?.crosschecks].some(rows =>
    Array.isArray(rows) && rows.some(raw => optionalRecord(raw).status !== "succeeded"));
}
export function PreflightDialog({
  open,
  onOpenChange,
  method,
  loading,
  error,
  data,
  ack,
  onAck,
  running,
  runError,
  disabled,
  onRun,
  onMissing,
  missingLabel = () => "工程输入",
  summary,
  onCheck,
  onRetry,
  caseLabel,
  requireConfirmation = false,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  method: string;
  loading: boolean;
  error?: unknown;
  data?: Record<string, unknown>;
  ack: boolean;
  onAck: (value: boolean) => void;
  running: boolean;
  runError?: unknown;
  disabled: boolean;
  onRun: () => void;
  onMissing: (field: string) => void;
  missingLabel?: (field: string) => string;
  summary?: ReactNode;
  onCheck?: () => void;
  onRetry?: () => void;
  caseLabel?: (id: string, index: number) => string;
  requireConfirmation?: boolean;
}) {
  const cases = data && Array.isArray(data.cases) ? array(data.cases, "预检工况").map(optionalRecord) : [];
  const checks = [...cases, ...(Array.isArray(data?.crosschecks) ? data.crosschecks.map(optionalRecord) : [])];
  const failed = checks.filter(item => item.status !== "succeeded");
  const outOfScope = failed.filter(item => countUniqueEditablePreflightFields([item]) === 0 && rawPreflightIssues(item).every(issue => isOutsidePreflightScope(item, issue)));
  const editableFieldCount = countUniqueEditablePreflightFields(checks);
  const confirm = requireConfirmation || !!onCheck || needsScopeConfirmation(data);
  const retryableError = !(error instanceof ApiError) || error.status >= 500;
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="运行前预检"
      description={method}
      actions={
        <Button
          variant="run"
          loading={running}
          disabled={disabled || (confirm && !ack) || (!onCheck && data?.ready !== true) || loading || !!error}
          onClick={onCheck || onRun}
        >
          {onCheck ? "核对后预检" : "确认并运行"}
        </Button>
      }
    >
      {summary}
      {loading ? (
        <div data-preflight-dialog="true">
          <LoadingState title="正在核对已保存输入" />
        </div>
      ) : error ? (
        <div data-preflight-dialog="true">
          <ErrorState
            title={retryableError ? "方法预检未完成" : "预检失败"}
            description={message(error)}
            action={retryableError
              ? onRetry && <Button onClick={onRetry}>重新检查</Button>
              : <Button variant="outline" onClick={() => onMissing("")}>前往填写</Button>}
          />
        </div>
      ) : (
        <div className="run-checks" data-preflight-dialog="true">
          {data && (data.local_only !== true || failed.length > 0 || data.input_ready === false) && <PreflightStatus kind={failed.length ? (outOfScope.length === failed.length ? "warning" : "error") : data.ready === true ? "success" : "warning"} label={
            failed.length ? (outOfScope.length === failed.length ? `有 ${failed.length} 项超出范围` : `有 ${editableFieldCount || failed.length} 项需要修正`) :
            data.ready === true ? "工况在方法适用范围内" : "当前没有可运行工况"
          } />}
          {cases.some(
            (item) =>
              optionalRecord(item.error).code === "INPUT_INVALID" &&
              !optionalRecord(item.error).field &&
              !optionalRecord(item.error).path &&
              !(Array.isArray(optionalRecord(item.error).issues) &&
                (optionalRecord(item.error).issues as unknown[]).some(issue => text(optionalRecord(issue).path))),
          ) && <FieldDescription>具体缺项位置未提供，请检查输入。</FieldDescription>}
          {checks.map((item, index) => {
            const baseLabel = text(item.name) || text(item.label) || caseLabel?.(text(item.case_id), index) || `工况 ${index + 1}`;
            const caseEditableCount = countUniqueEditablePreflightFields([item]);
            const groupLabel = caseEditableCount > 0 ? `${baseLabel} · 缺 ${caseEditableCount} 项` : baseLabel;
            return (
            <div key={text(item.case_id) || index} className="preflight-case-block">
              <PreflightStatus kind={item.status === "succeeded" ? "success" : outOfScope.includes(item) ? "warning" : "error"} label={groupLabel} />
              {item.status !== "succeeded" && (
                <div className="preflight-issue-list">
                  {rawPreflightIssues(item).map((issue, issueIndex) => {
                      const path = text(issue.path) || text(optionalRecord(item.error).path);
                      const targetLabel = missingLabel(path);
                      return (
                        <div key={issueIndex} className="preflight-issue-row">
                          <div className="preflight-issue-copy">
                            {targetLabel && <span className="preflight-issue-target">{targetLabel}</span>}
                            <p>{text(issue.message) || text(optionalRecord(item.error).message) || '输入不符合当前方法要求'}</p>
                          </div>
                          {!isOutsidePreflightScope(item, issue) && (
                            <Button
                              variant="outline"
                              size="compact"
                              aria-label={targetLabel ? `前往填写 · ${targetLabel}` : "前往填写"}
                              onClick={() => onMissing(path)}
                            >
                              前往填写
                            </Button>
                          )}
                        </div>
                      );
                    })}
                </div>
              )}
            </div>
            );
          })}
          {Array.isArray(data?.method_scopes) && <Disclosure title="查看方法适用范围" forceMount>{
            data.method_scopes.map((scope, index) => (
              <ul key={index}>
                {(Array.isArray(optionalRecord(scope).limitations)
                  ? (optionalRecord(scope).limitations as unknown[])
                  : []
                ).map((value, i) => (
                  <li key={i}>
                    {typeof value === "string" ? value : JSON.stringify(value)}
                  </li>
                ))}
              </ul>
            ))}</Disclosure>}
          {confirm && <Field orientation="horizontal" className="run-ack">
            <Checkbox
              id="preflight-run-ack"
              checked={ack}
              onCheckedChange={(checked) => onAck(checked === true)}
              disabled={(!onCheck && data?.ready !== true) || running || loading}
            />
            <FieldLabel htmlFor="preflight-run-ack">
              {onCheck || requireConfirmation ? "已核对保存输入与采样范围" : data?.ready === true ? "已知悉上述限制，仅运行通过预检的工况" : outOfScope.length === failed.length && failed.length ? "当前方法不覆盖此工况，不能运行" : "请先修正上述问题，再重新预检"}
            </FieldLabel>
          </Field>}
          {!!runError && (
            <ErrorState title="运行未完成" description={message(runError)} />
          )}
        </div>
      )}
    </Dialog>
  );
}
