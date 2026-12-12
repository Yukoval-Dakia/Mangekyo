import { useId, useMemo, useState } from 'react';
import {
  choice, id, isRecord, list, obj, word, type Artifact, type InteractiveArtifact, type Schema, type ViewNode, type Wire,
} from '@mangekyo/contracts/presentation';
import { checkShape } from '@mangekyo/presentation-runtime';
import { compileConceptArtifact } from '../../../shared/presentation/concept-visual.ts';
import { isUlid } from '../shared/safe-values';
import { Disclosure } from '../ui/Disclosure';
import MathText from '../math-text';
import { ArtifactView } from './ArtifactView';
import './concept-visual-stage.css';

type ObjectRef = { readonly id: string; readonly rev: number };
const builtinFields = obj({
  template: choice('magnetic-circular-motion', 'derivative-monotonicity', 'acid-base-titration'),
  guidance: word(2048),
  formulas: list(obj({ id, title: word(120), latex: word(600), condition: word(240) }), 8),
  comparison: obj({ wrong: word(2048), correct: word(2048) }),
});
const responseFields = obj({
  sceneId: id,
  ranges: list(id, 3),
  // Only the selected frame joins the scene. The artifact compiler checks its drawings and bindings together.
  frames: list(obj({ readouts: list(word(120), 4, 0), objects: list({}, 24, 0) }), 512),
});
export type BuiltinConceptVisual = Wire<typeof builtinFields> & {
  readonly source: 'builtin-reference';
  readonly objectRef: ObjectRef;
  readonly artifact: Artifact;
  readonly response?: Wire<typeof responseFields>;
};
export type ConceptVisualMessage = BuiltinConceptVisual | {
  readonly source: 'embedded-artifact';
  readonly objectRef: ObjectRef;
  readonly artifact: InteractiveArtifact;
};

const matches = <T,>(schema: Schema<T>, value: unknown): value is T => !checkShape(schema, value, 'conceptVisual');

function readResponse(view: Artifact, value: unknown) {
  if (!matches(responseFields, value)) return undefined;
  const { sceneId, ranges, frames } = value;
  const nodes = view.sections.flatMap(section => section.nodes);
  if (!nodes.some(node => node.kind === 'scene' && node.id === sceneId) || new Set(ranges).size !== ranges.length) return undefined;
  const controls: Extract<ViewNode, { kind: 'range' }>[] = [];
  for (const id of ranges) {
    const node = nodes.find(node => node.id === id);
    if (node?.kind !== 'range') return undefined;
    controls.push(node);
  }
  if (controls.reduce((count, range) => count * range.values.length, 1) !== frames.length) return undefined;
  return (selection: Record<string, number>) => {
    const index = controls.reduce((acc, range) => acc * range.values.length + (selection[range.id] ?? range.initial), 0);
    const frame = frames[index];
    if (!frame) return undefined;
    const projected = compileConceptArtifact({
      ...view,
      sections: view.sections.map(section => ({
        ...section,
        nodes: section.nodes.map(node =>
          node.kind === 'scene' && node.id === sceneId ? { ...node, objects: [...node.objects, ...frame.objects] } : node,
        ),
      })),
    });
    return projected ? { view: projected, readouts: frame.readouts } : undefined;
  };
}

function readConceptVisualEnhancement(value: unknown, object: ObjectRef) {
  if (!isRecord(value) || !isUlid(object.id) || !Number.isSafeInteger(object.rev) || object.rev < 1) return undefined;
  const { source, objectRef, artifact: raw, response, ...fields } = value;
  if (!isRecord(objectRef) || objectRef.id !== object.id || objectRef.rev !== object.rev) return undefined;
  if (source !== 'embedded-artifact' && source !== 'builtin-reference') return undefined;
  const artifact = compileConceptArtifact(raw);
  if (!artifact) return undefined;
  if (source === 'embedded-artifact') {
    if (response !== undefined || Object.keys(fields).length) return undefined;
    return { artifact, guidance: '调节图中的参数，观察变化。', formulas: [], comparison: undefined, project: undefined };
  }
  if (!matches(builtinFields, fields) || artifact.version !== 1 || artifact.id !== `concept-visual-${fields.template}`) return undefined;
  if (new Set(fields.formulas.map(card => card.id)).size !== fields.formulas.length) return undefined;
  const project = response === undefined ? undefined : readResponse(artifact, response);
  if (response !== undefined && !project) return undefined;
  return { ...fields, artifact, project };
}

type Enhancement = NonNullable<ReturnType<typeof readConceptVisualEnhancement>>;

function Stage({ data, mountId }: { data: Enhancement; mountId: string }) {
  const titleId = useId();
  const [selection, setSelection] = useState<Record<string, number>>({});
  const base = data.artifact;
  const response = useMemo(() => data.project?.(selection), [data.project, selection]);
  const view = data.project ? response?.view : base;

  return (
    <>
      {data.formulas.length > 0 && (
        <div className="concept-formula-grid" aria-label="核心公式卡组">
          {data.formulas.map(card => (
            <article className="concept-formula-card" key={card.id}>
              <strong>{card.title}</strong>
              <div className="concept-formula-math"><MathText text={`$$\n${card.latex}\n$$`} /></div>
              <small>{card.condition}</small>
            </article>
          ))}
        </div>
      )}
      <section className="concept-visual-stage" aria-labelledby={titleId}>
        <div className="concept-visual-head">
          <span className="m3e-tonal-chip m3e-tonal-chip--strong">直觉演示 · 交互图解</span>
          <h2 id={titleId}>{base.title}</h2>
          <p>{data.guidance}</p>
          {response && (
            <div className="concept-stage-readouts" aria-label="实时读数">
              {response.readouts.map(r => <output key={r.split(' · ')[0]}>{r}</output>)}
            </div>
          )}
        </div>
        {view ? (
          <ArtifactView
            view={view} mount={{ mountId, stateRev: 0 }} hideTitle
            onRangeChange={(id, i) => setSelection(p => ({ ...p, [id]: i }))} onAction={() => undefined}
          />
        ) : <p role="status">互动图解暂不可用。</p>}
        <Disclosure className="concept-stage-conclusion" variant="inline" summary="查看图解结论"><p>{base.fallback}</p></Disclosure>
      </section>
      {data.comparison && (
        <article className="concept-comparison-card" aria-label="易错对比">
          <div>
            <span className="m3e-tonal-chip m3e-tonal-chip--amber">容易混淆</span>
            <div><MathText text={data.comparison.wrong} /></div>
          </div>
          <div>
            <span className="m3e-tonal-chip m3e-tonal-chip--strong">正确判据</span>
            <div><MathText text={data.comparison.correct} /></div>
          </div>
        </article>
      )}
    </>
  );
}

export function ConceptVisualStage({ enhancement, object }: {
  readonly enhancement: ConceptVisualMessage | undefined;
  readonly object: ObjectRef;
}) {
  const parsed = useMemo(() => readConceptVisualEnhancement(enhancement, object), [enhancement, object.id, object.rev]);
  if (!parsed) return null;
  const mountId = `concept-${object.id}-${object.rev}`;
  return <Stage key={mountId} mountId={mountId} data={parsed} />;
}
