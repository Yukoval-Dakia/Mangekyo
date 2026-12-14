import { expect, it } from 'vitest';
import {
  factId, FactNotFoundError, FactReadDeniedError, learnerId, type CommandContext, type FactReadOptions,
  type FactSnapshot, type Revision, type Tick,
} from '@mangekyo/kernel';
import manageClaim from './commands/manage-claim.ts';
import manageDirective from './commands/manage-standing-directive.ts';
import pause from './commands/pause-care.ts';
import publishUnderstanding from './commands/publish-understanding.ts';
import proposeInquiry from './commands/propose-inquiry.ts';
import recordOutcome from './commands/record-dreaming-outcome.ts';
import resume from './commands/resume-care.ts';
import saveBelief from './commands/save-belief.ts';
import setMemoryHold from './commands/set-memory-hold.ts';
import undoClaim from './commands/undo-claim.ts';
import carePause from './facts/care-pause.ts';
import claim from './facts/claim.ts';
import { readCarePause } from './views/care-pause.ts';
import { dreamingOutcomeState, dreamingOutcomeType, MAX_DREAMING_OUTCOME_WINDOW } from './views/dreaming-outcome.ts';
import { inquiryBacklogEntryType } from './views/inquiry-backlog.ts';
import { directiveMatchesEvent, standingDirective, standingDirectiveType } from './views/standing-directive.ts';
import { extractUnderstandings } from './views/understanding.ts';
import { claimRef } from './views/claim.ts';

const id = (n: number) => factId(String(n).padStart(26, '0'));
const learner = learnerId(id(9));
const fact = (n: number, type: string, value: FactSnapshot['value'], purpose = ['teaching']): FactSnapshot => ({
  type, ref: { learner, id: id(n), rev: 2 as Revision }, accessEpoch: '4' as Tick, value, purpose,
});

function context(...facts: FactSnapshot[]): CommandContext {
  return {
    learner,
    read: {
      async fact<T>(target: string, options: FactReadOptions) {
        expect(options).toEqual({ mode: 'following' });
        const current = facts.find(item => item.ref.id === target);
        if (!current) throw new FactNotFoundError(target);
        return current as FactSnapshot<T>;
      },
      slot: async () => { throw new Error('Unexpected slot read'); },
      range: async () => { throw new Error('Unexpected range read'); },
    },
  };
}

it('MAN-335 仅可暂缓已授权的规范实体，标记不继承教学用途', async () => {
  const input = setMemoryHold.schema.parse({ target: id(1), held: true });
  const write = (ctx: CommandContext) => setMemoryHold.write(ctx, input, undefined);
  for (const type of ['content.asset', 'content.knowledgeEntity']) {
    const target = fact(1, type, { kind: 'concept' });
    const [create] = await write(context(target));
    expect(create).toMatchObject({ kind: 'create', factType: 'companion.memoryHold', purpose: ['storage'], data: input });
    if (create?.kind !== 'create') throw new Error('缺少暂缓标记');
    const hold = fact(2, create.factType, create.data, ['storage']);
    const ctx = context(target, { ...hold, ref: { ...hold.ref, id: create.id } });
    expect(await write(ctx)).toEqual([]);
    const restore = { ...input, held: false };
    expect(await setMemoryHold.write(ctx, restore, undefined)).toEqual([
      { kind: 'correct', id: create.id, expectedRev: 2, data: restore },
    ]);
    await expect(write(context(fact(1, type, { kind: 'question' })))).rejects.toThrow('不支持');
    await expect(write(context(fact(1, type, { kind: 'concept', merged_into: id(3) })))).rejects.toThrow('不支持');
  }
  await expect(write(context(fact(1, 'plan.goal', { kind: 'concept' })))).rejects.toThrow('不支持');
  const denied = new FactReadDeniedError('recipient', '无权读取');
  const ctx = context();
  await expect(write({ ...ctx, read: { ...ctx.read, fact: async () => { throw denied; } } })).rejects.toBe(denied);
});

it('MAN-287 对话抽取与重放只发布跨会话观察，不保存题干、单个参数或一次性请求', async () => {
  const params = 'L1=1.0m, B=2T, m1=2kg, v0=4m/s';
  const prompt = '请帮我求这道题的末速度';
  const pattern = '化学电荷守恒常漏乘离子价态系数 2';
  const preference = '我一直喜欢先画图再列式';
  const constraint = '每个工作日只能学习 20 分钟';
  const answer = [params, prompt, pattern, preference, constraint].join('。');
  const turn = fact(1, 'activity.studyTurn', {
    sessionId: id(1), caseId: 'companion', parentId: null, answer, allowBackgroundUnderstanding: true,
    model: 'test', baseUrl: 'http://localhost',
  });
  const ref = claimRef({ id: id(1), rev: turn.ref.rev, accessEpoch: turn.accessEpoch });
  const source = { ref, kind: 'conversation', quoteOnly: true as const, fragments: [{ anchor: 'message', text: answer }] };
  const candidate = (excerpt: string, retention?: string, text = excerpt) => ({
    target: null, kind: 'observation', scope: { kind: 'general' }, ttl: null, text, retention,
    evidence_refs: [{ ...ref, anchor: 'message', direction: 'support', excerpt }],
  });
  const parse = (entries: object[]) => extractUnderstandings(JSON.stringify({ entries }), source, Date.now());
  expect(parse([
    candidate(params, 'recurring_pattern'), candidate('B=2T', 'preference', '题目中的参数为 B=2T'),
    candidate(prompt, 'one_off', '学习者想计算末速度'), candidate(prompt),
  ])).toEqual([]);
  const accepted = parse([
    candidate(params, 'constraint'), candidate(pattern, 'recurring_pattern'),
    candidate(preference, 'preference'), candidate(constraint, 'constraint'),
  ]);
  const replay = parse(accepted.map(({ target, data, retention }) => ({ target, ...data, retention })));
  expect(replay).toEqual(accepted);
  const entries = replay.map(({ data }, i) => ({
    id: id(i + 2), prior: null, data: { ...data, version: 2, sticky: false, undo_token: id(i + 5) },
  }));
  const input = publishUnderstanding.schema.parse({ entries });
  const writes = await publishUnderstanding.write(context(turn), input, undefined);
  expect(writes).toMatchObject([pattern, preference, constraint].map(text => ({
    kind: 'create', factType: 'companion.memoryAssertion', purpose: ['storage'], data: { kind: 'observation', text },
  })));
});

it('暂停到期前幂等，到期时按当前版本续期，恢复需原版本且不改变到期时间', async () => {
  const now = '2026-01-02T09:00:00+09:00';
  const input = pause.schema.parse({ id: id(1), now, revision: 0 });
  const expiresAt = '2026-01-03T00:00:00.000Z';
  const data = { active: true, scope: 'nudges_and_paid_background', expiresAt };
  expect(await pause.write(context(), input, undefined)).toEqual([
    { kind: 'create', id: id(1), factType: carePause.type, data, purpose: ['storage'] },
  ]);
  const ctx = context(fact(1, carePause.type, data, ['storage']));
  expect(await pause.write(ctx, input, undefined)).toEqual([]);
  expect(await readCarePause(ctx.read, id(1), Date.parse(expiresAt))).toMatchObject({ active: false, revision: 2 });
  expect(await pause.write(ctx, { ...input, now: expiresAt }, undefined)).toEqual([
    { kind: 'correct', id: id(1), expectedRev: 2, data: { ...data, expiresAt: '2026-01-04T00:00:00.000Z' } },
  ]);
  const wake = (revision: number) => resume.write(ctx, resume.schema.parse({ id: id(1), revision }), undefined);
  await expect(wake(1)).rejects.toThrow('Fact revision conflict');
  expect(await wake(2)).toEqual([{ kind: 'correct', id: id(1), expectedRev: 2, data: { ...data, active: false } }]);
  const resumed = context(fact(1, carePause.type, { ...data, active: false }, ['storage']));
  expect(await resume.write(resumed, resume.schema.parse({ id: id(1), revision: 2 }), undefined)).toEqual([]);
});

it('仅接受可教学的逐字原话及原对象，前驱撤权或版本变更后拒绝写入和撤回', async () => {
  const text = ' 先别提示 ';
  const turn = fact(1, 'activity.studyTurn', { caseId: 'companion', answer: text, memoryVersion: 1, workspaceRevision: '2' });
  const object = fact(2, 'content.asset', {}, ['all']);
  const ref = (n: number) => ({ id: id(n), rev: 2, accessEpoch: '4' });
  const scope = { kind: 'object', object: id(2), basis: [ref(2)] };
  const previous = {
    action: 'remember', authority: 'directive', category: 'preference', origin: 'turn', version: 1, scope, text,
    supersedes: null, evidence_refs: [{ ...ref(1), start: 0, excerpt: text }],
  };
  const target = fact(3, claim.type, previous);
  const data = { ...previous, action: 'correct', supersedes: ref(3) };
  const raw = { turn: id(1), directives: [{ id: id(4), data }], hypotheses: [] };
  const input = saveBelief.schema.parse(raw);
  const save = (...facts: FactSnapshot[]) => saveBelief.write(context(...facts), input, undefined);
  expect(await save(turn, target, object)).toEqual([
    { kind: 'create', id: id(4), factType: claim.type, data: claim.schema.parse(data), purpose: ['storage', 'teaching'] },
  ]);
  expect(() => saveBelief.schema.parse({ ...raw, directives: [...raw.directives, ...raw.directives] })).toThrow('同轮只能变更');
  await expect(save({ ...turn, purpose: ['storage'] }, target, object)).rejects.toThrow('本轮教学用途或原话已变化');
  await expect(save(turn, target, { ...object, purpose: ['storage'] })).rejects.toThrow('学习对象范围已变化');
  const stale = { ...target, accessEpoch: '5' as Tick };
  await expect(save(turn, stale, object)).rejects.toThrow('目标记忆的版本或用途已变更');
  await expect(save(turn, { ...target, ref: { ...target.ref, rev: 3 as Revision } }, object)).rejects.toThrow('目标记忆的版本或用途已变更');
  await expect(undoClaim.write(context(stale), undoClaim.schema.parse(ref(3)), undefined)).rejects.toThrow('目标记忆的版本或用途已变更');
  const hidden = { ...target, purpose: ['storage'] };
  await expect(save(turn, hidden, object)).rejects.toThrow('目标记忆不允许教学用途');
  const correction = manageClaim.schema.parse({
    id: id(4), data: { ...data, origin: 'learner', text: '先自己试试', scope: { kind: 'general' }, evidence_refs: [] },
  });
  expect(await manageClaim.write(context(hidden), correction, undefined)).toMatchObject([
    { kind: 'create', purpose: ['storage'], data: { scope, text: '先自己试试' } },
  ]);
});

it('研究议程只在缺失时新建，重新排队保留尝试次数，拒读或已关闭时中止', async () => {
  const entry = {
    dedupKey: 'key', kind: 'free_exploration', rationale: '原题复查', subjectIds: [id(3), id(2)], suggestedSmallBudget: 1.235,
  };
  const input = proposeInquiry.schema.parse({ id: id(1), existingRev: 2, queuedCount: 0, entry });
  const write = (ctx: CommandContext) => proposeInquiry.write(ctx, input, undefined);
  const denied = new FactReadDeniedError('purpose', '用途已撤回');
  const unavailable = context();
  unavailable.read.fact = async () => { throw denied; };
  await expect(write(unavailable)).rejects.toBe(denied);
  expect(await write(context())).toMatchObject([{ kind: 'create', data: { attempts: 0, suggestedSmallBudget: 1.24 } }]);
  const current = (status: string) => context(fact(1, inquiryBacklogEntryType, { ...entry, status, attempts: 3 }));
  expect(await write(current('advancing'))).toMatchObject([
    { kind: 'revise', expectedRev: 2, data: { attempts: 3, subjectIds: [id(3), id(2)], status: 'queued' } },
  ]);
  await expect(write(current('verified'))).rejects.toThrow('该研究线索已关闭');
});

it('教研结算窗口只保留最近四十笔，历史坏记录不参与追加', async () => {
  expect(dreamingOutcomeState({ outcomes: 'garbage', outcomeVersion: 1 }).outcomes).toHaveLength(0);
  let ctx = context();
  let state = dreamingOutcomeState({});
  for (let atMs = 1; atMs <= MAX_DREAMING_OUTCOME_WINDOW + 5; atMs++) {
    const record = { atMs, failed: false, wroteFactCount: 1, netReduction: 0 };
    const input = recordOutcome.schema.parse({ id: id(1), record });
    const [write] = await recordOutcome.write(ctx, input, undefined);
    if (!write || !('data' in write)) throw new Error('缺少教研结算');
    expect(write.kind).toBe(atMs === 1 ? 'create' : 'revise');
    state = dreamingOutcomeState(write.data);
    ctx = context(fact(1, dreamingOutcomeType, write.data));
  }
  expect(state.outcomes).toHaveLength(40);
  expect(state.outcomes[0]?.atMs).toBe(6);
});

it('长期嘱托按标准化关键词匹配，暂停后不再触发', async () => {
  const input = manageDirective.schema.parse({
    id: id(1), action: 'create', text: ' 练习 ', match: { kind: 'keywords', keywords: [' Algebra '] },
  });
  const [create] = await manageDirective.write(context(), input, undefined);
  if (create?.kind !== 'create') throw new Error('缺少长期嘱托');
  expect(create.sticky).toBe(true);
  const event = { kind: 'practice', summary: 'ALGEBRA' };
  expect(directiveMatchesEvent(standingDirective(create.data), event)).toBe(true);
  const ctx = context(fact(1, standingDirectiveType, create.data));
  const stop = manageDirective.schema.parse({ id: id(1), action: 'pause', expectedRev: 2 });
  const [update] = await manageDirective.write(ctx, stop, undefined);
  if (update?.kind !== 'correct') throw new Error('缺少暂停嘱托');
  expect(directiveMatchesEvent(standingDirective(update.data), event)).toBe(false);
});
