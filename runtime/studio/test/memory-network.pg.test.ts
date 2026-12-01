import { expect, it } from 'vitest';
import { factId } from '../../../kernel/src/declarations/ids.ts';
import { testDatabaseUrl, withLearnerDatabase } from '../../../kernel/test/learner-database.ts';
import { stableId, studioLearner } from '../identity.ts';
import { openTransparency } from '../transparency.ts';
import { openMemoryManagement } from '../memory-management.ts';
import { readMemoryGateway } from '../memory-gateway.ts';
import { loadStudioTestModule, studioTestCommands } from './modules.ts';

it.skipIf(!testDatabaseUrl)('memory network keypoints: compressed brief, zero raw injection, hold/forget propagation', () =>
  withLearnerDatabase(studioLearner, async db => {
    const modules = await Promise.all(['activity', 'companion', 'content', 'learner', 'plan'].map(loadStudioTestModule));
    const [activity, companion] = modules;
    const { sendAs: send } = studioTestCommands(db, modules, 'mn-cmd', 'teaching', {
      crossModuleWrites: { 'activity.setWorkspaceTeaching': { set_purpose: ['activity.studyGoal'] } },
    });
    const overview = openTransparency(db).memoryOverview;
      const srcNoteId = factId(stableId('mn', 'note'));
      await send('activity.organizerCreateNote', 'note', { id: srcNoteId, title: '极限笔记', markdown: '定义', materialId: null }, 'learner', 'storage');
      await send('activity.setWorkspaceTeaching', 'note-teach', { id: srcNoteId, expectedRev: 1, enabled: true }, 'learner', 'storage');
      const noteUse = { id: srcNoteId, rev: 2, accessEpoch: '1' };
      const c1 = factId(stableId('mn', 'c1'));
      const c2 = factId(stableId('mn', 'c2'));
      for (const [key, name] of [['c1', '极限'], ['c2', '导数']] as const) {
        await send('content.createKnowledgeEntity', key, { id: key === 'c1' ? c1 : c2, purpose: 'teaching',
          entity: { kind: 'concept', canonicalName: name, aliases: [], merged_into: null },
          resolution: { decision: 'no-match', reason: '新概念', candidates: [], sourceUses: [noteUse] } });
      }
      const c1Use = { id: c1, rev: 1, accessEpoch: '0' };
      const c2Use = { id: c2, rev: 1, accessEpoch: '0' };
      const from = { kind: 'concept', sourceUse: c1Use }, to = { kind: 'concept', sourceUse: c2Use };
      const prereqClaim = { kind: 'prereq_of', scope: 'calculus', from, to, sourceUses: [c1Use, c2Use] };
      const proofId = factId(stableId('mn', 'edge-proof'));
      await send('content.recordKnowledgeEdgeEvidence', 'proof', { id: proofId, purpose: 'teaching', method: 'trusted_source', edge: prereqClaim });
      await send('content.createVerifiedKnowledgeEdge', 'e-prereq', { id: factId(stableId('mn', 'e-prereq')), purpose: 'teaching', edge: prereqClaim, verification: { id: proofId, rev: 1, accessEpoch: '0' } });
      const goal = factId(stableId('mn', 'goal'));
      await send('activity.setStudyGoal', 'goal', { id: goal, data: { text: '周六不安排学习。' + '目标细节'.repeat(350) } }, 'learner', 'storage');
      await send('activity.setWorkspaceTeaching', 'goal-use', { id: goal, expectedRev: 1, enabled: true }, 'learner', 'storage');
      await send('learner.declarePreference', 'private', { id: factId(stableId('mn', 'private')), data: { text: '只保存的私人偏好', tags: [], scope: {} } }, 'learner', 'storage');

      const paperId = factId(stableId('mn', 'paper'));
      const sourceQuestion = { id: factId(stableId('mn', 'source-question')), rev: 1, accessEpoch: '0' };
      await send('content.saveQuestion', 'source-question', { id: sourceQuestion.id, purpose: 'teaching', asset: { kind: 'question', title: '极限题', promptBlockId: 'p', blocks: [{ id: 'p', parentId: null, body: { kind: 'text', text: '写出求极限的方法' } }] } });
      await send('content.createKnowledgeEdge', 'question-concept', { id: factId(stableId('mn', 'question-concept')), purpose: 'teaching', edge: { kind: 'targets_concept', scope: 'calculus', from: { kind: 'question', sourceUse: sourceQuestion }, to, sourceUses: [sourceQuestion, c2Use] } });
      const question = { kind: 'numeric', prompt: '求极限', answer: 1, tolerance: 0, unit: null, explanation: null };
      await send('activity.saveWorkbookPaper', 'paper', { id: paperId, data: { title: '小测', materialId: null, savedAt: '2026-11-21T09:00:00.000Z',
        questions: [{ id: 'item1', ...question }, { id: 'item2', kind: 'exact', prompt: '写出求极限的方法', answers: ['代入法'], explanation: null, sourceQuestionRef: { id: sourceQuestion.id, rev: 1 } }] } }, 'learner', 'storage');
      await send('activity.setWorkspaceTeaching', 'paper-use', { id: paperId, expectedRev: 1, enabled: true }, 'learner', 'storage');
      const attemptId = factId(stableId('mn', 'att'));
      await send('activity.submitWorkbookAttempt', 'att', { id: attemptId, data: { paperId, requestId: 'att-req-0001', submittedAt: '2026-11-21T09:05:00.000Z', answers: { item1: '1', item2: '私密作答'.repeat(180) } } }, 'learner', 'storage');
      await send('activity.setWorkspaceTeaching', 'att-teach', { id: attemptId, expectedRev: 1, enabled: true }, 'learner', 'storage');

      const longAnswer = '我习惯先画图再推导；不要推送刷题提醒。' + '补充说明'.repeat(400);
      const turnId = factId(stableId('mn', 'turn'));
      await send('activity.submitTurn', 'turn', { id: turnId, data: { sessionId: turnId, caseId: 'companion', parentId: null, answer: longAnswer, memoryVersion: 1, workspaceRevision: 'w1', allowBackgroundUnderstanding: true, model: 'm', baseUrl: 'http://127.0.0.1:4000/v1' } });
      const turnUse = (excerpt: string) => ({ id: turnId, rev: 1, accessEpoch: '0', start: longAnswer.indexOf(excerpt), excerpt });
      const prefId = factId(stableId('mn', 'm-pref'));
      const refusalId = factId(stableId('mn', 'm-refusal'));
      await send('companion.saveBelief', 'beliefs', {
        turn: turnId,
        directives: [
          { id: prefId, data: { version: 1, action: 'remember', category: 'preference', origin: 'turn', authority: 'directive', text: '我习惯先画图再推导', scope: { kind: 'general' }, valid_until: null, supersedes: null, evidence_refs: [turnUse('我习惯先画图再推导')] } },
          { id: refusalId, data: { version: 1, action: 'remember', category: 'refusal', origin: 'turn', authority: 'directive', refusal: { goal: 'practice', intent_key: 'drill', reopen_condition: { kind: 'learner_request' } }, text: '不要推送刷题提醒', scope: { kind: 'general' }, valid_until: null, supersedes: null, evidence_refs: [turnUse('不要推送刷题提醒')] } },
        ],
        hypotheses: [{
          id: factId(stableId('mn', 'h1')), quote: null,
          data: { version: 2, kind: 'observation', text: '能独立完成标准极限求值', scope: { kind: 'general' }, ttl: null, sticky: false, undo_token: factId(stableId('mn', 'h1-undo')), evidence_refs: [{ id: attemptId, rev: 2, accessEpoch: '1', anchor: 'item1', excerpt: '1', direction: 'support' }], belief: { turn: turnId, supersedes: null, forgotten: false } },
        }],
      }, 'companion');

      const gateway = (ownerId: string) => readMemoryGateway({
        db, owner: { kind: 'session', id: ownerId, step: 'memory' },
        scope: { preference: {}, links: [{ kind: 'concept', id: c2 }], attempt: { id: attemptId, itemId: 'item2' } },
        intent: 'tutoring', maxBytes: 8192, maySend: () => true, authorize: async () => {},
      });

      const packet = await gateway('mn-session');
      expect(packet).toBeDefined();
      const bundle = packet!.bundle as { data: Record<string, unknown[]>; omitted: { cause?: string; reason: string }[] };
      expect(bundle.data.current_answer).toBeUndefined();
      expect(bundle.data.memory).toBeUndefined();
      const context = packet!.context;
      expect(context).not.toContain('补充说明');
      expect(context).toContain('周六不安排学习');
      expect(context).not.toMatch(/目标细节|只保存的私人偏好|私密作答/);
      expect(bundle.omitted).toContainEqual(expect.objectContaining({ region: 'current_answer', reason: 'budget' }));
      expect(bundle.omitted).toContainEqual(expect.objectContaining({ cause: 'save_only' }));
      expect(context).toContain('极限是前置概念');
      const keypoints = (bundle.data.keypoints as { keypoints: { lane: string; text: string }[] }[])[0]!.keypoints;
      expect(keypoints.filter(point => point.lane === 'hard').length).toBeLessThanOrEqual(4);
      for (const point of keypoints) expect([...point.text].length).toBeLessThanOrEqual(point.lane === 'hard' ? 80 : 60);
      expect(keypoints.some(point => point.text.includes('不要推送刷题提醒'))).toBe(true);
      expect(packet!.receipt.bulletCount).toBe(keypoints.length);
      expect(packet!.receipt.bytes).toBe(Buffer.byteLength(context));
      expect(packet!.receipt.bytes).toBeLessThanOrEqual(3200);

      // 暂不带入：暂停注入但保留记录；可在记忆网络页恢复。
      const manage = openMemoryManagement(db, activity!, companion!);
      const hypothesis = (await overview()).hypotheses[0]!;
      const hidden = await manage.manage(hypothesis.id, { action: 'forget', rev: hypothesis.rev, accessEpoch: hypothesis.accessEpoch, requestId: 'hide-hypothesis' });
      expect((await overview()).hypotheses).toHaveLength(0);
      expect((await db.query('SELECT feedback FROM memory_utilization WHERE learner_id=$1 AND fact_id=$2', [studioLearner, hypothesis.id])).rows).toEqual([{ feedback: 'forget' }]);
      await manage.undo(hypothesis.id, { undo_token: 'memory' in hidden ? hidden.memory.undo_token : null });
      expect((await overview()).hypotheses.map(item => item.id)).toEqual([hypothesis.id]);
      await manage.manage(hypothesis.id, { action: 'hold', requestId: 'hold-hypothesis' });
      const hypothesisState = async () => (await overview()).memoryNetwork;
      const heldHypothesis = await hypothesisState();
      expect(heldHypothesis.heldIds).toContain(hypothesis.id);
      expect(heldHypothesis.threads.flatMap(thread => thread.misconceptions)).toContainEqual(expect.objectContaining({ id: hypothesis.id, held: true }));
      await manage.manage(hypothesis.id, { action: 'unhold', requestId: 'unhold-hypothesis' });
      expect((await hypothesisState()).threads.flatMap(thread => thread.misconceptions)).toContainEqual(expect.objectContaining({ id: hypothesis.id, held: false }));
      await manage.manage(refusalId, { action: 'hold', requestId: 'hold-req-1' });
      const heldPacket = await gateway('mn-session-hold');
      expect(heldPacket!.context).not.toContain('不要推送刷题提醒');
      expect(heldPacket!.bundle.omitted.some(item => 'cause' in item && item.cause === 'held')).toBe(true);

      const { memoryNetwork: network } = await overview();
      expect(network.directives.items.find(item => item.id === refusalId)?.held).toBe(true);
      expect(network.keypoints.some(point => point.text.includes('不要推送刷题提醒'))).toBe(false);
      // 遗忘 + 撤销：立即从注入与页面消失，undo 后恢复。
      const receipt = await manage.manage(refusalId, { action: 'forget', rev: 1, accessEpoch: '0', requestId: 'forget-req-1' });
      const token = (receipt as { memory?: { undo_token?: string } }).memory?.undo_token;
      expect(token).toBeDefined();
      const afterForget = await gateway('mn-session-forget');
      expect(afterForget!.context).not.toContain('不要推送刷题提醒');
      const forgetEntryId = (receipt as { id?: string }).id!;
      await manage.undo(forgetEntryId, { undo_token: token });
      expect((await overview()).memoryNetwork.directives.items.some(item => item.id === refusalId)).toBe(true);
      // 暂不带入在撤销遗忘后仍然成立，显式恢复后重新进入注入与预览。
      await manage.manage(refusalId, { action: 'unhold', requestId: 'unhold-req-1' });
      expect((await overview()).memoryNetwork.keypoints.some(point => point.text.includes('不要推送刷题提醒'))).toBe(true);
      // 更正立即生效：新表述替换旧表述进入注入与页面。
      await manage.manage(prefId, { action: 'correct', text: '先看例题再独立推导', rev: 1, accessEpoch: '0', requestId: 'correct-req-1' });
      const corrected = await gateway('mn-session-corrected');
      expect(corrected?.context).toContain('先看例题再独立推导');
      expect(corrected?.context).not.toContain('我习惯先画图再推导');
      await db.tx({ learner: studioLearner }, async tx => tx.withLearnerWrite(async tick => {
        await tx.query('INSERT INTO tombstones (learner_id, kind, id, generation) VALUES ($1, $2, $3, $4)', [studioLearner, 'fact', prefId, tick]);
      }));
      const tombstoned = await gateway('mn-session-tombstone');
      expect(tombstoned!.context).not.toContain('先看例题再独立推导');
      expect(tombstoned!.bundle.omitted).toContainEqual(expect.objectContaining({ cause: 'basis_stale' }));
      expect(tombstoned!.context).toContain('不要推送刷题提醒');
      await send('activity.setWorkspaceTeaching', 'revoke-turn', { id: turnId, expectedRev: 1, enabled: false }, 'learner', 'storage');
      const revoked = await gateway('mn-session-revoked');
      expect(revoked!.context).not.toMatch(/先看例题再独立推导|不要推送刷题提醒|补充说明/);
      expect(revoked!.bundle.omitted).toContainEqual(expect.objectContaining({ cause: 'revoked' }));
  }));
