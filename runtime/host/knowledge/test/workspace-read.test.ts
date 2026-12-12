import { expect, it } from 'vitest';
import { derivationId, factId, learnerId, type FactSnapshot, type ReadTransaction } from '@mangekyo/kernel';
import { readWorkspaceAccessRows } from '@mangekyo/module-activity/views/workspace-catalog';
import { workbookAttemptType, workbookPaperType, workbookRubricAssessmentType } from '@mangekyo/module-activity/views/workbook-values';
import { workspaceEntryType } from '@mangekyo/module-activity/views/workspace-entry-values';
import { projectOpenedLearning } from '@mangekyo/module-activity/views/workspace';
import {
  parseWorkspaceSearch, searchWorkspaceRecords, workspaceAssessmentBasis, workspaceRead, type AssessmentSlot,
} from '../workspace-read.ts';

const learner = learnerId('01KFS4AAA00000000000000000');
const first = factId('01KFS4AAA00000000000000001');
const second = factId('01KFS4AAA00000000000000002');
const shared = factId('01KFS4AAA00000000000000003');
const body = '题'.repeat(3999) + '📝答案另见';
const candidate = (id: string) => ({ learner, id, type: workspaceEntryType, rev: 1, accessEpoch: '0', fts: false, trgm: false });

function fixture() {
  const reads: string[] = [];
  const tx = {
    learner,
    async query(_sql: string, params: unknown[]) {
      if (params.length === 1) return { rows: [{ clock: '5' }] };
      if (Array.isArray(params[1])) return { rows: [candidate(first), candidate(second)] };
      const id = String(params[1]);
      reads.push(id);
      const data = id === shared
        ? { kind: 'question', title: '试题', body, answer: '参考解', basis: [] }
        : { kind: 'page', title: id, body: '笔记', links: [shared], basis: [{ id: shared, rev: 1, epoch: '0' }] };
      return { rows: [{
        type: workspaceEntryType, current_rev: 1, rev: 1, access_epoch: '0', purpose: ['teaching'],
        revision_purpose: ['teaching'], retracted_rev: null, kind: 'value', data,
      }] };
    },
  } as unknown as ReadTransaction;
  return { tx, reads };
}

it('两条候选共用依据时逐次核对接收人，撤权后只交付第一条的见证', async () => {
  const { tx, reads } = fixture();
  const tracked: string[] = [];
  let checks = 0;
  const page = await searchWorkspaceRecords(tx, parseWorkspaceSearch({}), {
    recipient: 'workspace',
    maySend: fact => fact.ref.id !== shared || ++checks === 1,
    track: fact => tracked.push(fact.ref.id),
  });
  expect(checks).toBe(2);
  expect(page?.results.map(item => item.id)).toEqual([first]);
  expect(tracked).toEqual([shared, first]);
  expect(reads.filter(id => id === shared)).toHaveLength(1);
});

it('工作区保留分页和参考解，开卷仅返回完整题面，单题不带评估或分页标记', async () => {
  const { tx } = fixture();
  const facts: FactSnapshot[] = [];
  const read = async (offset: number) => JSON.parse(await workspaceRead(tx, { id: shared, offset }, f => facts.push(f), () => true));
  const value = await read(0);
  expect(value.question.answer).toBe('参考解');
  expect(value.nextOffset).toBe(4000);
  expect(value.content + (await read(value.nextOffset)).content).toContain(body);
  const whole = projectOpenedLearning(value, facts[0]!, { kind: 'whole' });
  expect(whole?.content).toBe(body);
  expect(whole).not.toHaveProperty('nextOffset');
  expect(whole).not.toHaveProperty('question');
  const item = projectOpenedLearning({ ...value, assessments: ['评价'] }, facts[0]!, { kind: 'question', index: 1 });
  expect(item?.sourceRef?.anchor).toEqual({ kind: 'question', itemId: 'question' });
  expect(item?.content).toBe(body);
  expect(item).not.toHaveProperty('assessments');
  expect(item).not.toHaveProperty('nextOffset');
  expect(item).not.toHaveProperty('question');
});

it('关联记录批量取元数据并按初版作者配对，缺见证时排除，不依赖查询顺序', async () => {
  let queries = 0;
  const tx = {
    learner,
    async query(_sql: string, params: unknown[]) {
      queries++;
      if (params.length === 3) {
        expect(params[2]).toEqual(['1', '1', '1']);
        return { rows: [{ id: second, author: 'learner' }, { id: first, author: 'companion' }] };
      }
      return { rows: [first, shared, second].map(id => ({
        id, currentRev: 3, type: workspaceEntryType, purpose: ['teaching'], author: 'learner', createdTick: '5',
      })) };
    },
  } as unknown as ReadTransaction;
  expect((await readWorkspaceAccessRows(tx, [])).size).toBe(0);
  const rows = await readWorkspaceAccessRows(tx, [first, second, shared]);
  expect(queries).toBe(2);
  expect(rows.get(first)).toMatchObject({ rev: 3, author: 'companion' });
  expect(rows.get(second)).toMatchObject({ author: 'learner' });
  expect(rows.has(shared)).toBe(false);
});

it('评估依据逐次重开，原答跟随、原卷固定，撤权和代次漂移拒绝，系统错误上抛', async () => {
  const slot: AssessmentSlot = {
    kind: 'slot', slotType: workbookRubricAssessmentType, slotKey: 'key', derivationId: derivationId(shared), mode: 'following',
  };
  const inputs = [first, second].map(id => ({ kind: 'fact', id, rev: 1, accessEpoch: '0', mode: 'pinned' }));
  const modes: unknown[] = [];
  let epoch = '0';
  const tx = {
    learner,
    async query(_sql: string, params: unknown[]) {
      if (params[1] !== first && params[1] !== second) return { rows: [{
        effectiveTick: '3', gatherTick: '2', selectionEndedTick: null, scopeKeys: { attemptId: first, paperId: second },
        manifest: { version: 1, purpose: 'teaching', learner, gatherTick: '2', inputs },
      }] };
      modes.push(params[2]);
      return { rows: [{
        type: params[1] === first ? workbookAttemptType : workbookPaperType, data: {},
        current_rev: 1, rev: 1, access_epoch: epoch, purpose: ['teaching'], revision_purpose: ['teaching'],
        retracted_rev: null, kind: 'value',
      }] };
    },
  } as unknown as ReadTransaction;
  expect(await workspaceAssessmentBasis(tx, slot, () => true)).toMatchObject({ facts: [{ mode: 'following' }, { mode: 'pinned' }] });
  expect(modes).toEqual([null, 1]);
  expect(await workspaceAssessmentBasis(tx, slot, f => f.ref.id !== second)).toBeUndefined();
  await expect(workspaceAssessmentBasis(tx, slot, () => { throw new Error('授权异常'); })).rejects.toThrow('授权异常');
  epoch = '1';
  expect(await workspaceAssessmentBasis(tx, slot, () => true)).toBeUndefined();
});
