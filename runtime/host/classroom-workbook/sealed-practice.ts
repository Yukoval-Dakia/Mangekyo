import {
  commandId, factId, listFactIds, listFactsStatus, mapKernelError, readAvailable, readCurrentFactValues,
  type CommandHooks, type CommandRequest, type Db, type FactId, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { assertUnburned } from '../../../kernel/src/lifecycle.ts';
import type { LoadedModule } from '../../../kernel/src/loader.ts';
import { classroomFact, classroomType } from '@mangekyo/module-activity/views/classroom-values';
import { classroomPaperId, unansweredHandoutQuestions } from '@mangekyo/module-activity/views/classroom-handout';
import { arithmeticPracticePaperId, openSealedPractice, practiceCustodyId, readPracticeCustody } from '@mangekyo/module-activity/views/sealed-practice';
import { releasePracticeFeedbackCommand, sealedPracticePurpose } from '@mangekyo/module-activity/views/practice-custody-values';
import { saveWorkbookPaperCommand, workbookRequestId } from '@mangekyo/module-activity/views/workbook-values';
import { arithmeticQuestionId, openArithmeticPractice } from '@mangekyo/module-content/views/arithmetic-practice';
import { assetType } from '@mangekyo/module-content/views/asset-contract';
import { parsePracticeAdmission, PracticeAdmissionError, resolvePracticeAdmission } from '@mangekyo/module-content/views/generated-practice';
import { saveQuestionCommand } from '@mangekyo/module-content/views/question-writes';
import { parseRequest, purpose, RequestError, stableId, storageRead, studioHost, ulidExact } from '../core/index.ts';
import { grantsPurpose, isPositiveInt } from './shared.ts';

const unavailable = () => new RequestError(404, '找不到当前可用的封闭练习。');
const asObj = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const asStr = (v: unknown) => (typeof v === 'string' ? v : undefined);
const questionRefIds = (list: unknown): string[] =>
  Array.isArray(list)
    ? list
        .map(q => asStr((q as { sourceQuestionRef?: { id?: unknown } } | null)?.sourceQuestionRef?.id))
        .filter((id): id is string => Boolean(id))
    : [];
const BASE_SEAL_TYPES = [
  'activity.practiceCustody', 'activity.workbookPaper', 'activity.workbookAttempt',
  'activity.retentionPosttest', 'activity.retentionPaper', 'activity.retentionPosttestSubmission',
] as const;

async function readActiveFactData(tx: ReadTransaction, ids: readonly FactId[], filterUlids = true) {
  const valid = filterUlids ? ids.filter(id => ulidExact.test(id)) : ids;
  if (!valid.length) return [] as { id: FactId; type: string; data: Record<string, unknown> }[];
  const [statuses, values] = await Promise.all([listFactsStatus(tx, valid), readCurrentFactValues(tx, valid)]);
  const valMap = new Map(values.map(v => [v.id, asObj(v.value)]));
  return statuses.filter(s => s.retractedRev === null).map(s => ({ id: s.id, type: s.type, data: valMap.get(s.id) ?? {} }));
}

function classroomHasUnansweredTarget(
  classrooms: readonly { id: FactId; data: Record<string, unknown> }[], targets: ReadonlySet<string>,
): boolean {
  for (const row of classrooms) {
    let room: ReturnType<typeof classroomFact>;
    try { room = classroomFact(row.data); } catch { continue; }
    if (room.status !== 'active' || !room.handout) continue;
    const unanswered = unansweredHandoutQuestions(room.handout);
    if (!unanswered.length) continue;
    if (targets.has(row.id) || targets.has(room.sessionId)) return true;
    for (const b of unanswered) {
      if (targets.has(b.id) || targets.has(b.questionRef.id) || targets.has(classroomPaperId(row.id, b.id))) return true;
    }
  }
  return false;
}

export async function hasUnansweredClassroomQuestion(tx: ReadTransaction, ids: readonly string[]): Promise<boolean> {
  if (!ids.length) return false;
  const classrooms = await readActiveFactData(tx, await listFactIds(tx, { types: [classroomType] }));
  return classroomHasUnansweredTarget(classrooms, new Set<string>(ids));
}

export async function sealedAssessment(
  tx: ReadTransaction, ids: readonly string[], options: { includeClassroom?: boolean; filterUlids?: boolean } = {},
): Promise<boolean> {
  if (!ids.length) return false;
  const includeClassroom = options.includeClassroom ?? true;
  const filterUlids = options.filterUlids ?? true;
  const targets = new Set<string>(ids);
  for (const { id, type, data } of await readActiveFactData(tx, ids as FactId[], filterUlids)) {
    const paper = asObj(data.paper);
    const links = includeClassroom
      ? [data.paperId, data.questionId, data.materialId, data.sessionId, paper.id]
      : [data.paperId, data.questionId, data.materialId, paper.id];
    for (const c of links) if (typeof c === 'string') targets.add(c);
    if (includeClassroom && type === classroomType) {
      try {
        const room = classroomFact(data);
        targets.add(room.sessionId);
        for (const b of unansweredHandoutQuestions(room.handout)) {
          targets.add(b.id);
          targets.add(b.questionRef.id);
          targets.add(classroomPaperId(id, b.id));
        }
      } catch {
      }
    }
    const list = type === 'activity.workbookPaper' || type === 'activity.retentionPaper'
      ? data.questions
      : type === 'activity.workbookAttempt' || type === 'activity.retentionPosttestSubmission' ? paper.questions : undefined;
    for (const refId of questionRefIds(list)) targets.add(refId);
  }
  const sealTypes = includeClassroom ? [...BASE_SEAL_TYPES, classroomType] : BASE_SEAL_TYPES;
  const facts = await readActiveFactData(tx, await listFactIds(tx, { types: sealTypes }), filterUlids);
  if (!facts.length) return false;
  const ofType = (type: string) => facts.filter(f => f.type === type);
  const attemptedWorkbooks = new Set(ofType('activity.workbookAttempt').map(a => asStr(a.data.paperId)).filter(Boolean));
  const submitted = new Set(ofType('activity.retentionPosttestSubmission').map(s => asStr(s.data.paperId)).filter(Boolean));
  const paperMap = new Map<string, Record<string, unknown>>(
    [...ofType('activity.workbookPaper'), ...ofType('activity.retentionPaper')].map(p => [p.id, p.data]),
  );
  const posttests = ofType('activity.retentionPosttest');
  const hasQuestionTarget = (questions: unknown) => questionRefIds(questions).some(q => targets.has(q));
  return (
    ofType('activity.practiceCustody').some(
      c => c.data.kind === 'sealed' &&
        (targets.has(asStr(asObj(c.data.paper).id) ?? '') || targets.has(asStr(asObj(c.data.question).id) ?? '')),
    ) ||
    ofType('activity.workbookPaper').some(
      p => !attemptedWorkbooks.has(p.id) &&
        (targets.has(p.id) || targets.has(asStr(p.data.materialId) ?? '') || hasQuestionTarget(p.data.questions)),
    ) ||
    posttests.some(pt => {
      const pid = asStr(asObj(pt.data.paper).id);
      return !submitted.has(pt.id) && !(pid && submitted.has(pid)) &&
        (targets.has(pt.id) || Boolean(pid && targets.has(pid)) || Boolean(pid && hasQuestionTarget(paperMap.get(pid)?.questions)));
    }) ||
    ofType('activity.retentionPaper').some(
      rp => !submitted.has(rp.id) && !posttests.some(pt => asStr(asObj(pt.data.paper).id) === rp.id && submitted.has(pt.id)) &&
        (targets.has(rp.id) || hasQuestionTarget(rp.data.questions)),
    ) ||
    (includeClassroom && classroomHasUnansweredTarget(ofType(classroomType), targets))
  );
}

async function readPracticeTeaching(tx: ReadTransaction, paper: FactId) {
  const found = await readAvailable(async () => {
    const read = storageRead(tx);
    const custody = await readPracticeCustody(read, await practiceCustodyId(paper));
    if (!custody || custody.value.paper.id !== paper) throw unavailable();
    const source = await read.fact(custody.value.question.id, { mode: 'following' });
    if (source.type !== assetType) throw unavailable();
    return { id: source.ref.id, rev: source.ref.rev, teaching: grantsPurpose(source.purpose, 'teaching') };
  });
  if (!found) throw unavailable();
  return found;
}

export const isPracticeWorkbook = async (tx: ReadTransaction, paper: FactId) =>
  (await readPracticeCustody(storageRead(tx), await practiceCustodyId(paper)))?.value.paper.id === paper;
export const sealedPracticePaper = (tx: ReadTransaction, id: FactId) => readAvailable(() => openSealedPractice(storageRead(tx), id));

export function openPracticeAdmission(db: Db, content: LoadedModule, activity: LoadedModule, hooks: CommandHooks) {
  const host = studioHost(db);
  return {
    admit: (input: Record<string, unknown>, deletionWatermark: string) => {
      const { requestId: raw, allowTeaching, deletionWatermark: _, ...definition } = input;
      const { requestId, requested } = parseRequest(
        () => ({ requestId: workbookRequestId(raw), requested: parsePracticeAdmission(definition) }), '练习参数无效。',
      );
      if (allowTeaching !== undefined && typeof allowTeaching !== 'boolean') throw new RequestError(400, '题面伴学用途无效。');
      return host.lockedTx(async tx => {
        const command = commandId(stableId(sealedPracticePurpose, 'source-command', requestId));
        await assertUnburned(tx, 'command', [command]);
        const practice = await resolvePracticeAdmission(tx, command, requested).catch(error => {
          if (error instanceof PracticeAdmissionError) throw new RequestError(error.status, error.message);
          throw error;
        });
        const questionId = await arithmeticQuestionId(practice);
        const id = await arithmeticPracticePaperId(questionId);
        const custodyId = await practiceCustodyId(id);
        await assertUnburned(tx, 'fact', [id, questionId, custodyId]);
        const read = storageRead(tx);
        const prior = await readPracticeCustody(read, custodyId);
        const boundHandle = host.boundHandler([activity, content], hooks, tx, {
          bindCommandRead: (_tx, request, base) => (request.type === saveQuestionCommand ? read : base),
        });
        await boundHandle({
          purpose: allowTeaching ? purpose : 'storage', type: saveQuestionCommand, id: command, deletionWatermark,
          input: { id: questionId, arithmeticPractice: practice, ...(allowTeaching ? {} : { purpose: 'storage' }) },
        }).catch(error => {
          throw mapKernelError(error, { duplicate_command: () => new RequestError(409, '同一个请求标识已经用于不同练习。') });
        });
        if (!prior) {
          await boundHandle({
            purpose: 'storage', type: saveWorkbookPaperCommand,
            id: commandId(stableId(sealedPracticePurpose, 'reserve-paper', id)), deletionWatermark,
            input: { id, questionId, savedAt: new Date().toISOString(), condition: sealedPracticePurpose },
          });
        }
        if (!(await openArithmeticPractice(read, questionId, undefined, 'storage'))) throw unavailable();
        return { id, questionRef: { id: questionId, rev: prior?.value.question.rev ?? 1 }, path: '/papers/' + id };
      });
    },
    getTeaching: (id: string) => host.snapshot(tx => readPracticeTeaching(tx, factId(id))),
    teaching: (id: string, input: Record<string, unknown>) => {
      if (typeof input.allowed !== 'boolean' || !isPositiveInt(input.expectedRev)) throw new RequestError(400, '教学用途设置无效。');
      const { allowed, expectedRev } = input;
      return host.lockedTx(async tx => {
        const current = await readPracticeTeaching(tx, factId(id));
        if (current.rev !== expectedRev) throw new RequestError(409, '题面权限已在别处更新。请刷新后再试。');
        if (current.teaching === allowed) return current;
        const result = await host.boundHandler([content], hooks, tx)({
          purpose: 'storage', type: 'content.setQuestionTeaching',
          id: commandId(stableId(sealedPracticePurpose, 'teaching', current.id, String(expectedRev), String(allowed))),
          input: { id: current.id, expectedRev, allowed },
        });
        return { id: current.id, rev: result.wrote[0]?.rev ?? expectedRev, teaching: allowed };
      });
    },
  };
}

export function submitWithPracticeCustody(db: Db, activity: LoadedModule, hooks: CommandHooks, paperId: FactId, request: CommandRequest) {
  const host = studioHost(db);
  return host.lockedTx(async tx => {
    const custody = await readPracticeCustody(storageRead(tx), await practiceCustodyId(paperId));
    const boundHandle = host.boundHandler([activity], hooks, tx);
    if (custody?.value.kind === 'sealed') {
      if (!(await sealedPracticePaper(tx, paperId))) throw unavailable();
      await boundHandle({
        purpose: 'storage', type: releasePracticeFeedbackCommand,
        id: commandId(stableId(sealedPracticePurpose, 'release-feedback', paperId)),
        ...(request.deletionWatermark !== undefined && { deletionWatermark: request.deletionWatermark }),
        input: { custody: { id: custody.fact.ref.id, rev: custody.fact.ref.rev }, paper: { id: paperId, rev: 1 } },
      });
    }
    return boundHandle(request);
  });
}
