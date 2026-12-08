import type { ReactNode } from "react";

export function CreateStudySection({
  step,
  title,
  description,
  children,
}: {
  step: string;
  title: string;
  description: string;
  children: ReactNode;
}) {
  return (
    <section
      className="create-study-section flex min-w-0 flex-col gap-3 rounded-ui-item border border-border bg-card p-3"
      aria-label={`${step} · ${title}`}
    >
      <header className="flex min-w-0 items-start gap-3">
        <span className="grid size-7 shrink-0 place-items-center rounded-ui-pill bg-fill text-ui-caption font-semibold text-muted-foreground">
          {step}
        </span>
        <div className="min-w-0 flex-1">
          <h3 className="m-0 text-ui-note font-semibold text-foreground">{title}</h3>
          <p className="m-0 text-ui-caption text-muted-foreground">{description}</p>
        </div>
      </header>
      <div className="create-study-section-body flex min-w-0 flex-col gap-3">
        {children}
      </div>
    </section>
  );
}
