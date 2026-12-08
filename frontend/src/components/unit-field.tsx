import { useId, type ComponentProps, type ReactNode, type RefObject } from "react";
import { Icon } from "@/components/icon";
import { SourceBadge, type SourceKind } from "@/components/source-badge";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  InputGroupText,
} from "@/components/ui/input-group";
import { Tooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/cn";
import { isDimensionlessUnit } from "@/lib/format";

export function UnitField({
  label,
  ariaLabel,
  value,
  onChange,
  unit,
  symbol,
  orientation = "vertical",
  description,
  error,
  help,
  source,
  sourceDetail,
  trailingAddon,
  path,
  inputRef,
  className,
  groupClassName,
  id: providedId,
  disabled,
  readOnly,
  required,
  ...inputProps
}: Omit<ComponentProps<typeof InputGroupInput>, "value" | "onChange" | "id"> & {
  label: ReactNode;
  ariaLabel?: string;
  value: string;
  onChange: (value: string) => void;
  unit?: string | null;
  symbol?: ReactNode;
  orientation?: "vertical" | "horizontal" | "responsive";
  description?: ReactNode;
  error?: string;
  help?: ReactNode;
  source?: SourceKind;
  sourceDetail?: string;
  trailingAddon?: ReactNode;
  path?: string;
  inputRef?: RefObject<HTMLInputElement | null>;
  className?: string;
  groupClassName?: string;
  id?: string;
}) {
  const autoId = useId();
  const id = providedId || autoId;
  const shownUnit = unit && !isDimensionlessUnit(unit) ? unit.trim() : "";
  const describedBy =
    [
      error ? `${id}-error` : undefined,
      description ? `${id}-description` : undefined,
    ]
      .filter(Boolean)
      .join(" ") || undefined;

  return (
    <Field
      orientation={orientation}
      data-field-path={path}
      data-invalid={error ? "true" : undefined}
      data-disabled={disabled ? "true" : undefined}
      className={cn("gap-1.5", className)}
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <FieldLabel htmlFor={id}>{label}</FieldLabel>
        {symbol && (
          <span className="font-mono text-ui-caption text-muted-foreground">
            {symbol}
          </span>
        )}
        {source && <SourceBadge kind={source} detail={sourceDetail} />}
        {help && (
          <Tooltip content={help}>
            <Button
              type="button"
              variant="ghost"
              size="compact"
              className="h-5 w-5 rounded-ui-pill p-0 text-muted-foreground"
              aria-label={`${typeof label === "string" ? label : (ariaLabel ?? "参数")}说明`}
            >
              <Icon name="status/info" width={14} height={14} />
            </Button>
          </Tooltip>
        )}
      </div>
      <InputGroup
        data-disabled={disabled ? "true" : undefined}
        className={cn(
          readOnly && "bg-muted border-transparent",
          disabled && "opacity-50",
          groupClassName,
        )}
      >
        <InputGroupInput
          {...inputProps}
          ref={inputRef}
          id={id}
          aria-label={ariaLabel}
          aria-required={required}
          aria-invalid={!!error || undefined}
          aria-describedby={describedBy}
          disabled={disabled}
          readOnly={readOnly}
          required={required}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
        {(shownUnit || trailingAddon) && (
          <InputGroupAddon align="inline-end">
            {shownUnit && <InputGroupText className="unit">{shownUnit}</InputGroupText>}
            {trailingAddon}
          </InputGroupAddon>
        )}
      </InputGroup>
      {description && (
        <FieldDescription id={`${id}-description`}>{description}</FieldDescription>
      )}
      {error && <FieldError id={`${id}-error`}>{error}</FieldError>}
    </Field>
  );
}
