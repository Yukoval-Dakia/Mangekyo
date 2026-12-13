import { stripMkxToFallback } from '@mangekyo/presentation-runtime/mkx';
import { isRecord, validateArtifact, type Artifact, type ViewNode } from '@mangekyo/presentation-runtime';
import type { PdfContent, PdfDiagram, PdfPrintPiece } from './anchored-pdf.ts';

type PrintSnapshot = {
  readonly classroom: {
    readonly sessionId: string; readonly topic: string; readonly rev: number; readonly carePause?: true;
    readonly handout?: { readonly blocks: readonly unknown[] };
    readonly steps: readonly { readonly status: string; readonly turnId?: string; readonly id: string; readonly title: string }[];
  };
  readonly session: unknown;
};
type Range = Extract<ViewNode, { kind: 'range' }>;
type Scene = Extract<ViewNode, { kind: 'scene' }>;
type Mount = { readonly view: Artifact; readonly saved: ReadonlyMap<string, Record<string, unknown>> };

const prose = (text: string): PdfContent => ({ kind: 'text', text: stripMkxToFallback(text) });
const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);

function linePlot(values: readonly number[], domain: readonly number[]): PdfDiagram {
  const low = Math.min(...values);
  const high = Math.max(...values);
  const start = domain[0];
  const end = domain.at(-1);
  const points = values.map((y, index) => {
    const x = domain[index];
    const offset = x !== undefined && start !== undefined && end !== undefined && end !== start ? (x - start) / (end - start) : 0.5;
    return [0.07 + 0.86 * offset, 0.92 - 0.84 * (y - low) / (high - low || 1)] as const;
  });
  return {
    lines: points.flatMap(([x, y], index) => {
      const next = points[index + 1];
      return next ? [[x, y, ...next] as const] : [];
    }),
    labels: [],
  };
}

function mounts(rows: unknown, sessionId: string, turnId: string) {
  const views = new Map<string, Mount & { readonly seq: number; readonly rev: number }>();
  for (const value of list(rows)) {
    if (!isRecord(value) || value.version !== 1 || value.sessionId !== sessionId || value.turnId !== turnId ||
        typeof value.mountId !== 'string' || typeof value.viewSeq !== 'number' || !Number.isSafeInteger(value.viewSeq) ||
        typeof value.stateRev !== 'number' || !Number.isSafeInteger(value.stateRev)) continue;
    const view = validateArtifact(value.view);
    if (!view.ok) continue;
    const prior = views.get(value.mountId);
    if (prior && (prior.seq >= value.viewSeq || prior.rev > value.stateRev)) continue;
    const saved = new Map<string, Record<string, unknown>>();
    for (const entry of list(value.saved)) {
      if (!isRecord(entry) || !isRecord(entry.answers)) continue;
      for (const [id, answer] of Object.entries(entry.answers)) if (isRecord(answer)) saved.set(id, answer);
    }
    views.set(value.mountId, { view: view.view, saved, seq: value.viewSeq, rev: value.stateRev });
  }
  return [...views.values()].flatMap(printMount);
}

function sceneDiagram(scene: Scene, read: (id: string) => { readonly index: number; readonly text: string }) {
  const lines: PdfDiagram['lines'][number][] = [];
  const labels: PdfDiagram['labels'][number][] = [];
  const inside = ({ x, y }: { x: number; y: number }) => x >= 0 && x <= scene.width && y >= 0 && y <= scene.height;
  const trace = (points: readonly { x: number; y: number }[]) => {
    for (const [i, a] of points.entries()) {
      const b = points[i + 1];
      if (b && inside(a) && inside(b)) lines.push([a.x / scene.width, a.y / scene.height, b.x / scene.width, b.y / scene.height]);
    }
  };
  const label = (x: number, y: number, text: string) => {
    if (inside({ x, y })) labels.push({ x: x / scene.width, y: y / scene.height, text });
  };
  const position = (value: number | { source: string; values: readonly number[] }) =>
    (typeof value === 'number' ? value : value.values[read(value.source).index] ?? 0);
  for (const item of scene.objects) {
    if (item.kind === 'line' && item.stroke !== 'none') trace(item.points);
    else if (item.kind === 'polygon' && item.points[0] && (item.stroke !== 'none' || item.fill !== 'none')) trace([...item.points, item.points[0]]);
    else if (item.kind === 'rect' && (item.stroke !== 'none' || item.fill !== 'none')) {
      const x = position(item.x), y = position(item.y), right = x + item.width, bottom = y + position(item.height);
      trace([{ x, y }, { x: right, y }, { x: right, y: bottom }, { x, y: bottom }, { x, y }]);
    } else if (item.kind === 'label') label(item.x, item.y, item.text);
    else if (item.kind === 'reading') label(item.x, item.y, read(item.source).text);
    else if (item.kind === 'stepTarget') label(item.x, item.y, item.label);
  }
  return { lines, labels };
}

function printMount({ view, saved }: Mount): PdfContent[] {
  const ranges = new Map(view.sections.flatMap(section => section.nodes.flatMap(node =>
    (node.kind === 'range' ? [[node.id, node] as const] : []))));
  const read = (id: string) => {
    const range: Range | undefined = ranges.get(id);
    if (!range) return { index: 0, text: '' };
    const answer = saved.get(id);
    const selected = answer?.kind === 'quantity' && typeof answer.value === 'number' ? range.values.indexOf(answer.value) : -1;
    const index = selected >= 0 ? selected : range.initial;
    return { index, text: `${range.values[index]} ${range.unit}` };
  };
  const printNode = (node: ViewNode): PdfContent[] => {
    switch (node.kind) {
      case 'text': return [prose(node.text)];
      case 'steps': return node.items.map((item, index) => prose(`${index + 1}. ${item}`));
      case 'scene': return [prose(node.label), { kind: 'drawing', drawing: sceneDiagram(node, read) }, prose(node.description)];
      case 'range': return [prose(`${node.label} · ${read(node.id).text}`)];
      case 'curve': return [prose(node.label), { kind: 'drawing', drawing: linePlot(node.values, ranges.get(node.source)?.values ?? []) },
        prose(`${read(node.source).text} · ${node.values[read(node.source).index]} ${node.unit}`)];
      case 'selection': {
        const answer = saved.get(node.id);
        const selected = answer?.kind === 'selection' ? list(answer.ids) : node.selected;
        return [prose(node.label), prose(node.items.map(item => item.label + (selected.includes(item.id) ? '／' : '')).join('') + node.tail)];
      }
      case 'note': {
        const answer = saved.get(node.id);
        return [prose(node.label), ...(answer?.kind === 'text' && typeof answer.text === 'string' ? [prose(answer.text)] : [])];
      }
      case 'compare': case 'asset': case 'listen': case 'shadow': case 'stepControl': return [prose(node.label)];
      case 'action': return [];
    }
  };
  return [prose(view.title), ...view.sections.flatMap(section => [prose(section.title), ...section.nodes.flatMap(printNode)])];
}

function handoutContent(block: Record<string, unknown>): PdfContent[] {
  if (block.kind === 'mkx' && typeof block.fallback === 'string') return [prose(block.fallback)];
  if (block.kind === 'artifact' && isRecord(block.view) && typeof block.view.fallback === 'string') return [prose(block.view.fallback)];
  if (block.kind === 'explanation' && typeof block.markdown === 'string' && block.markdown.trim()) return [prose(block.markdown)];
  if (block.kind !== 'question' || !isRecord(block.snapshot) || typeof block.snapshot.prompt !== 'string') return [];
  const content = [prose(block.snapshot.prompt)];
  if (!isRecord(block.answerState)) return content;
  const { answer, result, expected } = block.answerState;
  if (typeof answer === 'string' && answer.trim()) content.push(prose(`作答：${answer}`));
  if (typeof result === 'string') {
    const verdict = { correct: '正确', incorrect: '待订正', partial: '部分正确', 'self-check': '自评' }[result] ?? result;
    const reference = typeof expected === 'string' && expected.trim() ? ` · 参考：${expected}` : '';
    content.push(prose(`结果：${verdict}${reference}`));
  }
  return content;
}

export function classroomPdfContent({ classroom, session }: PrintSnapshot) {
  if (!isRecord(session) || session.id !== classroom.sessionId || classroom.carePause) return undefined;
  const turns = new Map<string, Record<string, unknown>>();
  for (const turn of list(session.turns)) {
    if (!isRecord(turn)) continue;
    if (isRecord(turn.carePause) && (turn.carePause.triggered || turn.carePause.active)) return undefined;
    if (typeof turn.turnId === 'string' && !turns.has(turn.turnId)) turns.set(turn.turnId, turn);
  }
  const piece = (id: string, text: string, turnId: string | undefined, pdfContent: PdfContent[] = []): PdfPrintPiece => {
    if (turnId) {
      const turn = turns.get(turnId);
      if (!pdfContent.length && typeof turn?.message === 'string' && turn.message) pdfContent.push(prose(turn.message));
      const rows = session.status === 'pending' && session.currentTurnId === turnId
        ? [...list(turn?.artifacts), ...list(session.artifacts)] : turn?.artifacts;
      pdfContent.push(...mounts(rows, classroom.sessionId, turnId));
    }
    return { itemId: id, blockId: id, text: stripMkxToFallback(text), pdfContent };
  };
  const handout = list(classroom.handout?.blocks).filter(isRecord)
    .filter(block => block.status === 'presented' || block.status === 'answered');
  const pieces = handout.length ? handout.flatMap(block => {
    if (typeof block.id !== 'string' || typeof block.title !== 'string') return [];
    const step = classroom.steps.find(item => item.id === block.id);
    return [piece(block.id, block.title, step?.turnId, handoutContent(block))];
  }) : classroom.steps.flatMap(step =>
    step.status === 'active' || step.status === 'presented' ? [piece(step.id, step.title, step.turnId)] : []);
  return { rev: classroom.rev, title: classroom.topic, pieces };
}
