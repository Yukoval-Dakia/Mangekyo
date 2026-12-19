import {
  commandId, factId, listFactIds, mapKernelError, readAvailable,
  type CommandHooks, type CommandRequest, type Db, type FactId, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { syncTeachingGraph } from '../knowledge/teaching-cascade.ts';
import { assertUnburned } from '@mangekyo/kernel/host-api';
import { asRecords, optionalRecord, recordAt, tryOr } from '@mangekyo/module-activity/views/validation';
import { readActivityFactHeads } from '@mangekyo/module-activity/views/evidence-read';
import { classroomFact, classroomType } from '@mangekyo/module-activity/views/classroom-values';
import { classroomPaperId, unansweredHandoutQuestions } from '@mangekyo/module-activity/views/classroom-handout';
import {
  arithmeticPracticePaperId, openSealedPractice, practiceCustodyId, readPracticeCustody
} from '@mangekyo/module-activity/views/sealed-practice';
import { releasePracticeFeedbackCommand, sealedPracticePurpose } from '@mangekyo/module-activity/views/practice-custody-values';
import type { LoadedModule } from '@mangekyo/kernel/host-api';
import { saveWorkbookPaperCommand, workbookRequestId } from '@mangekyo/module-activity/views/workbook-values';
import { randomInt } from 'node:crypto';
import {
  arithmeticBounds, arithmeticPractice, arithmeticQuestionId, independentArithmeticV1, openArithmeticPractice
} from '@mangekyo/module-content/views/arithmetic-practice';
import { assetType } from '@mangekyo/module-content/views/asset-contract';
import { findPriorPractice, isPracticeIdUnavailable, parsePracticeAdmission } from '@mangekyo/module-content/views/generated-practice';
import { saveQuestionCommand } from '../knowledge/authoring.ts';
import { parseRequest, purpose, RequestError, stableId, storageRead, studioHost, ulidExact } from '../core/index.ts';
import { grantsPurpose, isPositiveInt } from './shared.ts';

const unavailable = () => new RequestError(404, '找不到当前可用的封闭练习。');
const asObj = (value: unknown) => optionalRecord(value) ?? {};
const asStr = (v: unknown) => (typeof v === 'string' ? v : undefined);
const questionRefIds = (list: unknown) =>
  asRecords(list).map(q => recordAt(q, 'sourceQuestionRef')?.id).filter((id): id is string => typeof id === 'string' && !!id);
const BASE_SEAL_TYPES = [
  'activity.practiceCustody', 'activity.workbookPaper', 'activity.workbookAttempt',
  'activity.retentionPosttest', 'activity.retentionPaper', 'activity.retentionPosttestSubmission',
] as const;

async function readActiveFactData(tx: ReadTransaction, ids: readonly FactId[], filterUlids = true) {
  const heads = await readActivityFactHeads(tx, filterUlids ? ids.filter(id => ulidExact.test(id)) : ids);
  return [...heads.values()].filter(row => row.retractedRev === null).map(row => ({ ...row, data: asObj(row.currentData) }));
}

function classroomHasUnansweredTarget(
  classrooms: readonly { id: FactId; data: Record<string, unknown> }[], targets: ReadonlySet<string>,
): boolean {
  for (const row of classrooms) {
    const room = tryOr(() => classroomFact(row.data));
    if (room?.status !== 'active' || !room.handout) continue;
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
  const requested = new Set(ids);
  const targets = new Set(requested);
  const sealTypes = includeClassroom ? [...BASE_SEAL_TYPES, classroomType] : BASE_SEAL_TYPES;
  const candidates = new Set(await listFactIds(tx, { types: sealTypes }));
  const active = await readActiveFactData(tx, [...new Set([...candidates, ...ids as FactId[]])], filterUlids);
  for (const { id, type, data } of active) {
    if (!requested.has(id)) continue;
    const paper = asObj(data.paper);
    const links = [data.paperId, data.questionId, data.materialId, paper.id];
    if (includeClassroom) links.push(data.sessionId);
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
  const facts = Map.groupBy(active.filter(row => candidates.has(row.id)), row => row.type);
  const ofType = (type: string) => facts.get(type) ?? [];
  const attemptedWorkbooks = new Set(ofType('activity.workbookAttempt').map(a => asStr(a.data.paperId)).filter(Boolean));
  const submitted = new Set(ofType('activity.retentionPosttestSubmission').map(s => asStr(s.data.paperId)).filter(Boolean));
  const paperMap = new Map<string, Record<string, unknown>>(
    [...ofType('activity.workbookPaper'), ...ofType('activity.retentionPaper')].map(p => [p.id, p.data]),
  );
  const posttests = ofType('activity.retentionPosttest').map(({ id, data }) => ({ id, pid: asStr(asObj(data.paper).id) }));
  const completedPapers = new Set(posttests.filter(pt => submitted.has(pt.id)).map(pt => pt.pid));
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
    posttests.some(({ id, pid }) =>
      !submitted.has(id) && !(pid && submitted.has(pid)) &&
        (targets.has(id) || Boolean(pid && (targets.has(pid) || hasQuestionTarget(paperMap.get(pid)?.questions)))),
    ) ||
    ofType('activity.retentionPaper').some(
      rp => !submitted.has(rp.id) && !completedPapers.has(rp.id) &&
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

export { isPracticeWorkbookTx as isPracticeWorkbook } from '@mangekyo/module-activity/views/workbook-operations';
export const sealedPracticePaper = (tx: ReadTransaction, id: FactId) => readAvailable(() => openSealedPractice(storageRead(tx), id));

async function resolvePracticeAdmission(
  tx: ReadTransaction, command: string, requested: ReturnType<typeof parsePracticeAdmission>,
) {
  if (!('generate' in requested)) return requested;
  const prior = await findPriorPractice(tx, commandId(command));
  const { operation } = requested;
  if (prior) {
    const previous = prior.practice ? arithmeticPractice(prior.practice) : undefined;
    if (!previous || previous.generation !== independentArithmeticV1 || previous.operation !== operation) {
      throw new RequestError(409, '上次提交的是另一份练习，请刷新后重试。');
    }
    return previous;
  }
  const [minimum, upper] = arithmeticBounds(operation);
  for (let attempt = 0; attempt < 4; attempt++) {
    const practice = arithmeticPractice({
      operation, generation: independentArithmeticV1,
      left: randomInt(minimum, upper), right: randomInt(minimum, upper),
    });
    const id = await arithmeticQuestionId(practice);
    if (!await isPracticeIdUnavailable(tx, id)) return practice;
  }
  throw new RequestError(503, '暂时无法生成新的练习，请重试。');
}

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
        const practice = await resolvePracticeAdmission(tx, command, requested);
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
          throw mapKernelError(error, { duplicate_command: () => new RequestError(409, '上次提交的是另一份练习，请刷新后重试。') });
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
        if (allowed) await syncTeachingGraph(db, tx, hooks, factId(current.id), result.commandId);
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
