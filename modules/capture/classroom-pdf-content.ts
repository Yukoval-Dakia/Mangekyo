import { isRecord, validateArtifact, type Artifact, type ViewNode } from '@mangekyo/kernel';
import type { PdfContent, PdfDiagram, PdfPrintPiece } from './anchored-pdf.ts';

type PrintSnapshot = {
  readonly classroom: { readonly sessionId: string; readonly topic: string; readonly rev: number; readonly carePause?: true;
    readonly handout?: { readonly blocks: readonly unknown[] };
    readonly steps: readonly { readonly status: string; readonly turnId?: string; readonly id: string; readonly title: string }[] };
  readonly session: unknown;
};
type Range = Extract<ViewNode, { kind: 'range' }>;
type Scene = Extract<ViewNode, { kind: 'scene' }>;
type Mount = { readonly view: Artifact; readonly saved: ReadonlyMap<string, Record<string, unknown>> };
const prose = (text: string): PdfContent => ({ kind: 'text', text });
const list = (value: unknown): readonly unknown[] => Array.isArray(value) ? value : [];

function linePlot(values: readonly number[], domain: readonly number[]): PdfDiagram {
  const low = Math.min(...values), high = Math.max(...values);
  const start = domain[0], end = domain.at(-1);
  const point = (y: number, index: number) => {
    const x = domain[index];
    const offset = x !== undefined && start !== undefined && end !== undefined && end !== start ? (x - start) / (end - start) : 0.5;
    return [0.07 + 0.86 * offset, 0.92 - 0.84 * (y - low) / (high - low || 1)] as const;
  };
  const points = values.map(point);
  return { lines: points.flatMap(([x, y], index) => {
    const next = points[index + 1];
    return next ? [[x, y, ...next] as const] : [];
  }), labels: [] };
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
      for (const [id, answer] of Object.entries(entry.answers)) {
        if (isRecord(answer)) saved.set(id, answer);
      }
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
    typeof value === 'number' ? value : value.values[read(value.source).index] ?? 0;
  for (const item of scene.objects) {
    switch (item.kind) {
      case 'line':
        if (item.stroke !== 'none') trace(item.points);
        break;
      case 'polygon': {
        const first = item.points[0];
        if (first && (item.stroke !== 'none' || item.fill !== 'none')) trace([...item.points, first]);
        break;
      }
      case 'rect': {
        if (item.stroke === 'none' && item.fill === 'none') break;
        const x = position(item.x), y = position(item.y), right = x + item.width, bottom = y + position(item.height);
        trace([{ x, y }, { x: right, y }, { x: right, y: bottom }, { x, y: bottom }, { x, y }]);
        break;
      }
      case 'label':
        label(item.x, item.y, item.text);
        break;
      case 'reading':
        label(item.x, item.y, read(item.source).text);
        break;
      case 'stepTarget':
        label(item.x, item.y, item.label);
        break;
    }
  }
  return { lines, labels };
}

function printMount({ view, saved }: Mount): PdfContent[] {
  const ranges = new Map(view.sections.flatMap(section => section.nodes.flatMap(node =>
    node.kind === 'range' ? [[node.id, node] as const] : [])));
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
      case 'compare': return [prose(node.label)]; // The mounted comparison can still be prediction-gated.
      case 'asset': case 'listen': case 'shadow': case 'stepControl': return [prose(node.label)];
      case 'action': return [];
    }
  };
  return [prose(view.title), ...view.sections.flatMap(section => [prose(section.title), ...section.nodes.flatMap(printNode)])];
}

export function classroomPdfContent({ classroom, session }: PrintSnapshot) {
  if (!isRecord(session) || session.id !== classroom.sessionId) return undefined;
  const turns = list(session.turns).filter(isRecord);
  if (classroom.carePause || turns.some(turn => isRecord(turn.carePause) && (turn.carePause.triggered || turn.carePause.active)))
    return undefined;
  const pieces: PdfPrintPiece[] = [];
  // MAN-32 seam: Classroom 2.0 live handout blocks are the print source of truth when
  // present (their ids match step ids, so mounted artifacts still attach through the
  // legacy step turn lookup below); legacy rooms without a handout fall back to steps.
  const handoutBlocks = classroom.handout && Array.isArray(classroom.handout.blocks)
    ? classroom.handout.blocks.filter(isRecord)
    : undefined;
  const printableHandout = handoutBlocks?.filter(block =>
    block.status === 'presented' || block.status === 'answered');
  if (printableHandout?.length) {
    for (const block of printableHandout) {
      if (typeof block.id !== 'string' || typeof block.title !== 'string') continue;
      const step = classroom.steps.find(item => item.id === block.id);
      const content: PdfContent[] = [];
      if (block.kind === 'explanation' && typeof block.markdown === 'string' && block.markdown.trim()) {
        content.push(prose(block.markdown));
      } else if (block.kind === 'question' && isRecord(block.snapshot) && typeof block.snapshot.prompt === 'string') {
        content.push(prose(block.snapshot.prompt));
        if (isRecord(block.answerState)) {
          const { answer, result, expected } = block.answerState;
          if (typeof answer === 'string' && answer.trim()) content.push(prose(`作答：${answer}`));
          if (typeof result === 'string') {
            const verdict = { correct: '正确', incorrect: '待订正', partial: '部分正确', 'self-check': '自评' }[result] ?? result;
            content.push(prose(`结果：${verdict}${typeof expected === 'string' && expected.trim() ? ` · 参考：${expected}` : ''}`));
          }
        }
      }
      const turn = step?.turnId ? turns.find(item => item.turnId === step.turnId) : undefined;
      if (!content.length && typeof turn?.message === 'string' && turn.message) content.push(prose(turn.message));
      if (step?.turnId) {
        const visible = session.status === 'pending' && session.currentTurnId === step.turnId
          ? [...list(turn?.artifacts), ...list(session.artifacts)] : turn?.artifacts;
        content.push(...mounts(visible, classroom.sessionId, step.turnId));
      }
      pieces.push({ itemId: block.id, blockId: block.id, text: block.title, pdfContent: content });
    }
    return { rev: classroom.rev, title: classroom.topic, pieces };
  }
  for (const step of classroom.steps) {
    if (step.status !== 'active' && step.status !== 'presented') continue;
    const turn = turns.find(turn => turn.turnId === step.turnId);
    const content = typeof turn?.message === 'string' && turn.message ? [prose(turn.message)] : [];
    if (step.turnId) {
      const visible = session.status === 'pending' && session.currentTurnId === step.turnId
        ? [...list(turn?.artifacts), ...list(session.artifacts)] : turn?.artifacts;
      content.push(...mounts(visible, classroom.sessionId, step.turnId));
    }
    pieces.push({ itemId: step.id, blockId: step.id, text: step.title, pdfContent: content });
  }
  return { rev: classroom.rev, title: classroom.topic, pieces };
}
