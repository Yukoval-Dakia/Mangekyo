import { defineCommand, factId, type FactId, type FactWrite, type JsonObject, type Revision } from '@mangekyo/kernel';
import {
  applyHandoutPatch,
  markHandoutBlocksDistilled,
  markHandoutQuestionHelpExposed,
  presentHandoutBlock,
  recordHandoutQuestionAnswer,
  replaceDegradedHandout,
  updateHandoutArtifactState,
} from './classroom/handout.ts';
import { transitionClassroom } from './classroom/transition.ts';
import { activeClassroomStep, ClassroomConflict, classroomPrompt, emptyClassroomStart } from '../views/classroom.ts';
import { readAuthorizedClassroom, type StudyTurnData } from '../views/classroom-command-read.ts';
import {
  buildFallbackHandout,
  buildHandoutFromDrafts,
  ClassroomValidationError,
  composeClassroomChatPrompt,
  type HandoutPatchOp,
} from '../views/classroom-handout.ts';
import {
  classroomCommand,
  classroomMutation,
  classroomOperations,
  classroomType,
  withHandout,
  type Classroom,
  type ClassroomOperation,
} from '../views/classroom-values.ts';
import { object } from '../views/study-values.ts';
import { studyTurn, studyTurnType } from '../views/turn-values.ts';
import { int32Revision, isNonEmptyString, optionalRecord } from '../views/validation.ts';
import { classroomCheckSummary, interactiveCheck, interactiveCheckType } from '../views/interactive-check.ts';

type ParsedClassroomCommand =
  | { readonly id: FactId; readonly op: 'start' | 'prep' }
  | { readonly id: FactId; readonly op: 'reprepare_handout'; readonly expectedRev: Revision }
  | {
      readonly id: FactId;
      readonly op: ClassroomOperation;
      readonly expectedRev: Revision;
      readonly note?: string;
      readonly turnId: FactId;
    }
  | {
      readonly id: FactId;
      readonly op: 'patch_handout';
      readonly expectedRev?: Revision;
      readonly expectedHandoutRev?: Revision;
      readonly expectedPresentedIds?: readonly string[];
      readonly expectedAnsweredIds?: readonly string[];
      readonly operations: readonly HandoutPatchOp[];
    }
  | { readonly id: FactId; readonly op: 'present_block'; readonly blockId: string }
  | {
      readonly id: FactId;
      readonly op: 'submit_block';
      readonly blockId: string;
      readonly answer: string;
      readonly requestId: string;
      readonly submissionId: FactId;
      readonly helpExposed: boolean;
    }
  | { readonly id: FactId; readonly op: 'block_state'; readonly blockId: string; readonly patch: JsonObject }
  | { readonly id: FactId; readonly op: 'resolve_plan' }
  | {
      readonly id: FactId; readonly op: 'distill_mark'; readonly blockId: string;
      readonly pageId: string; readonly companionId?: string;
    }
  | { readonly id: FactId; readonly op: 'chat'; readonly message: string; readonly blockId?: string; readonly turnId: FactId };

const ensureHandout = (state: Classroom) =>
  state.handout ?? buildFallbackHandout(state.topic, state.steps.map(step => step.title), state.studyMethodPlan);

const followUpTurn = (
  origin: StudyTurnData,
  parentId: FactId | null,
  answer: string,
  classroom: Record<string, unknown>,
) =>
  studyTurn({
    ...origin, submittedAtMs: Date.now(),
    ...(origin.workspaceRevision ? { memoryVersion: 1 } : {}),
    parentId,
    answer,
    classroom,
  });

function parseClassroomCommand(input: unknown): ParsedClassroomCommand {
  const rec = object(input);
  if (typeof rec.id !== 'string') throw new Error('课堂标识无效。');
  const id = factId(rec.id);
  const { op } = rec;
  if (op === undefined || op === 'start' || op === 'prep') return { id, op: op === 'prep' ? 'prep' : 'start' };
  if (typeof op === 'string' && (classroomOperations as readonly string[]).includes(op)) {
    const typedOp = op as ClassroomOperation;
    const mutation = classroomMutation(rec, typedOp);
    if (typeof rec.turnId !== 'string') throw new Error('缺少课堂回合标识。');
    return { id, op: typedOp, ...mutation, turnId: factId(rec.turnId) };
  }
  if (op === 'reprepare_handout') {
    const expectedRev = int32Revision(rec.expectedRev, () => new ClassroomValidationError('请指定当前课堂版本。'));
    return { id, op, expectedRev };
  }
  if (op === 'patch_handout') {
    const expectedRev = rec.expectedRev === undefined
      ? undefined
      : int32Revision(rec.expectedRev, () => new ClassroomValidationError('请指定当前课堂版本。'));
    const expectedHandoutRev = rec.expectedHandoutRev === undefined
      ? undefined
      : int32Revision(rec.expectedHandoutRev, () => new ClassroomValidationError('请指定当前讲义版本。'));
    const parseIdSet = (raw: unknown, label: string) => {
      if (raw === undefined) return undefined;
      if (!Array.isArray(raw) || raw.length > 32 || !raw.every(isNonEmptyString)) {
        throw new ClassroomValidationError(`${label}无效。`);
      }
      return raw.map(item => item.trim());
    };
    const expectedPresentedIds = parseIdSet(rec.expectedPresentedIds, '已呈现块集合');
    const expectedAnsweredIds = parseIdSet(rec.expectedAnsweredIds, '已作答块集合');
    if (!Array.isArray(rec.operations)) throw new ClassroomValidationError('请提供有效的讲义修订操作列表。');
    return {
      id,
      op,
      ...(expectedRev !== undefined ? { expectedRev } : {}),
      ...(expectedHandoutRev !== undefined ? { expectedHandoutRev } : {}),
      ...(expectedPresentedIds !== undefined ? { expectedPresentedIds } : {}),
      ...(expectedAnsweredIds !== undefined ? { expectedAnsweredIds } : {}),
      operations: rec.operations as readonly HandoutPatchOp[],
    };
  }
  if (op === 'present_block') {
    if (!isNonEmptyString(rec.blockId)) throw new ClassroomValidationError('讲义块标识无效。');
    return { id, op, blockId: rec.blockId };
  }
  if (op === 'submit_block') {
    if (!isNonEmptyString(rec.blockId)) throw new ClassroomValidationError('讲义块标识无效。');
    if (!isNonEmptyString(rec.requestId) || typeof rec.submissionId !== 'string') {
      throw new ClassroomValidationError('作答提交参数无效。');
    }
    return {
      id,
      op,
      blockId: rec.blockId,
      answer: typeof rec.answer === 'string' ? rec.answer : '',
      requestId: rec.requestId,
      submissionId: factId(rec.submissionId),
      helpExposed: rec.helpExposed === true,
    };
  }
  if (op === 'block_state') {
    if (!isNonEmptyString(rec.blockId)) throw new ClassroomValidationError('讲义块标识无效。');
    const patch = optionalRecord(rec.patch);
    if (!patch || Array.isArray(rec.patch)) throw new ClassroomValidationError('交互状态补丁必须是对象。');
    return { id, op, blockId: rec.blockId, patch: patch as JsonObject };
  }
  if (op === 'resolve_plan') return { id, op };
  if (op === 'distill_mark') {
    const { blockId, pageId, companionId } = rec;
    if (!isNonEmptyString(blockId) || !isNonEmptyString(pageId) ||
        (companionId !== undefined && !isNonEmptyString(companionId))) {
      throw new ClassroomValidationError('沉淀参数无效。');
    }
    return { id, op, blockId, pageId, ...(companionId && { companionId }) };
  }
  if (op === 'chat') {
    const message = typeof rec.message === 'string' ? rec.message.trim() : '';
    if (!message || message.length > 4000) throw new ClassroomValidationError('请输入 1 至 4000 字的课堂追问。');
    if (typeof rec.turnId !== 'string') throw new ClassroomValidationError('缺少课堂追问回合标识。');
    const blockId = typeof rec.blockId === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(rec.blockId)
      ? rec.blockId
      : undefined;
    return { id, op, message, ...(blockId ? { blockId } : {}), turnId: factId(rec.turnId) };
  }
  throw new ClassroomValidationError('未知的课堂操作。');
}

export default defineCommand({
  type: classroomCommand,
  destructive: false,
  schema: { parse: parseClassroomCommand },
  async write(ctx, parsed): Promise<readonly FactWrite[]> {
    const snapshot = await readAuthorizedClassroom(ctx.read, parsed.id);
    switch (parsed.op) {
      case 'start':
      case 'prep': {
        if (snapshot.kind !== 'create') throw new ClassroomConflict('课堂状态无效。');
        const data = await snapshot.bindConcepts(snapshot.state);
        return [
          { kind: 'create', id: parsed.id, factType: classroomType, data, purpose: ['teaching'] },
          { kind: 'create', id: snapshot.turn.id, factType: studyTurnType, data: snapshot.turn.data, purpose: ['teaching'] },
        ];
      }
      case 'reprepare_handout': {
        if (snapshot.kind !== 'existing' || snapshot.rev !== parsed.expectedRev) throw new ClassroomConflict('课堂已更新，请刷新。');
        const { state, repreparedBlocks } = snapshot;
        if (snapshot.failedStart && snapshot.generation === 'failed' && emptyClassroomStart(state)
          && snapshot.origin.classroom?.mode === 'start' && repreparedBlocks?.length) {
          const { pending: _pending, ...base } = state;
          const handout = buildHandoutFromDrafts(repreparedBlocks, { source: snapshot.failedStart, presentFirst: true });
          const data = await snapshot.bindConcepts(withHandout(base, {
            ...handout, ...(snapshot.reading && { reading: snapshot.reading }),
          }));
          return [{ kind: 'correct', id: parsed.id, expectedRev: snapshot.rev, data }];
        }
        if (state.status !== 'active' || state.pending || !state.handout || !repreparedBlocks?.length) {
          throw new ClassroomConflict('当前课堂无法重新准备讲义。');
        }
        const handout = {
          ...replaceDegradedHandout(parsed.id, state.handout, repreparedBlocks),
          ...(snapshot.reading && { reading: snapshot.reading }),
        };
        const { prepRationale: _used, ...base } = state;
        const data = await snapshot.bindConcepts(withHandout({ ...base, steps: [] }, handout));
        return [{ kind: 'correct', id: parsed.id, expectedRev: snapshot.rev, data }];
      }
      case 'patch_handout': {
        if (snapshot.kind !== 'existing') throw new ClassroomConflict('课堂不存在。', 'not_found');
        const { rev, state } = snapshot;
        const doc = ensureHandout(state);
        if (parsed.expectedRev !== undefined && rev !== parsed.expectedRev) {
          throw new ClassroomConflict('课堂已更新，请刷新。', 'version_conflict');
        }
        const guard = snapshot.handoutGuard;
        if (
          (parsed.expectedHandoutRev !== undefined && doc.rev !== parsed.expectedHandoutRev) ||
          (guard?.expectedHandoutRev !== undefined && doc.rev !== guard.expectedHandoutRev)
        ) {
          throw new ClassroomConflict('讲义版本已更新，请先刷新。', 'version_conflict');
        }
        const sameIds = (expected: readonly string[] | undefined, actual: readonly string[]) => {
          if (!expected) return true;
          const a = [...new Set(expected)].sort();
          const b = [...new Set(actual)].sort();
          return a.length === b.length && a.every((item, idx) => item === b[idx]);
        };
        const presentedIds = doc.blocks.filter(b => b.status === 'presented').map(b => b.id);
        const answeredIds = doc.blocks.filter(b => b.status === 'answered').map(b => b.id);
        if (
          !sameIds(parsed.expectedPresentedIds, presentedIds) ||
          !sameIds(guard?.presentedIds, presentedIds) ||
          !sameIds(parsed.expectedAnsweredIds, answeredIds) ||
          !sameIds(guard?.answeredIds, answeredIds)
        ) {
          throw new ClassroomConflict('讲义冻结状态已变更，请先刷新。', 'version_conflict');
        }
        const patched = applyHandoutPatch(doc, parsed.operations, state.status, {
          resolvedQuestions: snapshot.resolvedQuestions,
          strictQuestionRef: snapshot.strictQuestionRef,
        });
        const bound = await snapshot.bindConcepts({ ...state, handout: patched.handout });
        // 暂缓只过滤本次读和新增绑定，不能因其他块编辑而覆盖已有题位的历史快照。
        const blocks = patched.handout.blocks.map((block, i) =>
          block.updatedByAiRev === patched.handout.rev && patched.changedBlockIds.includes(block.id)
            ? bound.handout!.blocks[i]! : block);
        return [{
          kind: 'correct',
          id: parsed.id,
          expectedRev: rev,
          data: withHandout(state, { ...patched.handout, blocks }),
        }];
      }
      case 'present_block': {
        if (snapshot.kind !== 'existing') throw new ClassroomConflict('课堂不存在。');
        const { rev, state } = snapshot;
        const next = presentHandoutBlock(ensureHandout(state), parsed.blockId, state.status);
        return [{
          kind: 'correct',
          id: parsed.id,
          expectedRev: rev,
          data: withHandout(state, next.handout),
        }];
      }
      case 'submit_block': {
        if (snapshot.kind !== 'existing') throw new ClassroomConflict('课堂不存在。');
        const { rev, state } = snapshot;
        if (state.status === 'archived') throw new ClassroomConflict('已归档课堂不可提交作答。');
        const recorded = recordHandoutQuestionAnswer(ensureHandout(state), parsed.blockId, {
          answer: parsed.answer,
          submittedAt: new Date().toISOString(),
          helpExposed: parsed.helpExposed,
          submissionRef: { id: parsed.submissionId, rev: 1 as Revision },
        });
        const { answerState, snapshot: question } = recorded.block;
        const bound = await snapshot.bindConcepts({ ...state, handout: recorded.handout });
        const target = bound.handout?.blocks.find(b => b.id === parsed.blockId);
        if (!answerState) throw new ClassroomConflict('题目尚未作答。');
        const check = interactiveCheck({
          checkId: parsed.submissionId, sessionId: state.sessionId, turnId: state.lastTurnId,
          conceptIds: target?.kind === 'question' ? target.snapshot.conceptIds ?? [] : [],
          intent: 'micro_check', promptSummary: classroomCheckSummary(question.prompt, recorded.block.title),
          response: { answers: [{ slotId: 'answer', path: '', value: { kind: 'text', value: answerState.answer } }] },
          outcome: answerState.result === 'correct' || answerState.result === 'incorrect' ? answerState.result : 'unknown',
          occurredAt: answerState.submittedAt,
        });
        return [
          {
            kind: 'correct',
            id: parsed.id,
            expectedRev: rev,
            data: withHandout(state, recorded.handout),
          },
          {
            kind: 'create',
            id: parsed.submissionId,
            factType: interactiveCheckType,
            data: check,
            purpose: ['storage', 'teaching'],
          },
        ];
      }
      case 'block_state': {
        if (snapshot.kind !== 'existing') throw new ClassroomConflict('课堂不存在。');
        const { rev, state } = snapshot;
        const handout = updateHandoutArtifactState(ensureHandout(state), parsed.blockId, parsed.patch);
        return [{ kind: 'correct', id: parsed.id, expectedRev: rev, data: withHandout(state, handout) }];
      }
      case 'resolve_plan': {
        if (snapshot.kind !== 'existing' || snapshot.generation !== 'ready' || snapshot.state.pending)
          throw new ClassroomConflict('课堂编排尚未完成。');
        return [{ kind: 'correct', id: parsed.id, expectedRev: snapshot.rev, data: snapshot.state }];
      }
      case 'distill_mark': {
        if (snapshot.kind !== 'existing') throw new ClassroomConflict('课堂不存在。');
        const { rev, state } = snapshot;
        if (!state.handout || state.status === 'archived') return [];
        const ids = parsed.companionId ? [parsed.blockId, parsed.companionId] : [parsed.blockId];
        const handout = markHandoutBlocksDistilled(state.handout, ids, parsed.pageId);
        if (handout === state.handout) return [];
        return [{ kind: 'correct', id: parsed.id, expectedRev: rev, data: { ...state, handout } }];
      }
      case 'chat': {
        if (snapshot.kind !== 'existing') throw new ClassroomConflict('课堂不存在。');
        const { rev, state, origin } = snapshot;
        if (state.status !== 'active') throw new ClassroomConflict('已结课或已归档的课堂不支持继续插话。');
        const exposed = parsed.blockId && state.handout
          ? markHandoutQuestionHelpExposed(state.handout, parsed.blockId)
          : { handout: state.handout, changed: false };
        const nextHandout = exposed.handout;
        const nextState: Classroom = {
          ...state,
          lastTurnId: parsed.turnId,
          ...(nextHandout && exposed.changed ? { handout: nextHandout } : {}),
        };
        const prompt = composeClassroomChatPrompt(nextHandout, parsed.message, parsed.blockId, {
          sealed: Boolean(snapshot.sealed),
        });
        // Keep the question as it was when the learner asked. A queued hint must
        // never acquire an answer submitted while its work is still pending.
        const focus = state.handout?.blocks.find(b => b.id === parsed.blockId);
        const visible = focus?.status === 'presented' || focus?.status === 'answered';
        const block = parsed.blockId ? { blockId: parsed.blockId, ...(visible && { handoutRev: rev }) } : {};
        return [
          { kind: 'correct', id: parsed.id, expectedRev: rev, data: nextState },
          {
            kind: 'create',
            id: parsed.turnId,
            factType: studyTurnType,
            data: followUpTurn(origin, state.lastTurnId, prompt, { mode: 'chat', evidence: [], ...block }),
            purpose: ['teaching'],
          },
        ];
      }
      default: {
        if (snapshot.kind !== 'existing') throw new ClassroomConflict('课堂不存在。');
        const { rev, state, origin } = snapshot;
        if (rev !== parsed.expectedRev) throw new ClassroomConflict('课堂已更新，请刷新。');
        if (snapshot.generation === 'pending') throw new ClassroomConflict('请先等当前课堂回合完成。');
        const next = transitionClassroom(state, parsed.op, parsed.turnId);
        const writes: FactWrite[] = [{ kind: 'correct', id: parsed.id, expectedRev: rev, data: next }];
        const needTurn = parsed.op === 'adjust' || activeClassroomStep(next)?.turnId === parsed.turnId;
        if (!needTurn) return writes;
        if (snapshot.routeMatches !== true) throw new ClassroomConflict('课堂绑定的模型已变更。');
        const meta = parsed.op === 'adjust'
          ? (snapshot.adjustMeta ?? { mode: 'adjust' as const, evidence: [], noteOnly: true })
          : { mode: 'advance' as const, evidence: [] };
        const prompt = classroomPrompt(meta.mode, parsed.op === 'adjust' ? state : next, parsed.note);
        writes.push({
          kind: 'create',
          id: parsed.turnId,
          factType: studyTurnType,
          data: followUpTurn(origin, state.lastTurnId, prompt, meta),
          purpose: ['teaching'],
        });
        return writes;
      }
    }
  },
});
