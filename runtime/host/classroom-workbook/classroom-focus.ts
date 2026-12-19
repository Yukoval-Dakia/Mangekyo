import { isDeepStrictEqual } from 'node:util';
import { parseMkx, sampleMkxMetrics, type MkxNode, type MkxTrial } from '@mangekyo/presentation-runtime/mkx';
import { factId, readAvailable, stableId, type FactId, type ReadTransaction, type Revision } from '@mangekyo/kernel';
import classroom from '@mangekyo/module-activity/facts/classroom';
import { interactiveCheck, interactiveCheckType } from '@mangekyo/module-activity/views/interactive-check';
import { readClassroomCarePause } from '@mangekyo/module-activity/views/classroom-care-pause';
import { evaluateCrisisSupport } from '@mangekyo/teaching/crisis-support';
import { slotType, teachingRead } from '../core/identity.ts';
import { listMemoryHolds } from '../knowledge/memory-holds.ts';

// Describe the presentation, never run it or serialize simulator code. A
// binding and its initial value don't witness a learner's current gesture.
function diagramDefinition(node: MkxNode): unknown {
  if (node.kind === 'text') return node.text;
  if (node.kind === 'expr') return { expr: node.expr };
  const { tag, attrs, children } = node;
  return { tag, ...(Object.keys(attrs).length && { attrs }), ...(children.length && { children: children.map(diagramDefinition) }) };
}

export async function handoutCare(tx: ReadTransaction, sessionId: FactId, topic: string) {
  const { rows: [pause] } = await readClassroomCarePause(tx, slotType, sessionId);
  const topicCrisis = evaluateCrisisSupport(topic) !== undefined;
  return { paused: topicCrisis || pause?.any === true, hideTopic: topicCrisis || pause?.start === true };
}

// A chat turn pins the displayed handout. The mutable room can move on while
// the turn is queued. The answer needs its own current teaching authority.
export async function readClassroomFocus(
  tx: ReadTransaction, sessionId: FactId, blockId: string, handoutRev: Revision, trial?: MkxTrial,
  use: 'chat' | 'distill' = 'chat',
) {
  const reader = teachingRead(tx);
  const roomId = factId(stableId('classroom', sessionId));
  const held = await listMemoryHolds(tx);
  if (held.has(roomId)) return;
  const room = await readAvailable(() => reader.fact(roomId, { mode: 'pinned', rev: handoutRev }));
  if (room?.type !== classroom.type) return;
  const state = classroom.schema.parse(room.value);
  if (state.sessionId !== sessionId || (use === 'chat' && state.status !== 'active')) return;
  const block = state.handout?.blocks.find(b => b.id === blockId);
  if (!block || (block.status !== 'presented' && block.status !== 'answered')) return;
  const pinned = [room];
  const offer = block.teachBack && !(await handoutCare(tx, sessionId, state.topic)).paused;
  const common = {
    title: block.title, status: block.status,
    ...(offer && { teachBack: block.teachBack }),
  };
  if (block.kind === 'explanation') {
    return { pinned, data: { ...common, blockId, handoutRev, excerpt: block.markdown } };
  }
  if (block.kind === 'mkx') {
    const diagram = parseMkx(block.source, { mode: 'presentation' });
    if (diagram.errors.length)
      return { pinned, data: { ...common, blockId, handoutRev, diagram: 'summary_only', currentSettings: 'unknown', excerpt: block.fallback } };
    const measurements = sampleMkxMetrics(diagram, trial);
    const excerpt = JSON.stringify(diagram.children.map(diagramDefinition));
    return { pinned, data: {
      ...common, blockId, handoutRev, diagram: 'initial_definition', currentSettings: 'unknown', summary: block.fallback, excerpt,
      ...(measurements && { measurements: { ref: blockId, rev: handoutRev, ...measurements } }),
    } };
  }
  if (block.kind === 'artifact') {
    const excerpt = block.view.fallback;
    return typeof excerpt === 'string' && excerpt.trim()
      ? { pinned, data: { ...common, blockId, handoutRev, diagram: 'summary_only', currentSettings: 'unknown', excerpt } }
      : undefined;
  }
  if (block.kind !== 'question') return;
  const { questionRef, submissionRef, answerState } = block;
  if (questionRef.source !== 'inline') {
    if (held.has(questionRef.id)) return;
    const source = await readAvailable(() => reader.fact(questionRef.id, { mode: 'pinned', rev: questionRef.rev }));
    if (!source) return;
    pinned.push(source);
  }
  // The public answered projection also contains expected and explanation.
  // Only select the learner-facing question here, even after submission.
  const { prompt, choices } = block.snapshot;
  const data = { ...common, prompt, ...(choices && { choices }) };
  if (block.status !== 'answered') return { pinned, data };
  const unavailable = { pinned, data: { ...data, submission: 'unavailable' } };
  if (!submissionRef || !answerState || held.has(submissionRef.id)) return unavailable;
  const receipt = await readAvailable(() => reader.fact(submissionRef.id, { mode: 'following' }));
  if (receipt?.type !== interactiveCheckType || receipt.ref.rev !== submissionRef.rev) return unavailable;
  const check = interactiveCheck(receipt.value);
  const expected = { answers: [{ slotId: 'answer', path: '', value: { kind: 'text', value: answerState.answer } }] };
  if (check.checkId !== submissionRef.id || check.sessionId !== sessionId || check.occurredAt !== answerState.submittedAt ||
      !isDeepStrictEqual(check.response, expected)) return unavailable;
  return {
    pinned, receipt,
    data: { ...data, submission: { answer: answerState.answer, outcome: check.outcome, helped: Boolean(block.helpExposed) } },
  };
}
