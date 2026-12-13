import { expect, it } from 'vitest';
import { factId, type Revision } from '@mangekyo/kernel/host-api';
import { studyTurn } from '@mangekyo/module-activity/views/turn-values';
import { factWriter } from '../../../../kernel/test/fact-writer.ts';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { jitWitnessesCurrent, prepareFirstTurnJit, studioJitCounter } from '../../knowledge/learner-context.ts';

const settings = {
  activeProviderId: 'local', protocol: 'openai' as const, baseUrl: 'http://127.0.0.1:9901/v1', model: 'jit-test',
};
const turnData = (turn: string) => ({
  ...settings, sessionId: turn, parentId: null, caseId: 'companion', answer: '提示一下',
  workspaceRevision: 'workspace', accountRevision: '11111111-2222-3333-4444-555555555555',
});

it('首轮只装包提交前获准且未暂停的见证，重放和发送前均复验', { timeout: 30_000 }, () =>
  withLearnerDatabase(studioLearner, async db => {
    const write = factWriter(db, { learner: studioLearner, purpose: 'teaching' });
    const id = (name: string) => factId(stableId('jit-authorization', name));
    const turn = id('turn');
    const data = turnData(turn);
    const pref = (text: string) => ({
      kind: 'create' as const, id: id(text), factType: 'learner.preference', purpose: ['teaching'], data: { text },
    });
    await write([pref('先给提示')], 1);
    await write([
      pref('拒绝发送'), pref('已暂停'), { ...pref('仅存储'), purpose: ['storage'] },
      { kind: 'create', id: id('hold'), factType: 'companion.memoryHold', purpose: ['storage'],
        data: { target: id('已暂停'), held: true } },
    ], 2);
    await write([{ kind: 'create', id: turn, factType: 'activity.studyTurn', purpose: ['teaching'], data }, pref('同一时钟')], 3);
    await write([pref('提交后')], 4);
    const denied = new Set([id('拒绝发送')]);
    const maySend = (fact: { ref: { id: ReturnType<typeof factId> } }) => !denied.has(fact.ref.id);
    const collect = () => prepareFirstTurnJit(
      db, studioLearner, turn, studyTurn(data), settings, studioJitCounter([], settings)!, { maySend, authorize: async () => {} },
    );
    const missing = await prepareFirstTurnJit(
      db, studioLearner, id('missing'), studyTurn(data), settings, studioJitCounter([], settings)!, { maySend, authorize: async () => {} },
    );
    expect(missing?.basis).toEqual([]);
    expect(missing?.context.slots).toEqual({});
    const first = await collect();
    expect(first?.context.slots.rules?.rule).toEqual({ ref: id('先给提示'), rev: 1, text: '先给提示' });
    expect(first?.basis.map(w => w.id)).toEqual([id('先给提示')]);
    expect((await collect())?.receipt).toBe(first?.receipt);
    denied.add(id('先给提示'));
    expect(await studioHost(db).snapshot(tx => jitWitnessesCurrent(tx, first!.basis, maySend))).toBe(false);
    expect(await collect()).toBeUndefined();
  }, { postgres: false }));

it.each([4, 28])('首轮规则优先保留偏好（%i 字），拒绝即使暂停也须复验原话', { timeout: 30_000 }, length =>
  withLearnerDatabase(studioLearner, async db => {
    const write = factWriter(db, { learner: studioLearner, purpose: 'teaching' });
    const id = (name: string) => factId(stableId('jit-rules', name));
    const turn = id('turn');
    const data = turnData(turn);
    const preference = '甲'.repeat(length);
    const instruction = '乙'.repeat(24);
    const refusal = '别追问';
    const create = (name: string, factType: string) => ({
      kind: 'create' as const, id: id(name), factType, purpose: ['teaching'],
    });
    const directive = (text: string) => ({
      action: 'remember', version: 1, origin: 'turn', authority: 'directive', text,
      scope: { kind: 'general' }, valid_until: null, supersedes: null,
      evidence_refs: [{ id: id(text), rev: 1, accessEpoch: '0', excerpt: text, start: 0 }],
    });
    await write([instruction, refusal].map(answer => ({
      ...create(answer, 'activity.studyTurn'), data: { ...data, memoryVersion: 1, answer },
    })), 1);
    await write([
      { ...create('pref', 'learner.preference'), data: { text: preference } },
      { ...create('claim', 'companion.claim'), data: { ...directive(instruction), category: 'preference' } },
      { ...create('refusal', 'companion.claim'), data: {
        ...directive(refusal), category: 'refusal',
        refusal: { goal: '复习', intent_key: 'followup', reopen_condition: { kind: 'learner_request' } },
      } },
      { ...create('hold', 'companion.memoryHold'), purpose: ['storage'], data: { target: id('refusal'), held: true } },
      { ...create('mistake', 'companion.mistakeCrystal'), data: { rule: '注意符号' } },
      { ...create('book', 'learner.playbook'), data: { strategy_steps: ['先画图'] } },
      { ...create('avoid', 'learner.playbook'), data: {
        governance: { learnerPin: true }, counterexamples: ['直接报答案'], strategy_steps: ['不应覆盖反例'],
      } },
    ], 2);
    await write([{ ...create('blank', 'learner.preference'), data: { text: ' ' } }], 3);
    await write([{ ...create('turn', 'activity.studyTurn'), data }], 4);
    const denied = new Set<string>();
    const collect = () => prepareFirstTurnJit(
      db, studioLearner, turn, studyTurn(data), settings, studioJitCounter([], settings)!,
      { maySend: fact => !denied.has(fact.ref.id), authorize: async () => {} },
    );
    const first = await collect();
    expect(first?.context.slots.rules?.rule?.text).toBe((preference + '；' + instruction).slice(0, 48));
    expect(first?.sentPreferences.map(item => item.id)).toEqual(length === 4 ? [id('pref'), id('claim')] : [id('pref')]);
    expect(first?.context.slots.misconception).toBeUndefined();
    expect(first?.context.slots.pedagogy?.refusal?.text).toBe(refusal);
    expect(first?.context.slots.pedagogy?.playbooks?.map(item => item.text)).toEqual(['你的偏好：避免：直接报答案', '先画图']);
    expect(first?.basis.slice(-2).map(item => item.id)).toEqual([id('avoid'), id('book')]);
    expect(first?.exposedPlaybooks.map(item => item.text)).toEqual(['先画图']);
    expect(first?.basis.map(item => item.id)).toContain(id(refusal));
    denied.add(id(refusal));
    expect(await collect()).toBeUndefined();
    denied.clear();
    await write([{ kind: 'set_purpose', id: id(refusal), expectedRev: 1 as Revision, purpose: ['storage'] }], 5);
    await write([{ kind: 'set_purpose', id: id(refusal), expectedRev: 2 as Revision, purpose: ['teaching'] }], 6);
    expect(await studioHost(db).snapshot(tx => jitWitnessesCurrent(tx, first!.basis, () => true))).toBe(false);
    expect(await collect()).toBeUndefined();
  }, { postgres: false }));

it('教法依据逐候选重开并独立核对收件人，不在整轮缓存快照', { timeout: 30_000 }, () =>
  withLearnerDatabase(studioLearner, async db => {
    const write = factWriter(db, { learner: studioLearner, purpose: 'teaching' });
    const id = (name: string) => factId(stableId('jit-books', name));
    const turn = id('turn');
    const data = turnData(turn);
    const create = { kind: 'create' as const, purpose: ['teaching'] };
    const source = id('source');
    await write([{ ...create, id: source, factType: 'activity.workbookAttempt', data: {} }], 1);
    await write(['画图', '列式'].map(step => ({
      ...create, id: id(step), factType: 'learner.playbook',
      data: { strategy_steps: [step], evidence_refs: [{ id: source, rev: 1, accessEpoch: '0' }] },
    })), 2);
    await write([{ ...create, id: turn, factType: 'activity.studyTurn', data }], 3);
    const seen = new WeakSet();
    let checks = 0;
    const first = await prepareFirstTurnJit(
      db, studioLearner, turn, studyTurn(data), settings, studioJitCounter([], settings)!, {
        authorize: async () => {},
        maySend(fact) {
          if (fact.ref.id !== source) return true;
          expect(seen.has(fact)).toBe(false);
          seen.add(fact);
          return ++checks === 1;
        },
      },
    );
    expect(checks).toBe(2);
    expect(first?.exposedPlaybooks).toHaveLength(1);
    expect(first?.basis.filter(w => w.id === source)).toMatchObject([{ mode: 'following', epoch: '0' }]);
  }, { postgres: false }));

it('首轮错因须绑定全部固定来源，四项中一项拒收、暂停或撤权即失效', { timeout: 30_000 }, () =>
  withLearnerDatabase(studioLearner, async db => {
    const write = factWriter(db, { learner: studioLearner, purpose: 'teaching' });
    const id = (name: string) => factId(stableId('jit-crystal', name));
    const create = { kind: 'create' as const, purpose: ['teaching'] };
    const attempts = ['a', 'b', 'c', 'd'].map(id);
    const sourceRefs = attempts.map(id => ({ id, rev: 1, accessEpoch: '0', itemId: 'q' }));
    await write(attempts.map(id => ({
      ...create, id, factType: 'activity.workbookAttempt', data: { feedback: [{ questionId: 'q', result: 'incorrect' }] },
    })), 1);
    await write([{
      ...create, id: id('rule'), factType: 'companion.mistakeCrystal',
      data: { conceptId: id('concept'), patternKey: 'sign', rule: '注意符号', sourceRefs },
    }], 2);
    const collect = async (n: number, denied?: string) => {
      const turn = id(String(n));
      const data = turnData(turn);
      await write([{ ...create, id: turn, factType: 'activity.studyTurn', data }], n);
      return prepareFirstTurnJit(
        db, studioLearner, turn, studyTurn(data), settings, studioJitCounter([], settings)!,
        { maySend: fact => fact.ref.id !== denied, authorize: async () => {} },
      );
    };
    const first = await collect(3);
    expect(first?.context.slots.misconception?.text).toBe('注意符号');
    expect(first?.basis.filter(w => w.mode === 'pinned').map(w => w.id)).toEqual(attempts);
    expect((await collect(4, id('d')))?.context.slots).toEqual({});
    await write([{ ...create, id: id('hold'), factType: 'companion.memoryHold', data: { target: id('d'), held: true } }], 5);
    expect((await collect(6))?.context.slots).toEqual({});
    await write([{ kind: 'set_purpose', id: id('b'), expectedRev: 1 as Revision, purpose: ['storage'] }], 7);
    expect(await studioHost(db).snapshot(tx => jitWitnessesCurrent(tx, first!.basis, () => true))).toBe(false);
  }, { postgres: false }));
