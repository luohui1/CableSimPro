import type { ReactNode } from "react";
import { Badge } from "@/components/ui/badge";

export function CreateStudySection({
  number,
  title,
  description,
  className,
  children,
}: {
  number: string;
  title: string;
  description: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <fieldset className={`create-study-section ${className || ""}`}>
      <legend className="visually-hidden">{number} {title}</legend>
      <div className="create-study-section-heading">
        <Badge variant="outline" aria-hidden="true">{number}</Badge>
        <div>
          <strong>{title}</strong>
          <p>{description}</p>
        </div>
      </div>
      {children}
    </fieldset>
  );
}
