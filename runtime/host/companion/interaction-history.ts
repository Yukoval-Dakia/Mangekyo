import {
  factId, listFactIds, readAvailable, readCommandsLog, readFactCommandBirth, readFactRevHistory,
  readInteractiveCheckEvidence, readTurnStreamEvents, type ExternalSourceCheck, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { classroomCommand } from '@mangekyo/module-activity/views/classroom-values';
import { interactiveCheck, interactiveCheckType, recordInteractiveCheck } from '@mangekyo/module-activity/views/interactive-check';
import { studyTurnType } from '@mangekyo/module-activity/views/turn-values';
import { asRecords, optionalRecord, recordAt, tryOr } from '@mangekyo/module-activity/views/validation';
import { workspaceGrantChecker } from '../core/harness.ts';
import { purpose } from '../core/identity.ts';
import { teachingTurnAllowed } from '../core/reading.ts';
import { listMemoryHolds } from '../knowledge/memory-holds.ts';
import { resolveTurnAuthority, type SessionTurnView } from '../knowledge/session-history.ts';

// Classroom studyTurn.answer contains private handout context. Only the original command has the learner's message alone.
export async function interactionUserMessage(tx: ReadTransaction, turn: SessionTurnView, receiptTurns: ReadonlySet<string>) {
  if (turn.submission.classroom?.mode !== 'chat' || !receiptTurns.has(turn.id)) return turn.submission.answer;
  const birth = await readFactCommandBirth(tx, factId(turn.id), { rev: 1, commandTypes: [classroomCommand] });
  const input = recordAt(birth?.commandInput, 'input');
  return input?.op === 'chat' && input.turnId === turn.id && typeof input.message === 'string' ? input.message : null;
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
  return await resolveTurnAuthority(tx, turn.id, turn.submission, stream?.manifest, allowed, grant, check, 'publish') === 'authorized';
}

export async function sessionInteractionReceipts(
  tx: ReadTransaction, session: string, timeline: readonly SessionTurnView[], check: ExternalSourceCheck,
) {
  if (timeline.some(turn => turn.submission.turnOnly) || !timeline.length) return [];
  const rows = (await readInteractiveCheckEvidence(tx, timeline.map(turn => turn.id), purpose))
    .filter(row => optionalRecord(row.data)?.sessionId === session);
  if (!rows.length) return [];

  // Classroom handout submissions share the same fact type, session and turn. Verify command provenance in bulk.
  const births = await readFactRevHistory(tx, { factIds: rows.map(row => row.id), rev: 1 });
  const commands = await readCommandsLog(tx, {
    ids: births.map(row => row.commandId), states: ['done'], types: [recordInteractiveCheck],
  });
  const recorded = new Set(commands.map(row => row.id));
  const probes = new Set(births.filter(row => recorded.has(row.commandId)).map(row => row.factId));
  if (!probes.size) return [];
  const held = await listMemoryHolds(tx);
  const allowed = new Set<string>(await listFactIds(tx, { types: [studyTurnType], purpose, jsonField: ['sessionId', session] }));
  if (!allowed.has(session) || held.has(session)) return [];

  const last = timeline.at(-1);
  const visible = new Set(timeline.filter(turn =>
    turn.status === 'ready' && turn.feedback && turn.feedback.action !== 'reply_unavailable',
  ).map(turn => turn.id));
  if (last?.status === 'pending' && allowed.has(last.id) && await pendingReadable(tx, last, check)) visible.add(last.id);

  // Creation ticks preserve the order of multiple prompts even when their wall times coincide.
  return [...rows].reverse().flatMap(row => {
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
}
