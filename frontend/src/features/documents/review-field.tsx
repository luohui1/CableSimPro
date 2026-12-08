import { useEffect, useRef, useState } from "react";
import { printedValue } from './evidence';
import type { Candidate, Decision } from "@/api/documents";
import { displayName, displayUnit, displayText } from "@/lib/display-names";
import { Button } from "@/components/ui/button";
import { Disclosure } from "@/components/ui/disclosure";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";

export function ReviewField({
  candidate,
  busy,
  readOnly,
  saved,
  operator,
  onOperator,
  onSave,
  command,
}: {
  candidate: Candidate;
  busy: boolean;
  readOnly: boolean;
  saved?: Record<string, unknown>;
  operator: string;
  onOperator: (value: string) => void;
  onSave: (decision: Decision) => void;
  command?: { action: 'accept' | 'reject'; id: number };
}) {
  const [action, setAction] = useState<Decision["action"]>("accept"),
    [value, setValue] = useState(printedValue(candidate)),
    [unit, setUnit] = useState(candidate.raw_unit),
    [reason, setReason] = useState("");
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (!command || busy || readOnly) return;
    setAction(command.action);
    const reviewer = form.current?.elements.namedItem('reviewer') as HTMLInputElement | null;
    const note = form.current?.elements.namedItem('reason') as HTMLTextAreaElement | null;
    if (!operator.trim() || !reviewer?.reportValidity()) { reviewer?.focus(); return; }
    if (!reason.trim() || !note?.reportValidity()) { note?.focus(); return; }
    // The command carries the decision explicitly; it must not read radio state
    // from an earlier render while React is processing the shortcut.
    onSave({candidate_id:candidate.id,action:command.action,reason:reason.trim()});
  }, [command?.id]);
  function reset() {
    setAction("accept");
    setValue(printedValue(candidate));
    setUnit(candidate.raw_unit);
    setReason("");
  }
  return (
    <form
      ref={form}
      className="document-review-field"
      aria-label="逐项核对"
      onSubmit={(event) => {
        event.preventDefault();
        onSave({
          candidate_id: candidate.id,
          action,
          reason: reason.trim(),
          ...(action === "modify"
            ? { value: Number(value), unit: unit as Decision["unit"] }
            : {}),
        });
      }}
      onKeyDown={(event) => {
        if (
          event.key === "Escape" ||
          ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z")
        ) {
          event.preventDefault();
          reset();
        }
        if (
          (event.ctrlKey || event.metaKey) &&
          event.key.toLowerCase() === "s"
        ) {
          event.preventDefault();
          if (!busy && !readOnly) event.currentTarget.requestSubmit();
        }
      }}
    >
      <h2>{displayName(candidate.field)}</h2>
      <dl className="document-evidence">
        <dt>原始值</dt>
        <dd>
          {printedValue(candidate)} {displayUnit(candidate.raw_unit)}
        </dd>
        <dt>国际单位值</dt>
        <dd>
          <span title={String(candidate.value_si)}>{Number(candidate.value_si.toPrecision(10)).toString()}</span> {displayUnit(candidate.unit_si)}
        </dd>
        <dt>数值语义</dt>
        <dd>
          {candidate.basis === "manufacturer_limit"
            ? "厂家最大值"
            : "厂家公开值"}
        </dd>
        <dt>原文数值</dt>
        <dd>{candidate.quote}</dd>
        <dt>表头原文</dt>
        <dd>{candidate.header_quote || "未提供表头引用"}</dd>
        <dt>证据位置</dt>
        <dd>
          第 {candidate.page} 页 ·{" "}
          {candidate.evidence_source === "ocr"
            ? "识别证据范围"
            : "原件单元格／字形"}
          <Disclosure title="坐标与摘要">
            <p>PDF 点坐标：{candidate.bbox_pt.join("，")}</p>
            <p className="digest">
              {candidate.evidence_sha256 || "使用原件摘要"}
            </p>
          </Disclosure>
        </dd>
        <dt>提取方式</dt>
        <dd>
          {candidate.extraction_origin === "llm" ? "模型补充" : "规则提取"}
        </dd>
      </dl>
      {!!candidate.ambiguities.length && (
        <ul className="field-error">
          {candidate.ambiguities.map((item, index) => (
            <li key={index}>{displayText(item)}</li>
          ))}
        </ul>
      )}
      {saved && (
        <FieldDescription>
          已保存核对：
          {saved.action === "accept"
            ? "接受"
            : saved.action === "modify"
              ? "修改"
              : "拒绝"}{" "}
          · {String(saved.reviewer || "")}
        </FieldDescription>
      )}
      <fieldset disabled={busy || readOnly}>
        <legend>核对决定</legend>
        <div className="document-decisions" data-request-path="/decisions/0/action" tabIndex={-1}>
          <input type="hidden" name="decision" value={action} />
          <ToggleGroup
            type="single"
            value={action}
            aria-label="核对决定"
            disabled={busy || readOnly}
            onValueChange={(next) => {
              if (next) setAction(next as Decision["action"]);
            }}
          >
            {(
              [
                ["accept", "接受"],
                ["modify", "修改"],
                ["reject", "拒绝"],
              ] as const
            ).map(([key, label]) => (
              <ToggleGroupItem key={key} value={key}>
                {label}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </div>
        {action === "modify" && (
          <div className="document-form-grid">
            <Field>
              <FieldLabel htmlFor="review-modify-value">修订值</FieldLabel>
              <Input
                id="review-modify-value"
                name="value"
                data-request-path="/decisions/0/value"
                type="number"
                min="0.000000000001"
                step="any"
                required
                value={value}
                onChange={(event) => setValue(event.target.value)}
              />
            </Field>
            <div data-request-path="/decisions/0/unit">
              <Select
                label="修订单位"
                value={unit}
                disabled={busy || readOnly}
                onChange={setUnit}
                options={[
                  "mm",
                  "cm",
                  "m",
                  "ohm/km",
                  "ohm/m",
                  "kg/km",
                  "kg/m",
                  "kg/100m",
                ].map((item) => ({
                  value: item,
                  label: displayUnit(item),
                  group: "可选工程单位",
                }))}
              />
            </div>
          </div>
        )}
        <Field>
          <FieldLabel htmlFor="review-operator">核对人</FieldLabel>
          <Input
            id="review-operator"
            name="reviewer"
            data-request-path="/reviewer"
            value={operator}
            onChange={(event) => onOperator(event.target.value)}
            required
            maxLength={100}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="review-reason">核对理由</FieldLabel>
          <Textarea
            id="review-reason"
            name="reason"
            data-request-path="/decisions/0/reason"
            aria-label="核对理由"
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            required
            maxLength={500}
            rows={2}
          />
        </Field>
        <Button type="submit" loading={busy}>
          保存此项核对
        </Button>
      </fieldset>
    </form>
  );
}
