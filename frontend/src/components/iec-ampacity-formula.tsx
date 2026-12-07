import { useMemo } from 'react';
import katex from 'katex';
import 'katex/dist/katex.min.css';
import { buildIec60287Formula } from '@/lib/iec-formula';
import './iec-ampacity-formula.css';

function renderLatex(latex: string): string {
  return katex.renderToString(latex, {
    displayMode: true,
    output: 'html',
    throwOnError: false,
    strict: 'ignore',
  });
}

export function IecAmpacityFormula({ caseRow }: { caseRow: Record<string, unknown> }) {
  const formula = useMemo(() => buildIec60287Formula(caseRow), [caseRow]);
  const symbolicHtml = useMemo(() => renderLatex(formula.symbolicLatex), [formula.symbolicLatex]);
  const substitutionHtml = useMemo(
    () => (formula.substitutionLatex ? renderLatex(formula.substitutionLatex) : null),
    [formula.substitutionLatex],
  );

  return (
    <section className="iec-formula-card" aria-label="IEC 60287 允许电流公式">
      <header className="iec-formula-header">
        <h3>IEC 60287 允许电流公式</h3>
        <span className="iec-formula-clause">IEC 60287-1-1:2023 · 4.2.1 式 (1)（交流稳态）</span>
      </header>

      <div className="iec-formula-row">
        <span className="iec-formula-row-label">标准符号式</span>
        <div
          className="iec-formula-math"
          role="math"
          aria-label="IEC 60287 交流允许电流符号公式"
        >
          <div aria-hidden="true" dangerouslySetInnerHTML={{ __html: symbolicHtml }} />
        </div>
      </div>

      {substitutionHtml ? (
        <div className="iec-formula-row">
          <span className="iec-formula-row-label">本次运行实际值代入（SI 单位：K、W/m、Ω/m、K·m/W）</span>
          <div
            className="iec-formula-math"
            role="math"
            aria-label="本次运行保存输出数值代入允许电流公式"
          >
            <div aria-hidden="true" dangerouslySetInnerHTML={{ __html: substitutionHtml }} />
          </div>
          {formula.note && <p className="iec-formula-note">{formula.note}</p>}
        </div>
      ) : (
        <p className="iec-formula-note" role="status">
          {formula.note ||
            `未显示数值代入行：保存运行输出缺少 ${formula.missingTerms.join('、')}，仅显示标准符号式。`}
        </p>
      )}
    </section>
  );
}
