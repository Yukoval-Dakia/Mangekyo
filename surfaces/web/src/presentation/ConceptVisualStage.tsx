import { useId, useMemo, useState } from 'react';
import { compileArtifact, type Artifact, type InteractiveArtifact, type ViewNode } from '../../../shared/presentation/index.ts';
import { isRecord } from '../../../shared/presentation/schema.ts';
import { Disclosure } from '../components/Disclosure';
import MathText from '../math-text';
import { ArtifactView } from './ArtifactView';
import './concept-visual-stage.css';

type ObjectRef = { readonly id: string; readonly rev: number };

type FormulaCard = {
  readonly id: string;
  readonly title: string;
  readonly latex: string;
  readonly condition: string;
};

type Enhancement = {
  readonly objectRef: ObjectRef;
  readonly guidance: string;
  readonly formulas: readonly FormulaCard[];
  readonly comparison?: { readonly wrong: string; readonly correct: string };
  readonly artifact: unknown;
  readonly response: unknown;
};

function finiteRevision(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 1;
}

function formula(value: unknown): FormulaCard | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const row = value as Record<string, unknown>;
  if (
    typeof row.id !== 'string' || typeof row.title !== 'string' ||
    typeof row.latex !== 'string' || typeof row.condition !== 'string' ||
    row.id.length > 64 || row.title.length > 120 || row.latex.length > 600 || row.condition.length > 240
  ) return undefined;
  return { id: row.id, title: row.title, latex: row.latex, condition: row.condition };
}

function readConceptVisualEnhancement(value: unknown): Enhancement | undefined {
  if (!isRecord(value) || !isRecord(value.objectRef) ||
      typeof value.objectRef.id !== 'string' || !finiteRevision(value.objectRef.rev)) return;
  const row = value;
  const objectRef = { id: value.objectRef.id, rev: value.objectRef.rev };
  if (row.source === 'embedded-artifact') return {
    objectRef, formulas: [], guidance: '调节图中的参数，观察变化。', artifact: row.artifact, response: undefined,
  };
  const comparison = row.comparison;
  if (
    row.source !== 'builtin-reference' ||
    typeof row.guidance !== 'string' ||
    !Array.isArray(row.formulas) || !isRecord(comparison) ||
    typeof comparison.wrong !== 'string' || typeof comparison.correct !== 'string'
  ) return undefined;
  const formulas = row.formulas.map(formula);
  if (!formulas.length || formulas.length > 8 || formulas.some((entry) => entry === undefined)) return undefined;
  return {
    objectRef,
    guidance: row.guidance,
    formulas: formulas as FormulaCard[],
    comparison: { wrong: comparison.wrong, correct: comparison.correct },
    artifact: row.artifact,
    response: row.response,
  };
}

function FormulaCards({ formulas }: { formulas: readonly FormulaCard[] }) {
  return (
    <div className="concept-formula-grid" aria-label="核心公式卡组">
      {formulas.map((card) => (
        <article className="concept-formula-card" key={card.id}>
          <strong>{card.title}</strong>
          <div className="concept-formula-math">
            <MathText text={`$$\n${card.latex}\n$$`} />
          </div>
          <small>{card.condition}</small>
        </article>
      ))}
    </div>
  );
}

type Range = Extract<ViewNode, { kind: 'range' }>;

function projectResponse(view: Artifact, response: unknown, selection: Record<string, number>) {
  if (!isRecord(response) || !Array.isArray(response.ranges) || !Array.isArray(response.frames) ||
      response.ranges.length < 1 || response.ranges.length > 3 || response.frames.length > 512) return;
  const nodes = view.sections.flatMap(section => section.nodes);
  const ranges = response.ranges.map(id => nodes.find((node): node is Range => node.kind === 'range' && node.id === id));
  if (ranges.some(range => !range) || new Set(response.ranges).size !== ranges.length ||
      !nodes.some(node => node.kind === 'scene' && node.id === response.sceneId)) return;
  const index = (ranges as Range[]).reduce((at, range) =>
    at * range.values.length + (selection[range.id] ?? range.initial), 0);
  const frame: unknown = response.frames[index];
  if (!isRecord(frame) || !Array.isArray(frame.objects) || frame.objects.length > 24 ||
      !Array.isArray(frame.readouts) || frame.readouts.length > 4 ||
      !frame.readouts.every(value => typeof value === 'string' && value.length <= 120)) return;
  const projected = compileArtifact({
    ...view,
    sections: view.sections.map(section => ({
      ...section,
      nodes: section.nodes.map(node => node.kind === 'scene' && node.id === response.sceneId
        ? { ...node, objects: [...node.objects, ...frame.objects as unknown[]] }
        : node),
    })),
  });
  if (projected.ok && projected.view.version === 1 && projected.view.sections.every(section => section.nodes.every(node =>
    node.kind !== 'scene' || node.objects.every(object => object.kind !== 'stepTarget')
  ))) return { view: projected.view, readouts: frame.readouts as string[] };
  return undefined;
}

function Stage({ data, mountId }: { data: Enhancement; mountId: string }) {
  const titleId = useId();
  const [selection, setSelection] = useState<Record<string, number>>({});
  const result = useMemo(() => compileArtifact(data.artifact), [data.artifact]);
  const base: InteractiveArtifact | undefined = useMemo(() => {
    if (!result.ok || result.view.interaction) return undefined;
    if (result.view.version === 2) return result.view;
    return result.view.sections.every(section =>
      section.nodes.every(node => ['range', 'curve', 'scene', 'text'].includes(node.kind) &&
        (node.kind !== 'scene' || node.objects.every(object => object.kind !== 'stepTarget')))
    ) ? result.view : undefined;
  }, [result]);
  const response = useMemo(() => (base && base.version === 1 ? projectResponse(base, data.response, selection) : undefined), [base, data.response, selection]);
  const view = base?.version === 2 || data.response === undefined ? base : response?.view;
  return (
    <>
      {data.formulas.length > 0 && <FormulaCards formulas={data.formulas} />}
      <section className="concept-visual-stage" aria-labelledby={titleId}>
        <div className="concept-visual-head">
          <span className="m3e-tonal-chip m3e-tonal-chip--strong">直觉演示 · 交互图解</span>
          <h2 id={titleId}>{base?.title ?? '图解结论'}</h2>
          <p>{data.guidance}</p>
          {response && <div className="concept-stage-readouts" aria-label="实时读数">
            {response.readouts.map(readout => <output key={readout.split(' · ')[0]}>{readout}</output>)}
          </div>}
        </div>
        {view ? (
          <ArtifactView view={view} mount={{ mountId, stateRev: 0 }} hideTitle
            onRangeChange={(id, index) => setSelection(previous => ({ ...previous, [id]: index }))}
            onAction={() => undefined} />
        ) : <p role="status">互动图解暂不可用。</p>}
        {base && (
          <Disclosure className="concept-stage-conclusion" variant="inline" summary="查看图解结论">
            <p>{base.fallback}</p>
          </Disclosure>
        )}
      </section>

      {data.comparison && <article className="concept-comparison-card" aria-label="易错对比">
        <div>
          <span className="m3e-tonal-chip m3e-tonal-chip--amber">容易混淆</span>
          <div><MathText text={data.comparison.wrong} /></div>
        </div>
        <div>
          <span className="m3e-tonal-chip m3e-tonal-chip--strong">正确判据</span>
          <div><MathText text={data.comparison.correct} /></div>
        </div>
      </article>}

    </>
  );
}

export function ConceptVisualStage({ enhancement, object }: {
  readonly enhancement: unknown;
  readonly object: ObjectRef;
}) {
  const parsed = readConceptVisualEnhancement(enhancement);
  if (!parsed || !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(object.id) ||
      parsed.objectRef.id !== object.id || parsed.objectRef.rev !== object.rev) return null;
  const mountId = `concept-${object.id}-${object.rev}`;
  return <Stage key={mountId} mountId={mountId} data={parsed} />;
}
