import { useId, useMemo, useState } from 'react';
import { isRecord, type Artifact, type InteractiveArtifact, type ViewNode } from '@mangekyo/contracts/presentation';
import { compileArtifact } from '../../../shared/presentation/index.ts';
import { isUlid } from '../shared/safe-values';
import { Disclosure } from '../ui/Disclosure';
import MathText from '../math-text';
import { ArtifactView } from './ArtifactView';
import './concept-visual-stage.css';

type ObjectRef = { readonly id: string; readonly rev: number };
type FormulaCard = { readonly id: string; readonly title: string; readonly latex: string; readonly condition: string };
type Enhancement = {
  readonly objectRef: ObjectRef;
  readonly guidance: string;
  readonly formulas: readonly FormulaCard[];
  readonly comparison?: { readonly wrong: string; readonly correct: string };
  readonly artifact: unknown;
  readonly response: unknown;
};

function readFormula(v: unknown): FormulaCard | undefined {
  if (!isRecord(v)) return undefined;
  const { id, title, latex, condition } = v;
  if (
    typeof id !== 'string' ||
    typeof title !== 'string' ||
    typeof latex !== 'string' ||
    typeof condition !== 'string' ||
    id.length > 64 ||
    title.length > 120 ||
    latex.length > 600 ||
    condition.length > 240
  )
    return undefined;
  return { id, title, latex, condition };
}

function readConceptVisualEnhancement(v: unknown): Enhancement | undefined {
  if (
    !isRecord(v) ||
    !isRecord(v.objectRef) ||
    typeof v.objectRef.id !== 'string' ||
    !Number.isSafeInteger(v.objectRef.rev) ||
    (v.objectRef.rev as number) < 1
  )
    return undefined;
  const objectRef = { id: v.objectRef.id, rev: v.objectRef.rev as number };
  if (v.source === 'embedded-artifact') {
    return { objectRef, formulas: [], guidance: '调节图中的参数，观察变化。', artifact: v.artifact, response: undefined };
  }
  const cmp = v.comparison;
  if (
    v.source !== 'builtin-reference' ||
    typeof v.guidance !== 'string' ||
    !Array.isArray(v.formulas) ||
    !isRecord(cmp) ||
    typeof cmp.wrong !== 'string' ||
    typeof cmp.correct !== 'string'
  )
    return undefined;
  const formulas = v.formulas.map(readFormula);
  if (!formulas.length || formulas.length > 8 || formulas.some(e => !e)) return undefined;
  return {
    objectRef,
    guidance: v.guidance,
    formulas: formulas as FormulaCard[],
    comparison: { wrong: cmp.wrong, correct: cmp.correct },
    artifact: v.artifact,
    response: v.response,
  };
}

type Range = Extract<ViewNode, { kind: 'range' }>;

function projectResponse(view: Artifact, response: unknown, selection: Record<string, number>) {
  if (
    !isRecord(response) ||
    !Array.isArray(response.ranges) ||
    !Array.isArray(response.frames) ||
    response.ranges.length < 1 ||
    response.ranges.length > 3 ||
    response.frames.length > 512
  )
    return undefined;
  const nodes = view.sections.flatMap(s => s.nodes);
  const ranges = response.ranges.map(id => nodes.find((n): n is Range => n.kind === 'range' && n.id === id));
  if (
    ranges.some(r => !r) ||
    new Set(response.ranges).size !== ranges.length ||
    !nodes.some(n => n.kind === 'scene' && n.id === response.sceneId)
  )
    return undefined;
  const idx = (ranges as Range[]).reduce((acc, r) => acc * r.values.length + (selection[r.id] ?? r.initial), 0);
  const frame: unknown = response.frames[idx];
  if (
    !isRecord(frame) ||
    !Array.isArray(frame.objects) ||
    frame.objects.length > 24 ||
    !Array.isArray(frame.readouts) ||
    frame.readouts.length > 4 ||
    !frame.readouts.every(x => typeof x === 'string' && x.length <= 120)
  )
    return undefined;
  const projected = compileArtifact({
    ...view,
    sections: view.sections.map(s => ({
      ...s,
      nodes: s.nodes.map(n =>
        n.kind === 'scene' && n.id === response.sceneId ? { ...n, objects: [...n.objects, ...(frame.objects as unknown[])] } : n,
      ),
    })),
  });
  return projected.ok &&
    projected.view.version === 1 &&
    projected.view.sections.every(s => s.nodes.every(n => n.kind !== 'scene' || n.objects.every(o => o.kind !== 'stepTarget')))
    ? { view: projected.view, readouts: frame.readouts as string[] }
    : undefined;
}

function Stage({ data, mountId }: { data: Enhancement; mountId: string }) {
  const titleId = useId();
  const [selection, setSelection] = useState<Record<string, number>>({});
  const result = useMemo(() => compileArtifact(data.artifact), [data.artifact]);
  const base: InteractiveArtifact | undefined = useMemo(() => {
    if (!result.ok || result.view.interaction) return undefined;
    if (result.view.version === 2) return result.view;
    return result.view.sections.every(s =>
      s.nodes.every(
        n => ['range', 'curve', 'scene', 'text'].includes(n.kind) && (n.kind !== 'scene' || n.objects.every(o => o.kind !== 'stepTarget')),
      ),
    )
      ? result.view
      : undefined;
  }, [result]);
  const response = useMemo(
    () => (base?.version === 1 ? projectResponse(base, data.response, selection) : undefined),
    [base, data.response, selection],
  );
  const view = base?.version === 2 || data.response === undefined ? base : response?.view;

  return (
    <>
      {data.formulas.length > 0 && (
        <div className="concept-formula-grid" aria-label="核心公式卡组">
          {data.formulas.map(card => (
            <article className="concept-formula-card" key={card.id}>
              <strong>{card.title}</strong>
              <div className="concept-formula-math">
                <MathText text={`$$\n${card.latex}\n$$`} />
              </div>
              <small>{card.condition}</small>
            </article>
          ))}
        </div>
      )}
      <section className="concept-visual-stage" aria-labelledby={titleId}>
        <div className="concept-visual-head">
          <span className="m3e-tonal-chip m3e-tonal-chip--strong">直觉演示 · 交互图解</span>
          <h2 id={titleId}>{base?.title ?? '图解结论'}</h2>
          <p>{data.guidance}</p>
          {response && (
            <div className="concept-stage-readouts" aria-label="实时读数">
              {response.readouts.map(r => (
                <output key={r.split(' · ')[0]}>{r}</output>
              ))}
            </div>
          )}
        </div>
        {view ? (
          <ArtifactView
            view={view}
            mount={{ mountId, stateRev: 0 }}
            hideTitle
            onRangeChange={(id, i) => setSelection(p => ({ ...p, [id]: i }))}
            onAction={() => undefined}
          />
        ) : (
          <p role="status">互动图解暂不可用。</p>
        )}
        {base && (
          <Disclosure className="concept-stage-conclusion" variant="inline" summary="查看图解结论">
            <p>{base.fallback}</p>
          </Disclosure>
        )}
      </section>
      {data.comparison && (
        <article className="concept-comparison-card" aria-label="易错对比">
          <div>
            <span className="m3e-tonal-chip m3e-tonal-chip--amber">容易混淆</span>
            <div>
              <MathText text={data.comparison.wrong} />
            </div>
          </div>
          <div>
            <span className="m3e-tonal-chip m3e-tonal-chip--strong">正确判据</span>
            <div>
              <MathText text={data.comparison.correct} />
            </div>
          </div>
        </article>
      )}
    </>
  );
}

export function ConceptVisualStage({ enhancement, object }: { readonly enhancement: unknown; readonly object: ObjectRef }) {
  const parsed = readConceptVisualEnhancement(enhancement);
  if (!parsed || !isUlid(object.id) || parsed.objectRef.id !== object.id || parsed.objectRef.rev !== object.rev) return null;
  const mountId = `concept-${object.id}-${object.rev}`;
  return <Stage key={mountId} mountId={mountId} data={parsed} />;
}
