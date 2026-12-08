import * as Primitive from "@radix-ui/react-select";
import { useId, useState, type ComponentProps, type ReactNode, type KeyboardEvent } from "react";
import { Icon } from "@/components/icon";
import { displayText } from "@/lib/display-names";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip } from "@/components/ui/tooltip";

type Option = { value: string; label: string; description?: string; disabled?: boolean; group?: string; tooltip?: string };

function optionGroups(options: Option[]) {
  const groups: { label?: string; options: Option[] }[] = [];
  for (const option of options) {
    const previous = groups[groups.length - 1];
    if (previous && previous.label === option.group) previous.options.push(option);
    else groups.push({ label: option.group, options: [option] });
  }
  return groups;
}

function OptionTitle({ option }: { option: Option }) {
  const label = displayText(option.label);
  return option.tooltip
    ? <Tooltip content={option.tooltip}><span title={option.tooltip}>{label}</span></Tooltip>
    : <span title={label}>{label}</span>;
}

function SearchOptionItem({
  id,
  itemIndex,
  option,
  isSelected,
  isHighlighted,
  onHighlight,
  onChoose,
}: {
  id: string;
  itemIndex: number;
  option: Option;
  isSelected: boolean;
  isHighlighted: boolean;
  onHighlight: () => void;
  onChoose: () => void;
}) {
  return (
    <Button
      id={`${id}-option-${itemIndex}`}
      type="button"
      variant="ghost"
      role="option"
      aria-selected={isSelected}
      disabled={option.disabled}
      data-highlighted={isHighlighted || undefined}
      className="select-search-option"
      onMouseEnter={onHighlight}
      onClick={onChoose}
    >
      <span className="select-item-copy">
        <OptionTitle option={option} />
        {option.description && <span className="select-item-description">{displayText(option.description)}</span>}
      </span>
      {isSelected && <Icon name="action/check" aria-hidden="true" />}
    </Button>
  );
}

function LabeledSelect({
  label,
  title,
  value,
  onChange,
  options,
  disabled,
  loading,
  error,
  path,
  description,
  contentClassName,
  searchable,
  onOpenChange,
  side,
  sideOffset = 4,
  position = "popper",
  avoidCollisions = true,
  collisionPadding = 12,
  maxContentHeight,
  trailingAction,
  placeholder = "请选择",
  hideLabel = false,
}: {
  label: string;
  title?: string;
  value?: string;
  onChange: (value: string) => void;
  options: Option[];
  disabled?: boolean;
  loading?: boolean;
  error?: string;
  path?: string;
  description?: ReactNode;
  contentClassName?: string;
  searchable?: boolean;
  onOpenChange?: (open: boolean) => void;
  side?: "top" | "right" | "bottom" | "left";
  sideOffset?: number;
  position?: ComponentProps<typeof Primitive.Content>["position"];
  avoidCollisions?: boolean;
  collisionPadding?: ComponentProps<typeof Primitive.Content>["collisionPadding"];
  maxContentHeight?: "compact" | "roomy" | "available";
  trailingAction?: ReactNode;
  placeholder?: string;
  hideLabel?: boolean;
}) {
  const id = useId();
  const emptyChoice = id + "-empty";
  const hasEmptyChoice = options.some((option) => option.value === "");
  const useSearch = searchable ?? options.length > 8;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const fieldError = error || (!loading && value !== undefined && value !== "" && !options.some(option => option.value === value)
    ? "已保存的选项不在当前可选范围内，请核对后重新选择。" : undefined);
  const describedBy = [
    description ? `${id}-description` : undefined,
    fieldError ? `${id}-error` : undefined,
  ].filter(Boolean).join(" ") || undefined;
  const visibleOptions = useSearch
    ? options.filter(option => `${displayText(option.label)} ${displayText(option.description || "")}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()))
    : options;
  const visibleGroups = optionGroups(visibleOptions);
  const contentHeightClass = maxContentHeight ? `select-content-height-${maxContentHeight}` : "";
  const searchContentHeightClass = maxContentHeight ? `select-search-content-height-${maxContentHeight}` : "";
  const selected = options.find(option => option.value === value);
  const enabledIndices = visibleOptions.flatMap((option, index) => option.disabled ? [] : [index]);
  const choose = (option: Option) => {
    if (option.disabled || disabled || loading) return;
    onChange(option.value);
    setOpen(false);
    setQuery("");
  };
  const moveActive = (offset: number) => {
    if (!enabledIndices.length) return;
    const current = enabledIndices.indexOf(activeIndex);
    const next = current < 0
      ? offset > 0 ? 0 : enabledIndices.length - 1
      : (current + offset + enabledIndices.length) % enabledIndices.length;
    setActiveIndex(enabledIndices[next]);
    requestAnimationFrame(() => document.getElementById(`${id}-option-${enabledIndices[next]}`)?.scrollIntoView({ block: "nearest" }));
  };
  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      moveActive(1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      moveActive(-1);
    } else if (event.key === "Enter") {
      event.preventDefault();
      const option = visibleOptions[activeIndex];
      if (option) choose(option);
    }
  };
  return (
    <Field className="select-field gap-1" data-field-path={path} data-invalid={fieldError ? "true" : undefined}>
      <FieldLabel htmlFor={id} className={hideLabel ? "sr-only" : undefined} title={label.length > 8 ? label : undefined}>{label}</FieldLabel>
      <div className="select-control-row">
        {useSearch ? (
          <Popover
            open={open}
            onOpenChange={next => {
              setOpen(next);
              onOpenChange?.(next);
              if (next) {
                setQuery("");
                const currentIndex = options.findIndex(option => option.value === value && !option.disabled);
                setActiveIndex(currentIndex >= 0 ? currentIndex : options.findIndex(option => !option.disabled));
              } else {
                setQuery("");
              }
            }}
          >
            <PopoverTrigger asChild>
              <Button
                id={id}
                title={title || selected?.tooltip || selected?.label}
                type="button"
                variant="outline"
                role="combobox"
                aria-label={hideLabel ? label : undefined}
                aria-haspopup="listbox"
                aria-expanded={open}
                aria-controls={`${id}-listbox`}
                aria-invalid={!!fieldError}
                aria-describedby={describedBy}
                aria-busy={loading || undefined}
                disabled={disabled || loading || options.length === 0}
                data-state={open ? "open" : "closed"}
                className="select-trigger"
              >
                <span className={selected ? "" : "text-muted-foreground"}>{displayText(selected?.label ?? "") || (loading ? "加载中" : placeholder)}</span>
                <Icon name="action/chevron-down" data-select-arrow />
              </Button>
            </PopoverTrigger>
            <PopoverContent
              align="start"
              side={side || "bottom"}
              sideOffset={sideOffset}
              avoidCollisions={avoidCollisions}
              collisionPadding={collisionPadding}
              className={`select-search-content ${searchContentHeightClass} ${contentClassName || ""}`}
              onOpenAutoFocus={event => {
                event.preventDefault();
                requestAnimationFrame(() => {
                  if (onOpenChange && side === "bottom") {
                    document.getElementById(id)?.scrollIntoView({ block: "start", inline: "nearest" });
                  }
                  document.querySelector<HTMLInputElement>(`#${CSS.escape(id)}-search`)?.focus({ preventScroll: true });
                });
              }}
            >
              <Input
                id={`${id}-search`}
                type="search"
                aria-label={`搜索${label}`}
                aria-invalid={!!fieldError}
                aria-describedby={describedBy}
                placeholder={`搜索${label}`}
                value={query}
                onChange={event => {
                  const next = event.target.value;
                  setQuery(next);
                  const first = optionGroups(options.filter(option =>
                    `${displayText(option.label)} ${displayText(option.description || "")}`.toLocaleLowerCase().includes(next.trim().toLocaleLowerCase()),
                  )).flatMap(group => group.options).findIndex(option => !option.disabled);
                  setActiveIndex(first);
                }}
                onKeyDown={handleSearchKeyDown}
              />
              <div id={`${id}-listbox`} role="listbox" aria-activedescendant={activeIndex >= 0 ? `${id}-option-${activeIndex}` : undefined} className="select-search-list">
                {visibleOptions.length ? visibleGroups.map((group, groupIndex) => {
                  const offset = visibleGroups.slice(0, groupIndex).reduce((sum, item) => sum + item.options.length, 0);
                  return group.label ? (
                    <div key={`${group.label}-${groupIndex}`} role="group" aria-label={group.label} className="select-search-group">
                      <div className="select-search-label">{displayText(group.label)}</div>
                      {group.options.map((option, index) => {
                        const itemIndex = offset + index;
                        return (
                          <SearchOptionItem
                            key={option.value}
                            id={id}
                            itemIndex={itemIndex}
                            option={option}
                            isSelected={option.value === value}
                            isHighlighted={activeIndex === itemIndex}
                            onHighlight={() => setActiveIndex(itemIndex)}
                            onChoose={() => choose(option)}
                          />
                        );
                      })}
                    </div>
                  ) : group.options.map((option, index) => {
                    const itemIndex = offset + index;
                    return (
                      <SearchOptionItem
                        key={option.value}
                        id={id}
                        itemIndex={itemIndex}
                        option={option}
                        isSelected={option.value === value}
                        isHighlighted={activeIndex === itemIndex}
                        onHighlight={() => setActiveIndex(itemIndex)}
                        onChoose={() => choose(option)}
                      />
                    );
                  });
                }) : <span className="select-empty">没有匹配项</span>}
              </div>
            </PopoverContent>
          </Popover>
        ) : (
          <Primitive.Root
            value={value === "" && hasEmptyChoice ? emptyChoice : value}
            onValueChange={(next) => {
              const chosen = options.find(option => (option.value === "" ? emptyChoice : option.value) === next && !option.disabled);
              if (chosen && !disabled && !loading) onChange(chosen.value);
            }}
            disabled={disabled || loading || options.length === 0}
          >
            <Primitive.Trigger
              id={id}
              title={title || selected?.tooltip || selected?.label}
              aria-label={hideLabel ? label : undefined}
              aria-invalid={!!fieldError}
              aria-describedby={describedBy}
              aria-busy={loading || undefined}
              className="select-trigger"
            >
              <Primitive.Value placeholder={loading ? "加载中" : placeholder} />
              <Primitive.Icon className="select-chevron" data-select-arrow>
                <Icon name="action/chevron-down" />
              </Primitive.Icon>
            </Primitive.Trigger>
            {options.length > 0 && <Primitive.Portal>
              <Primitive.Content
                position={position}
                side={side}
                sideOffset={sideOffset}
                avoidCollisions={avoidCollisions}
                collisionPadding={collisionPadding}
                className={`select-content ${contentHeightClass} ${contentClassName || ""}`}
              >
                <Primitive.Viewport>
                  {visibleGroups.map((group, groupIndex) => (
                    group.label ? (
                      <Primitive.Group key={`${group.label}-${groupIndex}`}>
                        <Primitive.Label className="select-group-label">{displayText(group.label)}</Primitive.Label>
                        {group.options.map(option => (
                          <Primitive.Item key={option.value} value={option.value === "" ? emptyChoice : option.value} disabled={option.disabled} className="select-item">
                            <span className="select-item-copy">
                              <Primitive.ItemText title={option.tooltip || displayText(option.label)}>{displayText(option.label)}</Primitive.ItemText>
                              {option.description && <span className="select-item-description">{displayText(option.description)}</span>}
                            </span>
                            <Primitive.ItemIndicator><Icon name="action/check" /></Primitive.ItemIndicator>
                          </Primitive.Item>
                        ))}
                      </Primitive.Group>
                    ) : group.options.map(option => (
                      <Primitive.Item key={option.value} value={option.value === "" ? emptyChoice : option.value} disabled={option.disabled} className="select-item">
                        <span className="select-item-copy">
                          <Primitive.ItemText title={option.tooltip || displayText(option.label)}>{displayText(option.label)}</Primitive.ItemText>
                          {option.description && <span className="select-item-description">{displayText(option.description)}</span>}
                        </span>
                        <Primitive.ItemIndicator><Icon name="action/check" /></Primitive.ItemIndicator>
                      </Primitive.Item>
                    ))
                  ))}
                </Primitive.Viewport>
              </Primitive.Content>
            </Primitive.Portal>}
          </Primitive.Root>
        )}
        {trailingAction}
      </div>
      {description && <FieldDescription id={`${id}-description`}>{description}</FieldDescription>}
      {fieldError && (
        <FieldError id={`${id}-error`} className="field-error">
          {fieldError}
        </FieldError>
      )}
    </Field>
  );
}

export function Select(props: ComponentProps<typeof LabeledSelect> | ComponentProps<typeof Primitive.Root>) {
  return 'options' in props ? <LabeledSelect {...props} /> : <Primitive.Root {...props} />;
}
export const SelectValue = Primitive.Value;
export const SelectGroup = Primitive.Group;
export const SelectLabel = Primitive.Label;
export const SelectSeparator = Primitive.Separator;
export function SelectTrigger({ className = '', children, ...props }: ComponentProps<typeof Primitive.Trigger> & { size?: 'sm' | 'default' }) {
  return <Primitive.Trigger className={`select-trigger ${className}`} {...props}>{children}<Primitive.Icon className="select-chevron" data-select-arrow><Icon name="action/chevron-down" /></Primitive.Icon></Primitive.Trigger>;
}
export function SelectContent({ className = '', children, ...props }: ComponentProps<typeof Primitive.Content>) {
  return <Primitive.Portal><Primitive.Content className={`select-content ${className}`} position="popper" sideOffset={4} {...props}><Primitive.Viewport>{children}</Primitive.Viewport></Primitive.Content></Primitive.Portal>;
}
export function SelectItem({ className = '', children, ...props }: ComponentProps<typeof Primitive.Item>) {
  return <Primitive.Item className={`select-item ${className}`} {...props}><Primitive.ItemText>{children}</Primitive.ItemText><Primitive.ItemIndicator><Icon name="action/check" /></Primitive.ItemIndicator></Primitive.Item>;
}
