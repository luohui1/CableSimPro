import { useMemo } from 'react';
import katex from 'katex';
import 'katex/dist/katex.min.css';
import { iecRunBasis } from '@/lib/iec-run-basis';
import { buildIec60287Formula } from '@/lib/iec-formula';
import { Alert, AlertDescription } from './ui/alert';
import { FieldDescription } from './ui/field';
import './iec-ampacity-formula.css';

export function renderIecFormulaMarkup(latex: string): string {
  return katex.renderToString(latex, {
    displayMode: true,
    output: 'htmlAndMathml',
    throwOnError: false,
    strict: 'ignore',
  });
}

export function IecAmpacityFormula({ caseRow }: { caseRow: Record<string, unknown> }) {
  const formula = useMemo(() => buildIec60287Formula(caseRow), [caseRow]);
  const symbolicHtml = useMemo(
    () => renderIecFormulaMarkup(formula.symbolicLatex),
    [formula.symbolicLatex],
  );
  const substitutionHtml = useMemo(
    () => (formula.substitutionLatex ? renderIecFormulaMarkup(formula.substitutionLatex) : null),
    [formula.substitutionLatex],
  );
  const basis = iecRunBasis(caseRow);

  return (
    <section className="iec-formula-card" aria-label="IEC 60287 允许电流公式">
      <header className="iec-formula-header">
        <h3>IEC 60287 允许电流公式</h3>
        <span className="iec-formula-clause">{basis.label} · 允许电流基本式（交流稳态）</span>
      </header>

      <div className="iec-formula-row">
        <span className="iec-formula-row-label">标准符号式</span>
        <div
          className="iec-formula-math"
          dangerouslySetInnerHTML={{ __html: symbolicHtml }}
        />
      </div>

      {substitutionHtml ? (
        <div className="iec-formula-row">
          <span className="iec-formula-row-label">本次运行实际值代入（SI 单位：K、W/m、Ω/m、K·m/W）</span>
          <div
            className="iec-formula-math"
            dangerouslySetInnerHTML={{ __html: substitutionHtml }}
          />
          {formula.note && <FieldDescription className="iec-formula-note">{formula.note}</FieldDescription>}
        </div>
      ) : (
        <Alert role="status" className="iec-formula-note">
          <AlertDescription>
            {formula.note ||
              `未显示数值代入行：保存运行输出缺少 ${formula.missingTerms.join('、')}，仅显示标准符号式。`}
          </AlertDescription>
        </Alert>
      )}
    </section>
  );
}
