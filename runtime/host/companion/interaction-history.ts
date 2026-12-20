import {
  factId, listFactIds, readAvailable, readCommandsLog, readFactCommandBirth, readFactRevHistory,
  readInteractiveCheckEvidence, readTurnStreamEvents, type ExternalSourceCheck, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { classroomCommand, classroomType } from '@mangekyo/module-activity/views/classroom-values';
import {
  interactiveCheck, recordInteractiveCheck,
} from '@mangekyo/module-activity/views/interactive-check';
import { studyTurnType } from '@mangekyo/module-activity/views/turn-values';
import { asRecords, optionalRecord, recordAt, tryOr } from '@mangekyo/module-activity/views/validation';
import { workspaceGrantChecker } from '../core/harness.ts';
import { purpose, teachingRead, ulidExact } from '../core/identity.ts';
import { teachingTurnAllowed } from '../core/reading.ts';
import { listMemoryHolds } from '../knowledge/memory-holds.ts';
import { resolveTurnAuthority, type SessionTurnView } from '../knowledge/session-history.ts';

export type ClassroomUserMessageAccess = {
  readonly turns: ReadonlySet<string>;
  readonly held: ReadonlySet<string>;
};

// Classroom studyTurn.answer contains private handout context. Only the original command has the learner's message.
export async function interactionUserMessage(
  tx: ReadTransaction,
  turn: SessionTurnView,
  access: ClassroomUserMessageAccess,
) {
  if (turn.submission.classroom?.mode !== 'chat') return turn.submission.answer;
  if (!access.turns.has(turn.id) || access.held.has(turn.id)) return null;
  const birth = await readFactCommandBirth(tx, factId(turn.id), {
    rev: 1, factType: studyTurnType, commandTypes: [classroomCommand],
  });
  if (optionalRecord(birth?.data)?.sessionId !== turn.submission.sessionId) return null;
  const input = recordAt(birth?.commandInput, 'input');
  if (
    input?.op !== 'chat' || input.turnId !== turn.id ||
    typeof input.message !== 'string' || !input.message.trim() ||
    typeof input.id !== 'string' || !ulidExact.test(input.id) || access.held.has(input.id)
  ) return null;
  const room = await readAvailable(() => teachingRead(tx).fact(factId(input.id as string), { mode: 'following' }));
  if (!room || room.type !== classroomType) return null;
  if (optionalRecord(room.value)?.sessionId !== turn.submission.sessionId) return null;
  return input.message;
}

function answerSummary(row: Record<string, unknown>, labels?: readonly string[] | null) {
  const answer = optionalRecord(row.value);
  const value = answer?.value;
  if (answer?.kind === 'text' && typeof value === 'string') return value;
  if (answer?.kind === 'numeric' && (typeof value === 'string' || typeof value === 'number')) {
    return String(value) + (typeof answer.unit === 'string' ? ' ' + answer.unit : '');
  }
  const data = answer?.kind === 'structured' ? optionalRecord(value) : undefined;
  if (data?.kind === 'point' && typeof data.x === 'number' && typeof data.y === 'number') return `(${data.x}, ${data.y})`;
  if ((data?.kind === 'selection' || data?.kind === 'order') && Array.isArray(data.ids) &&
      data.ids.every(id => typeof id === 'string')) {
    if (data.kind === 'order') return labels ? '排序：' + labels.join(' → ') : `已排序 ${data.ids.length} 项`;
    if (labels) return '已选：' + labels.join('、');
    return data.ids.length ? `已选 ${data.ids.length} 项` : '未选中任何项';
  }
  return '仅保留作答记录';
}

async function pendingReadable(tx: ReadTransaction, turn: SessionTurnView, check: ExternalSourceCheck) {
  const grant = workspaceGrantChecker(tx);
  const allowed = await readAvailable(() => teachingTurnAllowed(tx, turn.submission, grant));
  if (!allowed) return false;
  const [stream] = await readTurnStreamEvents(tx, { turnId: turn.id, ifTableMissing: 'empty' });
  const verdict = await resolveTurnAuthority(
    tx, turn.id, turn.submission, stream?.manifest, allowed, grant, check, 'publish',
  );
  return verdict === 'authorized';
}

export async function sessionInteractionView(
  tx: ReadTransaction, session: string, timeline: readonly SessionTurnView[], check: ExternalSourceCheck,
) {
  const empty = {
    receipts: [] as {
      turnId: string; checkId: string; promptSummary: string;
      state: 'submitted' | 'skipped'; answers: string[];
    }[],
    chatMessageAccess: { turns: new Set<string>(), held: new Set<string>() } as ClassroomUserMessageAccess,
  };
  if (timeline.some(turn => turn.submission.turnOnly) || !timeline.length) return empty;
  const held = await listMemoryHolds(tx);
  const allowed = new Set<string>(
    await listFactIds(tx, { types: [studyTurnType], purpose, jsonField: ['sessionId', session] }),
  );
  if (!allowed.has(session) || held.has(session)) return empty;

  const readyVisible = new Set(timeline.filter(turn =>
    turn.status === 'ready' && turn.feedback && turn.feedback.action !== 'reply_unavailable' &&
    allowed.has(turn.id) && !held.has(turn.id),
  ).map(turn => turn.id));
  const chatTurns = new Set(
    timeline
      .filter(turn => turn.submission.classroom?.mode === 'chat' && readyVisible.has(turn.id))
      .map(turn => turn.id),
  );

  const rows = (await readInteractiveCheckEvidence(tx, timeline.map(turn => turn.id), purpose))
    .filter(row => optionalRecord(row.data)?.sessionId === session);
  if (!rows.length) return { receipts: empty.receipts, chatMessageAccess: { turns: chatTurns, held } };

  // Classroom handout submissions share the same fact type, session and turn. Verify command provenance in bulk.
  const births = await readFactRevHistory(tx, { factIds: rows.map(row => row.id), rev: 1 });
  const commands = await readCommandsLog(tx, {
    ids: births.map(row => row.commandId), states: ['done'], types: [recordInteractiveCheck],
  });
  const recorded = new Set(commands.map(row => row.id));
  const probes = new Set(births.filter(row => recorded.has(row.commandId)).map(row => row.factId));
  if (!probes.size) return { receipts: empty.receipts, chatMessageAccess: { turns: chatTurns, held } };

  const visible = new Set(readyVisible);
  const last = timeline.at(-1);
  if (last?.status === 'pending' && allowed.has(last.id) && !held.has(last.id) &&
      await pendingReadable(tx, last, check)) {
    visible.add(last.id);
  }

  // Creation ticks preserve the order of multiple prompts even when their wall times coincide.
  const receipts = [...rows].reverse().flatMap(row => {
    if (!probes.has(row.id) || held.has(row.id)) return [];
    const entry = tryOr(() => interactiveCheck(row.data));
    if (!entry || entry.checkId !== row.id || entry.sessionId !== session || !entry.turnId ||
        !allowed.has(entry.turnId) || !visible.has(entry.turnId) || held.has(entry.turnId)) return [];
    const { turnId, checkId, promptSummary } = entry;
    const skipped = entry.outcome === 'skipped';
    const answers = skipped ? [] : asRecords(optionalRecord(entry.response)?.answers)
      .map((answer, index) => answerSummary(answer, entry.answerLabels?.[index]));
    return [{ turnId, checkId, promptSummary, state: skipped ? 'skipped' as const : 'submitted' as const, answers }];
  });
  for (const receipt of receipts) chatTurns.add(receipt.turnId);
  return { receipts, chatMessageAccess: { turns: chatTurns, held } };
}

export async function sessionInteractionReceipts(
  tx: ReadTransaction, session: string, timeline: readonly SessionTurnView[], check: ExternalSourceCheck,
) {
  return (await sessionInteractionView(tx, session, timeline, check)).receipts;
}
