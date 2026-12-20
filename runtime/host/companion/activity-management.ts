import {
  assertUnburned, commandId, factId, listFactIds, readAvailable, readProposalById, stableId, undoCommand,
  type Db, type FactId, type Json, type ReadTransaction, type Revision,
} from '@mangekyo/kernel/host-api';
import { readGoal, readTasks } from '@mangekyo/module-activity/views/learning-overview';
import { storagePurpose } from '@mangekyo/module-activity/views/library-values';
import { organizerNote, organizerNoteType, organizerNoteView } from '@mangekyo/module-activity/views/organizer-note';
import {
  allowsPurpose, isPositiveRevision, isTick, isUlid, optionalRecord, tryOr,
} from '@mangekyo/module-activity/views/validation';
import { readCarePause } from '@mangekyo/module-companion/views/care-pause';
import { isCuriosityIsolated } from '@mangekyo/module-learner/views/curiosity-isolation';
import goalFact from '@mangekyo/module-plan/facts/goal';
import taskFact from '@mangekyo/module-plan/facts/organizer-task';
import ruleFact from '@mangekyo/module-plan/facts/rule';
import { planRuleType } from '@mangekyo/module-plan/views/rules';
import { learningToolFallback, toolFailure } from '@mangekyo/teaching/learning-tools';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import type { WorkspaceWitness } from '../core/context.ts';
import {
  confirmExternalSourceRead, createExternalSourceReader, externalSourceReadScope,
} from '../core/external-source-host.ts';
import {
  purpose, RequestError, stableId as hostStableId, storageRead, studioHost, studioLearner, studioModule, toWitness,
} from '../core/identity.ts';
import { readOwnStudyTurn } from '../core/reading.ts';
import { listMemoryHolds } from '../knowledge/memory-holds.ts';
import type { WorkspaceSourceRecipient } from '../knowledge/source-read.ts';
import {
  collectReferencedIds, isRefusedInTx, isTurnOnlyFact, verifyUndoCommandScope,
} from './action-guards.ts';
import { parseQuoteArg, verifyLearnerVerbatimQuote } from './takeaway-tools.ts';

type ActivityScope = Readonly<{
  turn: string;
  step: number;
  maySend: WorkspaceSourceRecipient;
  authorize: (tx: ReadTransaction) => Promise<void>;
  known: (id: string) => boolean;
  track: (w: WorkspaceWitness) => void;
}>;

const ACTIVITY_SURFACE_LIMIT = 200;
const carePauseId = () => factId(hostStableId('care-pause', studioLearner));
const retryActivity = (action: string) => ({ tool: 'manage_activity', args: { action } });

function trimmed(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

async function checkTurnSafety(
  tx: ReadTransaction,
  scope: ActivityScope,
  action: string,
  targetIds: readonly string[],
  rawRequestQuote: unknown,
) {
  await scope.authorize(tx);
  if ((await readCarePause(storageRead(tx), carePauseId())).active) {
    return toolFailure('access_revoked', '关怀暂停期间暂不执行计划变更。', retryActivity(action));
  }
  const turnFact = await readAvailable(() => readOwnStudyTurn(tx, scope.turn));
  if (isTurnOnlyFact(turnFact)) {
    return toolFailure('access_revoked', '仅本轮对话不支持持久化活动变更。', retryActivity(action));
  }
  const parsedQuote = rawRequestQuote === undefined ? undefined : parseQuoteArg(rawRequestQuote, 240);
  if (rawRequestQuote !== undefined && !parsedQuote) {
    return toolFailure('invalid_args', 'requestQuote 格式无效。', retryActivity(action), 'requestQuote');
  }
  const guardIds = [
    ...targetIds,
    ...(isUlid(scope.turn) ? [scope.turn] : []),
    ...(parsedQuote ? [parsedQuote.sourceId] : []),
  ];
  const held = await listMemoryHolds(tx);
  if (guardIds.some(id => held.has(id))) {
    return toolFailure('access_revoked', '关联对象已暂缓，未执行写入。', retryActivity(action));
  }
  if (await isRefusedInTx(tx, guardIds)) {
    return toolFailure('access_revoked', '存在有效拒绝约束，未执行写入。', retryActivity(action));
  }
  if (parsedQuote) {
    const checked = await verifyLearnerVerbatimQuote(tx, parsedQuote, held, scope.maySend, scope.turn);
    if (!checked.ok) {
      return toolFailure(checked.code, checked.message, retryActivity(action), 'requestQuote');
    }
  }
  return undefined;
}

export async function executeManageActivityExtended(
  db: Db,
  action: 'create_todo' | 'complete_todo' | 'create_note' | 'draft_exam' | 'draft_goal' | 'draft_lock',
  args: Record<string, unknown>,
  scope: ActivityScope,
) {
  const host = studioHost(db, { actor: 'companion' });
  const cmdId = commandId(hostStableId('manage-activity', action, scope.turn, String(scope.step)));
  const learnerAuthorized = args.learnerAuthorized === true;
  if (args.learnerAuthorized !== undefined && typeof args.learnerAuthorized !== 'boolean') {
    return toolFailure('invalid_args', 'learnerAuthorized 须为布尔值。', retryActivity(action), 'learnerAuthorized');
  }

  if (action === 'create_todo') {
    const title = trimmed(args.title);
    const date = trimmed(args.date);
    let parsedTask: ReturnType<typeof taskFact.schema.parse>;
    try {
      parsedTask = taskFact.schema.parse({ title, date, done: false });
    } catch (error) {
      return toolFailure('invalid_args', error instanceof Error ? error.message : '待办参数无效。',
        retryActivity(action), title ? 'date' : 'title');
    }
    const taskId = factId(hostStableId('organizer-task', cmdId));
    const planMod = await studioModule('plan');
    return host.lockedCommand([planMod], createStudioCommandHooks(), async (tx, handle) => {
      const blocked = await checkTurnSafety(tx, scope, action, [taskId], args.requestQuote);
      if (blocked) return blocked;
      const cmdInput = { id: taskId, data: parsedTask } as Json;
      if (learnerAuthorized) {
        const receipt = await host.runCommand(handle, {
          id: cmdId,
          type: 'activity.organizerCreateTask',
          purpose: storagePurpose,
          input: cmdInput,
        });
        const written = receipt.wrote[0];
        if (receipt.state !== 'done' || written?.id !== taskId) {
          return toolFailure('execution_failed', '轻待办写入未完成。', retryActivity(action));
        }
        return {
          ok: true as const,
          data: {
            status: 'saved' as const,
            autonomy: 'green' as const,
            level: 1 as const,
            action,
            taskId: written.id,
            rev: written.rev,
            title: parsedTask.title,
            date: parsedTask.date,
            undo_token: cmdId,
            surface: 'organizer_tasks' as const,
          },
        };
      }
      const proposed = await handle.propose!({
        learner: studioLearner,
        actor: 'companion',
        purpose: storagePurpose,
        id: cmdId,
        type: 'activity.organizerCreateTask',
        input: cmdInput,
      });
      return {
        ok: true as const,
        data: {
          status: 'proposed' as const,
          autonomy: 'yellow' as const,
          level: 2 as const,
          action,
          taskId,
          title: parsedTask.title,
          date: parsedTask.date,
          proposal_id: proposed.proposals[0] ?? cmdId,
          confirmationRequired: true,
        },
      };
    });
  }

  if (action === 'complete_todo') {
    if (typeof args.taskId !== 'string' || !isUlid(args.taskId)) {
      return toolFailure('invalid_args', '请提供有效的待办 ID。', retryActivity(action), 'taskId');
    }
    if (!isPositiveRevision(args.expectedRev)) {
      return toolFailure('invalid_args', '修改已有待办必须提供当前版本号 expectedRev。',
        retryActivity(action), 'expectedRev');
    }
    if (typeof args.done !== 'boolean') {
      return toolFailure('invalid_args', '请指明 done 布尔值。', retryActivity(action), 'done');
    }
    const taskId = factId(args.taskId);
    const expectedRev = args.expectedRev as Revision;
    const planMod = await studioModule('plan');
    return host.lockedCommand([planMod], createStudioCommandHooks(), async (tx, handle) => {
      const blocked = await checkTurnSafety(tx, scope, action, [taskId], args.requestQuote);
      if (blocked) return blocked;
      const current = await readAvailable(() => storageRead(tx).fact(taskId, { mode: 'following' }));
      if (!current || current.type !== taskFact.type) {
        return toolFailure('not_found', '找不到要更新的轻待办。', retryActivity(action), 'taskId');
      }
      if (current.ref.rev !== expectedRev) {
        return toolFailure('version_conflict', '该待办版本已变化，请刷新后再试。',
          retryActivity(action), 'expectedRev');
      }
      const proposed = await handle.propose!({
        learner: studioLearner,
        actor: 'companion',
        purpose: storagePurpose,
        id: cmdId,
        type: 'activity.organizerSetTaskDone',
        input: {
          id: taskId,
          expectedRev,
          expectedAccessEpoch: current.accessEpoch,
          done: args.done,
        } as Json,
      });
      return {
        ok: true as const,
        data: {
          status: 'proposed' as const,
          autonomy: 'yellow' as const,
          level: 2 as const,
          action,
          taskId,
          expectedRev,
          done: args.done,
          proposal_id: proposed.proposals[0] ?? cmdId,
          confirmationRequired: true,
        },
      };
    });
  }

  if (action === 'create_note') {
    const title = trimmed(args.title);
    const markdown = typeof args.markdown === 'string' ? args.markdown.trim() : '';
    if (!title || title.length > 240) {
      return toolFailure('invalid_args', '轻笔记标题须为 1–240 字。', retryActivity(action), 'title');
    }
    if (!markdown || markdown.length > 8000) {
      return toolFailure('invalid_args', '轻笔记正文须为 1–8000 字。', retryActivity(action), 'markdown');
    }
    let materialId: FactId | null = null;
    if (args.materialId !== undefined) {
      if (typeof args.materialId !== 'string' || !isUlid(args.materialId)) {
        return toolFailure('invalid_args', '关联材料 ID 无效。', retryActivity(action), 'materialId');
      }
      materialId = factId(args.materialId);
      if (!scope.known(materialId)) {
        return toolFailure('evidence_not_opened', '请先打开关联材料再创建轻笔记。',
          { tool: 'open_learning', args: { refs: materialId } }, 'materialId');
      }
    }
    const materialRev = args.materialRev;
    if (materialRev !== undefined && (!materialId || !isPositiveRevision(materialRev))) {
      return toolFailure('invalid_args', '材料版本号无效。', retryActivity(action), 'materialRev');
    }

    let verifiedMat: { readonly rev: Revision; readonly accessEpoch: string } | undefined;
    if (materialId) {
      const matCheck = await confirmExternalSourceRead(db, studioLearner, async (tx, check) => {
        await scope.authorize(tx);
        const held = await listMemoryHolds(tx);
        if (held.has(materialId!)) {
          return { ok: false as const, code: 'access_revoked' as const, msg: '关联材料已暂缓。' };
        }
        const reader = createExternalSourceReader(tx, { purpose, recipient: scope.maySend, check });
        const mat = await readAvailable(() => reader.fact(materialId!, { mode: 'following' }));
        if (!mat || isCuriosityIsolated(mat) || !allowsPurpose(mat.purpose, purpose) || !scope.maySend(mat)) {
          return { ok: false as const, code: 'access_revoked' as const, msg: '关联材料未获教学授权。' };
        }
        if (materialRev !== undefined && mat.ref.rev !== materialRev) {
          return { ok: false as const, code: 'version_conflict' as const, msg: '关联材料版本已变化。' };
        }
        scope.track(toWitness(mat, 'following'));
        return { ok: true as const, rev: mat.ref.rev, accessEpoch: mat.accessEpoch };
      });
      if (!matCheck.ok) return toolFailure(matCheck.code, matCheck.msg, retryActivity(action), 'materialId');
      verifiedMat = { rev: matCheck.rev, accessEpoch: matCheck.accessEpoch };
    }

    const noteId = factId(hostStableId('organizer-note', cmdId));
    const activityMod = await studioModule('activity');
    return host.lockedCommand([activityMod], createStudioCommandHooks(), async (tx, handle) => {
      const blocked = await checkTurnSafety(
        tx, scope, action, materialId ? [noteId, materialId] : [noteId], args.requestQuote,
      );
      if (blocked) return blocked;
      let liveMat: { readonly rev: Revision; readonly accessEpoch: string } | undefined;
      if (materialId) {
        const mat = await readAvailable(() =>
          storageRead(tx).fact(materialId!, { mode: 'following', requirePurpose: purpose }));
        if (!mat || isCuriosityIsolated(mat) || !allowsPurpose(mat.purpose, purpose) || !scope.maySend(mat)) {
          return toolFailure('access_revoked', '关联材料未获教学授权。', retryActivity(action), 'materialId');
        }
        if (
          (materialRev !== undefined && mat.ref.rev !== materialRev) ||
          (verifiedMat && (mat.ref.rev !== verifiedMat.rev || mat.accessEpoch !== verifiedMat.accessEpoch))
        ) {
          return toolFailure('version_conflict', '关联材料版本或授权代次已变化。', retryActivity(action), 'materialId');
        }
        liveMat = { rev: mat.ref.rev, accessEpoch: mat.accessEpoch };
      }
      const cmdInput = { id: noteId, title, markdown, materialId } as Json;
      const proposeInput = {
        id: noteId,
        title,
        markdown,
        materialId,
        ...(liveMat ? { materialRev: liveMat.rev, materialAccessEpoch: liveMat.accessEpoch } : {}),
      } as Json;
      if (learnerAuthorized) {
        const receipt = await host.runCommand(handle, {
          id: cmdId,
          type: 'activity.organizerCreateNote',
          purpose: storagePurpose,
          input: cmdInput,
        });
        const written = receipt.wrote[0];
        if (receipt.state !== 'done' || written?.id !== noteId) {
          return toolFailure('execution_failed', '轻笔记写入未完成。', retryActivity(action));
        }
        return {
          ok: true as const,
          data: {
            status: 'saved' as const,
            autonomy: 'green' as const,
            level: 1 as const,
            action,
            noteId: written.id,
            rev: written.rev,
            title,
            undo_token: cmdId,
            surface: 'organizer_notes' as const,
          },
        };
      }
      const proposed = await handle.propose!({
        learner: studioLearner,
        actor: 'companion',
        purpose: storagePurpose,
        id: cmdId,
        type: 'activity.organizerCreateNote',
        input: proposeInput,
      });
      return {
        ok: true as const,
        data: {
          status: 'proposed' as const,
          autonomy: 'yellow' as const,
          level: 2 as const,
          action,
          noteId,
          title,
          proposal_id: proposed.proposals[0] ?? cmdId,
          confirmationRequired: true,
        },
      };
    });
  }

  // Red L3 actions: exam date, learning goal, locked task ALWAYS draft only and await explicit learner confirmation!
  const planMod = await studioModule('plan');

  if (action === 'draft_exam') {
    const scopeList = Array.isArray(args.scope) ? args.scope : undefined;
    const weightsList = Array.isArray(args.weights) ? args.weights : [];
    const ruleDataRaw: Record<string, unknown> = {
      kind: 'exam',
      date: args.date,
      scope: scopeList,
      weights: weightsList,
      ...(args.title !== undefined ? { title: args.title } : {}),
      ...(args.maximumScore !== undefined ? { maximumScore: args.maximumScore } : {}),
    };
    let parsedRule: ReturnType<typeof ruleFact.schema.parse>;
    try {
      parsedRule = ruleFact.schema.parse(ruleDataRaw);
    } catch (error) {
      return toolFailure('invalid_args', error instanceof Error ? error.message : '考期参数无效。',
        retryActivity(action), 'date');
    }
    const existingId = args.ruleId;
    if (existingId !== undefined && (typeof existingId !== 'string' || !isUlid(existingId))) {
      return toolFailure('invalid_args', '考期规则 ID 无效。', retryActivity(action), 'ruleId');
    }
    if (existingId !== undefined && !isPositiveRevision(args.expectedRev)) {
      return toolFailure('invalid_args', '修改已有考期须提供当前 expectedRev。', retryActivity(action), 'expectedRev');
    }
    const ruleId = existingId ? factId(existingId) : factId(hostStableId('plan-rule-exam', cmdId));
    const expectedRev = existingId ? (args.expectedRev as Revision) : null;
    return host.lockedCommand([planMod], createStudioCommandHooks(), async (tx, handle) => {
      const blocked = await checkTurnSafety(tx, scope, action, [ruleId], args.requestQuote);
      if (blocked) return blocked;
      let expectedAccessEpoch: string | undefined;
      if (expectedRev !== null) {
        const cur = await readAvailable(() => storageRead(tx).fact(ruleId, { mode: 'following' }));
        if (!cur || cur.type !== planRuleType) {
          return toolFailure('not_found', '找不到要修改的考期记录。', retryActivity(action), 'ruleId');
        }
        if (cur.ref.rev !== expectedRev) {
          return toolFailure('version_conflict', '考期版本已变化，请刷新后再起草。',
            retryActivity(action), 'expectedRev');
        }
        expectedAccessEpoch = cur.accessEpoch;
      }
      const proposed = await handle.propose!({
        learner: studioLearner,
        actor: 'companion',
        purpose: storagePurpose,
        id: cmdId,
        type: 'plan.saveRule',
        input: {
          id: ruleId,
          expectedRev,
          ...(expectedAccessEpoch !== undefined ? { expectedAccessEpoch } : {}),
          data: parsedRule,
        } as Json,
      });
      return {
        ok: true as const,
        data: {
          status: 'proposed' as const,
          autonomy: 'red' as const,
          level: 3 as const,
          action,
          kind: 'exam' as const,
          ruleId,
          expectedRev,
          proposal_id: proposed.proposals[0] ?? cmdId,
          confirmationRequired: true,
        },
      };
    });
  }

  if (action === 'draft_goal') {
    const existingGoalId = args.goalId;
    if (existingGoalId !== undefined) {
      if (typeof existingGoalId !== 'string' || !isUlid(existingGoalId)) {
        return toolFailure('invalid_args', '学习目标 ID 无效。', retryActivity(action), 'goalId');
      }
      if (!isPositiveRevision(args.expectedRev)) {
        return toolFailure('invalid_args', '变更学习目标状态须提供当前 expectedRev。',
          retryActivity(action), 'expectedRev');
      }
      const status = args.goalStatus;
      if (status !== 'active' && status !== 'paused' && status !== 'completed' && status !== 'exited') {
        return toolFailure('invalid_args', '目标状态无效。', retryActivity(action), 'goalStatus');
      }
      const goalId = factId(existingGoalId);
      const expectedRev = args.expectedRev as Revision;
      return host.lockedCommand([planMod], createStudioCommandHooks(), async (tx, handle) => {
        const blocked = await checkTurnSafety(tx, scope, action, [goalId], args.requestQuote);
        if (blocked) return blocked;
        const cur = await readAvailable(() => storageRead(tx).fact(goalId, { mode: 'following' }));
        if (!cur || cur.type !== goalFact.type) {
          return toolFailure('not_found', '找不到对应的学习目标。', retryActivity(action), 'goalId');
        }
        if (cur.ref.rev !== expectedRev) {
          return toolFailure('version_conflict', '学习目标版本已变化，请刷新后再起草。',
            retryActivity(action), 'expectedRev');
        }
        const proposed = await handle.propose!({
          learner: studioLearner,
          actor: 'companion',
          purpose: storagePurpose,
          id: cmdId,
          type: 'plan.setGoalStatus',
          input: {
            id: goalId,
            expectedRev,
            expectedAccessEpoch: cur.accessEpoch,
            status,
          } as Json,
        });
        return {
          ok: true as const,
          data: {
            status: 'proposed' as const,
            autonomy: 'red' as const,
            level: 3 as const,
            action,
            kind: 'goal' as const,
            goalId,
            expectedRev,
            goalStatus: status,
            proposal_id: proposed.proposals[0] ?? cmdId,
            confirmationRequired: true,
          },
        };
      });
    }
    const goalText = trimmed(args.goalText ?? args.title);
    let parsedGoal: ReturnType<typeof goalFact.schema.parse>;
    try {
      parsedGoal = goalFact.schema.parse({ text: goalText, status: 'active' });
    } catch (error) {
      return toolFailure('invalid_args', error instanceof Error ? error.message : '学习目标内容无效。',
        retryActivity(action), 'goalText');
    }
    const goalId = factId(hostStableId('study-goal', cmdId));
    return host.lockedCommand([planMod], createStudioCommandHooks(), async (tx, handle) => {
      const blocked = await checkTurnSafety(tx, scope, action, [goalId], args.requestQuote);
      if (blocked) return blocked;
      const proposed = await handle.propose!({
        learner: studioLearner,
        actor: 'companion',
        purpose: storagePurpose,
        id: cmdId,
        type: 'activity.setStudyGoal',
        input: { id: goalId, data: parsedGoal } as Json,
      });
      return {
        ok: true as const,
        data: {
          status: 'proposed' as const,
          autonomy: 'red' as const,
          level: 3 as const,
          action,
          kind: 'goal' as const,
          goalId,
          goalText: parsedGoal.text,
          proposal_id: proposed.proposals[0] ?? cmdId,
          confirmationRequired: true,
        },
      };
    });
  }

  // action === 'draft_lock' (Red L3)
  let parsedLock: ReturnType<typeof ruleFact.schema.parse>;
  try {
    parsedLock = ruleFact.schema.parse({ kind: 'lock', date: args.date, activityId: args.activityId });
  } catch (error) {
    return toolFailure('invalid_args', error instanceof Error ? error.message : '锁定任务参数无效。',
      retryActivity(action), 'activityId');
  }
  const existingId = args.ruleId;
  if (existingId !== undefined && (typeof existingId !== 'string' || !isUlid(existingId))) {
    return toolFailure('invalid_args', '锁定规则 ID 无效。', retryActivity(action), 'ruleId');
  }
  if (existingId !== undefined && !isPositiveRevision(args.expectedRev)) {
    return toolFailure('invalid_args', '修改锁定任务须提供当前 expectedRev。', retryActivity(action), 'expectedRev');
  }
  const ruleId = existingId ? factId(existingId) : factId(hostStableId('plan-rule-lock', cmdId));
  const expectedRev = existingId ? (args.expectedRev as Revision) : null;
  const activityIdStr = trimmed(args.activityId);
  const checkIds = [
    ruleId,
    ...(isUlid(activityIdStr) ? [activityIdStr] : []),
  ];
  return host.lockedCommand([planMod], createStudioCommandHooks(), async (tx, handle) => {
    const blocked = await checkTurnSafety(tx, scope, action, checkIds, args.requestQuote);
    if (blocked) return blocked;
    let expectedAccessEpoch: string | undefined;
    if (expectedRev !== null) {
      const cur = await readAvailable(() => storageRead(tx).fact(ruleId, { mode: 'following' }));
      if (!cur || cur.type !== planRuleType) {
        return toolFailure('not_found', '找不到要修改的锁定规则。', retryActivity(action), 'ruleId');
      }
      if (cur.ref.rev !== expectedRev) {
        return toolFailure('version_conflict', '锁定规则版本已变化，请刷新后再起草。',
          retryActivity(action), 'expectedRev');
      }
      expectedAccessEpoch = cur.accessEpoch;
    }
    let activityAccessEpoch: string | undefined;
    if (isUlid(activityIdStr)) {
      const act = await readAvailable(() => storageRead(tx).fact(factId(activityIdStr), { mode: 'following' }));
      if (act) activityAccessEpoch = act.accessEpoch;
    }
    const proposed = await handle.propose!({
      learner: studioLearner,
      actor: 'companion',
      purpose: storagePurpose,
      id: cmdId,
      type: 'plan.saveRule',
      input: {
        id: ruleId,
        expectedRev,
        ...(expectedAccessEpoch !== undefined ? { expectedAccessEpoch } : {}),
        ...(activityAccessEpoch !== undefined ? { activityAccessEpoch } : {}),
        data: parsedLock,
      } as Json,
    });
    return {
      ok: true as const,
      data: {
        status: 'proposed' as const,
        autonomy: 'red' as const,
        level: 3 as const,
        action,
        kind: 'lock' as const,
        ruleId,
        expectedRev,
        proposal_id: proposed.proposals[0] ?? cmdId,
        confirmationRequired: true,
      },
    };
  });
}

const activityProposalOwner: Readonly<Record<string, 'plan' | 'activity'>> = {
  'activity.organizerCreateTask': 'plan',
  'activity.organizerSetTaskDone': 'plan',
  'activity.organizerCreateNote': 'activity',
  'plan.saveRule': 'plan',
  'activity.setStudyGoal': 'plan',
  'plan.setGoalStatus': 'plan',
};

const modifyingActivityCommands = new Set([
  'activity.organizerSetTaskDone',
  'plan.setGoalStatus',
]);

const redLightActivityCommands = new Set([
  'plan.saveRule',
  'activity.setStudyGoal',
  'plan.setGoalStatus',
]);

async function verifyActivityProposalAcceptInTx(
  tx: ReadTransaction,
  proposalType: string,
  proposedInput: unknown,
  check?: Parameters<typeof createExternalSourceReader>[1]['check'],
) {
  if ((await readCarePause(storageRead(tx), carePauseId())).active) {
    throw new RequestError(409, '关怀暂停期间暂不确认活动变更。');
  }
  const rec = optionalRecord(proposedInput);
  if (!rec) throw new RequestError(409, '活动提议载荷无效，无法确认。');
  const held = await listMemoryHolds(tx);
  const allIds = collectReferencedIds(proposedInput);
  if ([...allIds].some(id => held.has(id))) {
    throw new RequestError(409, '提议目标或关联对象已暂缓，无法确认。');
  }
  if (allIds.size > 0) {
    try {
      await assertUnburned(tx, 'fact', [...allIds].map(factId));
    } catch {
      throw new RequestError(409, '提议引用的对象已不可用，无法确认。');
    }
  }
  if (await isRefusedInTx(tx, allIds)) {
    throw new RequestError(403, '存在有效拒绝约束，无法确认提议。');
  }
  if (modifyingActivityCommands.has(proposalType)) {
    if (
      typeof rec.id !== 'string' || !isUlid(rec.id) ||
      !isPositiveRevision(rec.expectedRev) || !isTick(rec.expectedAccessEpoch)
    ) {
      throw new RequestError(409, '修改已有对象的提议缺少有效版本或授权代次，无法确认。', 'revision_conflict');
    }
    const live = await readAvailable(() => storageRead(tx).fact(factId(rec.id as string), { mode: 'following' }));
    if (!live || live.ref.rev !== rec.expectedRev || live.accessEpoch !== rec.expectedAccessEpoch) {
      throw new RequestError(409, '目标版本或授权代次已变化，无法确认提议。', 'revision_conflict');
    }
  } else if (proposalType === 'plan.saveRule') {
    if (typeof rec.id !== 'string' || !isUlid(rec.id)) {
      throw new RequestError(409, '规则提议缺少有效标识，无法确认。');
    }
    const ruleId = factId(rec.id);
    const live = await readAvailable(() => storageRead(tx).fact(ruleId, { mode: 'following' }));
    if (rec.expectedRev === null) {
      if (live) throw new RequestError(409, '目标规则已存在，无法按新建确认提议。', 'already_exists');
    } else if (
      !isPositiveRevision(rec.expectedRev) || !isTick(rec.expectedAccessEpoch) ||
      !live || live.ref.rev !== rec.expectedRev || live.accessEpoch !== rec.expectedAccessEpoch
    ) {
      throw new RequestError(409, '规则提议版本或授权代次无效或已变化，无法确认。', 'revision_conflict');
    }
    if (rec.activityAccessEpoch !== undefined) {
      const lockData = optionalRecord(rec.data);
      const actId = typeof lockData?.activityId === 'string' && isUlid(lockData.activityId)
        ? lockData.activityId : undefined;
      if (!isTick(rec.activityAccessEpoch) || !actId) {
        throw new RequestError(409, '锁定目标授权代次无效，无法确认提议。', 'revision_conflict');
      }
      const act = await readAvailable(() => storageRead(tx).fact(factId(actId), { mode: 'following' }));
      if (!act || act.accessEpoch !== rec.activityAccessEpoch) {
        throw new RequestError(409, '锁定目标授权代次已变化，无法确认提议。', 'revision_conflict');
      }
    }
  } else if (proposalType === 'activity.organizerCreateNote' && typeof rec.materialId === 'string') {
    if (!isUlid(rec.materialId) || !isPositiveRevision(rec.materialRev) || !isTick(rec.materialAccessEpoch)) {
      throw new RequestError(409, '笔记关联材料标识、版本或授权代次无效，无法确认。', 'revision_conflict');
    }
    const matId = factId(rec.materialId);
    const reader = createExternalSourceReader(tx, {
      purpose,
      recipient: f => !held.has(f.ref.id) && !isCuriosityIsolated(f) &&
        !isTurnOnlyFact(f) && allowsPurpose(f.purpose, purpose),
      ...(check ? { check } : {}),
    });
    const mat = await readAvailable(() => reader.fact(matId, { mode: 'following' }));
    if (
      !mat || isCuriosityIsolated(mat) || isTurnOnlyFact(mat) ||
      !allowsPurpose(mat.purpose, purpose) ||
      mat.ref.rev !== rec.materialRev || mat.accessEpoch !== rec.materialAccessEpoch
    ) {
      throw new RequestError(409, '笔记关联材料版本、授权或代次已变化，无法确认。', 'revision_conflict');
    }
  }
}

export async function decideActivityProposal(
  db: Db,
  proposalId: string,
  action: 'accept' | 'reject',
  body: Record<string, unknown> = {},
) {
  if (!isUlid(proposalId)) throw new RequestError(400, '活动提议标识无效。');
  const host = studioHost(db, { actor: 'learner' });
  const proposal = await host.snapshot(tx => readProposalById(tx, commandId(proposalId)));
  if (!proposal) throw new RequestError(404, '找不到该活动提议。');
  const owner = activityProposalOwner[proposal.type];
  if (!owner) throw new RequestError(400, `不支持的活动提议类型：${proposal.type}`);
  if (
    action === 'accept' &&
    redLightActivityCommands.has(proposal.type) &&
    body.confirmRedLight !== true &&
    body.confirmed !== true
  ) {
    throw new RequestError(
      409,
      '红灯 L3 提议（考期、学习目标或锁定任务）须学习者显式确认后方可采纳。',
      'red_light_confirmation_required',
    );
  }
  const mod = await studioModule(owner);
  const decisionId = commandId(stableId('activity-proposal-decision', action, proposalId));
  const publish = async (
    tx: Parameters<Parameters<typeof host.lockedTx>[0]>[0],
    check?: Parameters<typeof createExternalSourceReader>[1]['check'],
  ) => {
    const handle = host.commandHandler([mod], createStudioCommandHooks(), tx);
    const receipt = await handle.decideProposal({
      learner: studioLearner,
      id: decisionId,
      type: proposal.type,
      purpose: storagePurpose,
      proposalId: commandId(proposalId),
      selection: action,
    }, async (innerTx, proposedInput) => {
      if (action === 'reject') return null;
      await verifyActivityProposalAcceptInTx(innerTx, proposal.type, proposedInput, check);
      return proposedInput;
    });
    return {
      status: action === 'accept' ? ('confirmed' as const) : ('rejected' as const),
      proposalId,
      commandType: proposal.type,
      wrote: receipt.wrote,
    };
  };
  if (action === 'accept' && proposal.type === 'activity.organizerCreateNote') {
    return externalSourceReadScope(db, studioLearner).read(
      async (tx, check) => {
        const current = await readProposalById(tx, commandId(proposalId));
        if (current?.state === 'pending') {
          await verifyActivityProposalAcceptInTx(tx, proposal.type, current.input, check);
        }
      },
      (tx, check) => publish(tx, check),
    );
  }
  return host.lockedTx(tx => publish(tx));
}

const undoableActivityCommands = [
  'activity.organizerCreateTask',
  'activity.organizerCreateNote',
  'plan.recordSchoolRule',
] as const;

export async function undoActivityAction(db: Db, undoToken: string, requestId?: string) {
  const token = await verifyUndoCommandScope(
    db,
    undoToken,
    undoableActivityCommands,
    (fact, cmdType) => {
      if (cmdType === 'activity.organizerCreateTask') return fact.type === taskFact.type;
      if (cmdType === 'activity.organizerCreateNote') return fact.type === organizerNoteType;
      return fact.type === planRuleType;
    },
    '找不到可撤回的学习活动变更。',
  );
  return undoCommand(db, {
    learner: studioLearner,
    commandId: token,
    actor: 'learner',
    requestId: requestId?.trim() || hostStableId('undo-activity', token),
    hooks: createStudioCommandHooks(),
  });
}

export async function readActivitySurface(
  db: Db,
  options: Readonly<{ limit?: number }> = {},
) {
  const cap = Math.max(1, Math.min(ACTIVITY_SURFACE_LIMIT, Math.trunc(options.limit ?? ACTIVITY_SURFACE_LIMIT)));
  return studioHost(db).snapshot(async tx => {
    const read = storageRead(tx);
    const held = await listMemoryHolds(tx);
    const access = {
      callerPurpose: storagePurpose,
      maySend: (_fact: unknown, snapshot: { ref: { id: string } }) => !held.has(snapshot.ref.id),
    };
    const tasks = await readTasks(tx, access, cap);
    const tasksTruncated = tasks.state === 'partial';
    const goal = await readGoal(tx, access, read);

    const noteIds = await listFactIds(tx, {
      types: [organizerNoteType],
      purpose: storagePurpose,
      order: 'created_desc',
      limit: cap + 1,
    });
    const notesTruncated = noteIds.length > cap;
    const notes = [];
    for (const id of noteIds.slice(0, cap)) {
      if (held.has(id)) continue;
      const current = await readAvailable(() => read.fact(id, { mode: 'following' }));
      if (!current || current.type !== organizerNoteType) continue;
      const parsed = tryOr(() => organizerNote(current.value));
      if (!parsed) continue;
      if (parsed.source && held.has(parsed.source.id)) continue;
      const refs = collectReferencedIds(current.value);
      if ([...refs].some(refId => held.has(refId))) continue;
      notes.push(organizerNoteView(current, []));
    }

    const ruleIds = await listFactIds(tx, {
      types: [planRuleType],
      purpose: storagePurpose,
      order: 'created_desc',
      limit: cap + 1,
    });
    const rulesTruncated = ruleIds.length > cap;
    const rules = [];
    for (const id of ruleIds.slice(0, cap)) {
      if (held.has(id)) continue;
      const current = await readAvailable(() => read.fact(id, { mode: 'following' }));
      if (!current || current.type !== planRuleType) continue;
      const refs = collectReferencedIds(current.value);
      if ([...refs].some(refId => held.has(refId))) continue;
      const parsed = tryOr(() => ruleFact.schema.parse(current.value));
      if (parsed) rules.push({ id: current.ref.id, rev: current.ref.rev, data: parsed });
    }

    return {
      tasks: 'items' in tasks ? tasks.items : [],
      notes,
      goal,
      rules,
      truncated: tasksTruncated || notesTruncated || rulesTruncated,
    };
  });
}

export function activityFallback(name: string) {
  return learningToolFallback(name);
}
