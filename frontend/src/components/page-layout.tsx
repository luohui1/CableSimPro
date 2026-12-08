import type { ReactNode } from "react";
import { Icon } from "@/components/icon";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/cn";
import { isDimensionlessUnit } from "@/lib/format";
import "./page-layout.css";

const MAX_KPI_ITEMS = 4;

export type PageHeaderNextStep = {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  title?: string;
};

export function PageHeader({
  step,
  title,
  description,
  count,
  status,
  picker,
  actions,
  nextStep,
  headingAs = "h2",
  topbar = false,
  path,
  className,
}: {
  step?: string;
  title: ReactNode;
  description?: ReactNode;
  count?: ReactNode;
  status?: ReactNode;
  picker?: ReactNode;
  actions?: ReactNode;
  nextStep?: PageHeaderNextStep;
  headingAs?: "h1" | "h2";
  topbar?: boolean;
  path?: string;
  className?: string;
}) {
  const Heading = headingAs;
  const titleText = typeof title === "string" ? title : undefined;
  const infoLabel =
    typeof description === "string" ? `说明：${description}` : "查看页面说明";
  const hasRight = Boolean(picker || actions || nextStep);

  return (
    <header
      data-slot="page-header"
      className={cn("page-header", topbar && "topbar", className)}
    >
      <div className="page-header-left">
        {path && (
          <span className="topbar-path">
            {path}
            <span aria-hidden="true">/</span>
          </span>
        )}
        {step && (
          <Badge variant="outline" className="page-header-step">
            {step}
          </Badge>
        )}
        <Heading className="page-header-title shrink-0" title={titleText}>
          {title}
        </Heading>
        {description && (
          <Tooltip content={description}>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              data-slot="page-header-info"
              className="page-header-info"
              aria-label={infoLabel}
            >
              <Icon name="status/info" />
            </Button>
          </Tooltip>
        )}
        {count !== undefined && count !== null && count !== "" && (
          <Badge variant="outline" className="page-header-count">
            {count}
          </Badge>
        )}
        {status && <div className="page-header-status">{status}</div>}
      </div>
      {hasRight && (
        <div className={cn("page-header-right", topbar && "topbar-actions")}>
          {picker}
          {actions}
          {nextStep && (
            <Button
              type="button"
              variant="outline"
              size="compact"
              className="page-header-next"
              disabled={nextStep.disabled}
              title={nextStep.title}
              onClick={nextStep.onClick}
            >
              <span>{nextStep.label}</span>
              <Icon name="action/chevron-right" />
            </Button>
          )}
        </div>
      )}
    </header>
  );
}

export type KpiTone = "default" | "success" | "warning" | "destructive" | "muted";

export type KpiItem = {
  id: string;
  label: string;
  value: string | number | null | undefined;
  unit?: string;
  source?: ReactNode;
  tone?: KpiTone;
  active?: boolean;
  onClick?: () => void;
  ariaLabel?: string;
};

export function visibleKpiItems(items: readonly KpiItem[]): KpiItem[] {
  return items
    .filter((item) => {
      if (item.value === null || item.value === undefined) return false;
      if (typeof item.value === "number") return Number.isFinite(item.value);
      const trimmed = item.value.trim();
      return trimmed.length > 0 && trimmed !== "—";
    })
    .slice(0, MAX_KPI_ITEMS);
}

export function KpiStrip({
  items,
  label = "关键结论",
  className,
}: {
  items: readonly KpiItem[];
  label?: string;
  className?: string;
}) {
  const visible = visibleKpiItems(items);
  if (!visible.length) return null;

  return (
    <section
      data-slot="kpi-strip"
      data-count={visible.length}
      aria-label={label}
      className={cn("kpi-strip", className)}
    >
      {visible.map((item) => {
        const showUnit = !isDimensionlessUnit(item.unit);
        const sourceTitle = typeof item.source === "string" ? item.source : undefined;
        const inner = (
          <>
            <span className="kpi-card-label">
              <span>{item.label}</span>
              {item.active && <Badge variant="secondary">已筛选</Badge>}
            </span>
            <span className="kpi-card-value-row">
              <strong className="kpi-card-value">{item.value}</strong>
              {showUnit && <span className="kpi-card-unit">{item.unit}</span>}
            </span>
            {item.source && (
              <span className="kpi-card-source" title={sourceTitle}>
                {item.source}
              </span>
            )}
          </>
        );

        if (item.onClick) {
          return (
            <Button
              key={item.id}
              type="button"
              variant="ghost"
              data-slot="kpi-card"
              data-interactive="true"
              data-tone={item.tone || "default"}
              data-active={item.active || undefined}
              aria-pressed={Boolean(item.active)}
              aria-label={item.ariaLabel}
              className="kpi-card"
              onClick={item.onClick}
            >
              {inner}
            </Button>
          );
        }

        return (
          <div
            key={item.id}
            data-slot="kpi-card"
            data-tone={item.tone || "default"}
            className="kpi-card"
          >
            {inner}
          </div>
        );
      })}
    </section>
  );
}

export function ListPageLayout({
  header,
  tabs,
  banner,
  toolbar,
  secondaryToolbar,
  children,
  footer,
  className,
}: {
  header: ReactNode;
  tabs?: ReactNode;
  banner?: ReactNode;
  toolbar?: ReactNode;
  secondaryToolbar?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  className?: string;
}) {
  return (
    <div data-slot="list-page-layout" className={cn("list-page-layout", className)}>
      {header}
      {tabs && <div className="list-page-tabs">{tabs}</div>}
      <div className="list-page-body">
        {banner}
        {toolbar && <div className="list-page-toolbar">{toolbar}</div>}
        {secondaryToolbar}
        <div className="list-page-content">{children}</div>
        {footer && <div className="list-page-footer">{footer}</div>}
      </div>
    </div>
  );
}

export function InputPageLayout({
  header,
  canvas,
  inspector,
  trialBar,
  canvasLabel = "模型画布",
  inspectorLabel = "参数输入",
  inspectorId,
  inspectorCollapsed = false,
  canvasMax = false,
  className,
}: {
  header?: ReactNode;
  canvas: ReactNode;
  inspector: ReactNode;
  trialBar?: ReactNode;
  canvasLabel?: string;
  inspectorLabel?: string;
  inspectorId?: string;
  inspectorCollapsed?: boolean;
  canvasMax?: boolean;
  className?: string;
}) {
  const hideInspector = inspectorCollapsed || canvasMax;
  return (
    <div
      data-slot="input-page-layout"
      data-inspector-collapsed={inspectorCollapsed || undefined}
      data-canvas-max={canvasMax || undefined}
      className={cn("input-page-layout", className)}
    >
      {header}
      <div className="input-page-main">
        <section className="input-page-canvas" aria-label={canvasLabel}>
          {canvas}
        </section>
        <aside
          id={inspectorId}
          className="input-page-inspector"
          aria-label={inspectorLabel}
          inert={hideInspector || undefined}
        >
          {inspector}
        </aside>
      </div>
      {trialBar && (
        <footer data-slot="trial-bar" className="input-page-trial-bar">
          {trialBar}
        </footer>
      )}
    </div>
  );
}

export function ResultPageLayout({
  header,
  banner,
  kpi,
  preview,
  children,
  className,
}: {
  header?: ReactNode;
  banner?: ReactNode;
  kpi?: ReactNode;
  preview?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div data-slot="result-page-layout" className={cn("result-page-layout", className)}>
      {header}
      <div className="result-page-body">
        {banner}
        {kpi}
        <div className={cn("result-page-split", Boolean(preview) && "has-preview")}>
          {preview && <div className="result-page-preview">{preview}</div>}
          <div className="result-page-main">{children}</div>
        </div>
      </div>
    </div>
  );
}
