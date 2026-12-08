import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { cn } from "@/lib/cn";
import { isDimensionlessUnit } from "@/lib/format";
import { SourceBadge, type SourceKind } from "@/components/source-badge";
import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  InputGroupText,
} from "@/components/ui/input-group";
import { Icon } from "@/components/icon";

export function NumberField({
  label,
  value,
  onCommit,
  unit,
  precision = 0,
  min,
  max,
  required = false,
  disabled,
  locked,
  error,
  source,
  dirty: externalDirty,
  draftText,
  onDraftChange,
  minExclusive,
  integer,
  sourceDetail,
  help,
  description,
  path,
  fullPrecision,
  inputRef,
  submitOnEnter = false,
  preserveDraftOnCommit = false,
}: {
  label: string;
  value: number | null;
  onCommit?: (value: number | null) => void;
  unit: string;
  precision?: number;
  min?: number;
  max?: number;
  required?: boolean;
  disabled?: boolean;
  locked?: boolean;
  error?: string;
  source?: SourceKind;
  dirty?: boolean;
  draftText?: string;
  onDraftChange?: (value: string | undefined) => void;
  minExclusive?: boolean;
  integer?: boolean;
  sourceDetail?: string;
  help?: ReactNode;
  description?: ReactNode;
  path?: string;
  fullPrecision?: string;
  inputRef?: RefObject<HTMLInputElement | null>;
  submitOnEnter?: boolean;
  preserveDraftOnCommit?: boolean;
}) {
  const id = useId();
  const fixed =
    value == null || !Number.isFinite(value) ? "" : value.toFixed(precision);
  const text =
    value !== null && value !== 0 && fixed && Number(fixed) === 0
      ? value.toString()
      : fixed;
  const touched = useRef(false);
  const [draft, setDraft] = useState(text);
  const [localError, setLocalError] = useState("");
  useEffect(() => {
    setDraft(text);
    setLocalError("");
    touched.current = false;
  }, [text]);
  useEffect(() => {
    if (onDraftChange) setDraft(draftText ?? text);
  }, [draftText, text]);
  const problem = localError || error;
  const describedBy = [
    problem ? `${id}-error` : undefined,
    description ? `${id}-description` : undefined,
  ].filter(Boolean).join(" ") || undefined;
  const dirty = externalDirty || draft !== text;
  function commit(draft: string) {
    const blank = !draft.trim();
    const number =
      !touched.current &&
      draftText === undefined &&
      draft === text &&
      value !== null
        ? value
        : Number(draft);
    const message =
      blank && required
        ? `请填写${label}`
        : !blank && !Number.isFinite(number)
          ? "请输入有效数值"
          : !blank && integer && !Number.isInteger(number)
            ? "请输入整数"
            : !blank && min !== undefined && minExclusive && number === min
              ? `须大于 ${min} ${unit}`
              : !blank && min !== undefined && number < min
                ? `不得小于 ${min} ${unit}`
                : !blank && max !== undefined && number > max
                  ? `不得大于 ${max} ${unit}`
                  : "";
    setLocalError(message);
    if (!message) {
      onCommit?.(blank ? null : number);
      onDraftChange?.(preserveDraftOnCommit && (blank ? value !== null : number !== value) ? draft : undefined);
    }
  }
  const shownUnit = isDimensionlessUnit(unit) ? "" : unit.trim();
  return (
    <Field
      className="number-field gap-1"
      data-field-path={path}
      data-invalid={problem ? "true" : undefined}
    >
      <div className="number-field-label">
        <FieldLabel htmlFor={id}>{label}</FieldLabel>
        {source && <SourceBadge kind={source} detail={sourceDetail} />}
        {help && (
          <Tooltip content={help}>
            <Button
              type="button"
              variant="ghost"
              size="compact"
              className="number-field-help h-5 w-5 p-0"
              aria-label={`${label}说明`}
            >
              <Icon name="status/info" width={14} height={14} />
            </Button>
          </Tooltip>
        )}
      </div>
      <div className="field-value-line">
        <InputGroup
          className={cn(
            "number-input",
            problem && "has-error",
            dirty && "is-dirty",
            locked && "is-locked",
            disabled && "is-disabled",
          )}
        >
          <InputGroupInput
            ref={inputRef}
            id={id}
            type="text"
            inputMode="decimal"
            value={draft}
            disabled={disabled}
            readOnly={locked}
            aria-required={required}
            aria-invalid={!!problem}
            aria-describedby={describedBy}
            className="h-full px-2 py-0 text-right tabular-nums"
            title={
              fullPrecision ||
              (value === null
                ? "未提供"
                : `完整精度：${value.toString()}${shownUnit ? ` ${shownUnit}` : ""}`)
            }
            onInput={(event) => {
              touched.current = true;
              setDraft(event.currentTarget.value);
              onDraftChange?.(event.currentTarget.value);
              setLocalError("");
            }}
            onChange={() => { /* onInput also covers native input/autofill events. */ }}
            onBlur={(event) => {
              if (!locked && !disabled && (dirty || event.currentTarget.value !== text)) commit(event.currentTarget.value);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !locked) {
                if (!submitOnEnter) event.preventDefault();
                commit(event.currentTarget.value);
              }
              if (event.key === "Escape") {
                setDraft(text);
                onDraftChange?.(undefined);
                setLocalError("");
                touched.current = false;
              }
            }}
          />
          {shownUnit && (
            <InputGroupAddon align="inline-end" className="pr-2">
              <InputGroupText className="unit">{shownUnit}</InputGroupText>
            </InputGroupAddon>
          )}
        </InputGroup>
      </div>
      {description && <FieldDescription id={`${id}-description`}>{description}</FieldDescription>}
      {problem && (
        <FieldError id={`${id}-error`} className="field-error">
          {problem}
        </FieldError>
      )}
    </Field>
  );
}
