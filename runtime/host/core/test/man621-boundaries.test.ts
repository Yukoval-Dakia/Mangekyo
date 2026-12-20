import { describe, expect, it } from 'vitest';
import { ProtectedDraftError, type KernelErrorKind } from '@mangekyo/kernel';
import {
  classifyTypedKernelError, ExternalSourceTemporaryError, ExternalSourceUncheckedError,
  FactNotFoundError, FactReadDeniedError, KernelCommandError, LifecycleError,
} from '@mangekyo/kernel/host-api';
import { AssetBasisError } from '@mangekyo/module-content/views/asset-contract';
import { KnowledgeMergeConflict } from '@mangekyo/module-content/views/graph-evolution';
import { KnowledgeEdgeBasisError } from '@mangekyo/module-content/views/knowledge-edge';
import { contentConflict, contentInvalid, contentNotFound } from '@mangekyo/module-content/views/parse';
import { QuestionMetaConflict } from '@mangekyo/module-content/views/question-state';
import { ClaimConfirmationRequired, ClaimInputError, structuredClaim } from '@mangekyo/module-companion/views/claim';
import { studyTurn } from '@mangekyo/module-activity/views/turn-values';
import {
  classifyLinkCandidate, type LinkCandidateRow, type Proposition,
} from '@mangekyo/executor-memory-engine/link-before-create';
import { carePauseRowActive, permitsCompanionRecall, studyRecollection } from '../../knowledge/companion-recall.ts';
import {
  classifyDecisionError, commandUndoToken, textbookUndoToken, translateProposalError, undoTemplateId,
} from '../decisions.ts';
import { requestError } from '../endpoint-kit.ts';
import { stableId } from '../identity.ts';

const sessionId = stableId('man621-sess');
const objectRef = { kind: 'page' as const, id: stableId('man621-obj'), rev: 1, basisDigest: 'a'.repeat(64) };

describe('MAN-621 Part 1: companion recall fail-closed & adversarial contrast', () => {
  const baseTurn = {
    caseId: 'companion', sessionId, parentId: null, answer: '二次函数配方怎么拆项？',
    model: 'm', baseUrl: 'https://example.test/v1', allowBackgroundUnderstanding: true, currentObject: objectRef,
  };

  it('denies missing/blocked purposes, unknown sensitivity, flags, and nested metadata', () => {
    const teaching = ['storage', 'teaching'];
    const deniedPurposes = [
      [], ['storage'], ['storage', 'save_only'],
      ...['turn_only', 'turn-only', 'turn_only:abc', 'ephemeral_24h', 'curiosity', 'private', 'restricted']
        .map(tag => [...teaching, tag]),
    ];
    for (const purpose of deniedPurposes) {
      expect(permitsCompanionRecall('activity.studyTurn', baseTurn, purpose), JSON.stringify(purpose)).toBe(false);
    }
    const deniedPatches: Record<string, unknown>[] = [
      { sensitivity: 'unknown' }, { sensitivity: null }, { sensitivity: 'high' }, { sensitivity: 'medium' },
      { emotionalWeight: 'high' }, { emotionalWeight: 'unknown' }, { emotional_weight: 'high' },
      { turnOnly: true }, { turn_only: true }, { private: true }, { sensitive: true }, { restricted: true },
      { crisis: true }, { blindDrop: true }, { withdrawn: true }, { held: true }, { recallable: false },
      { allowRecall: false }, { carePause: { active: true } }, { ttl: '2027-01-01T00:00:00Z' },
      { valid_until: '2027-01-01T00:00:00Z' }, { expiresAt: '2027-01-01T00:00:00Z' },
      { purposePreset: 'save_only' }, { purposePreset: null }, { privacyProfile: 'turn_only' },
      { privacyScope: 'unknown' }, { retentionPolicy: 'ephemeral' }, { kind: 'emotion' },
      { kind: 'unknown' }, { kind: 'state' }, { governance: { sensitivity: 'unknown' } },
      { metadata: { turnOnly: true } }, { evidence_refs: [{ id: 'e1', sensitivity: 'high' }] },
      { feedback: [{ questionId: 'q1', private: true }] }, { attachment: { exploration: true } },
      { attachment: { selection: { once: true } } }, { attachment: { inquiry: { scope: 'selection-only' } } },
    ];
    for (const patch of deniedPatches) {
      expect(permitsCompanionRecall('activity.studyTurn', { ...baseTurn, ...patch }, teaching),
        JSON.stringify(patch)).toBe(false);
    }
    expect(permitsCompanionRecall('companion.carePause', { active: true }, teaching)).toBe(false);
    expect(permitsCompanionRecall('activity.studyTurn', null, teaching)).toBe(false);
  });

  it('rejects keywordless/multilingual distress and topical chat; allows authorized learning false-positives', () => {
    const teaching = ['storage', 'teaching'];
    for (const [patch, purpose] of [
      [{ answer: '最近晚上总是盯着天花板到天亮，什么都提不起劲', sensitivity: 'unknown' }, teaching],
      [{ answer: "Je n'en peux plus, je reste enferme" }, ['storage']],
      [{ answer: '最近すごくつらい', emotionalWeight: 'high' }, teaching],
    ] as const) expect(permitsCompanionRecall('activity.studyTurn', { ...baseTurn, ...patch }, purpose)).toBe(false);
    const bareParsed = studyTurn({
      caseId: 'companion', sessionId: stableId('man621-sess-bare'), parentId: null,
      answer: '今天发生了一件很平常的小事', model: 'm', baseUrl: 'https://example.test/v1',
    });
    expect([
      permitsCompanionRecall('activity.studyTurn', bareParsed, teaching),
      permitsCompanionRecall('activity.studyTurn', { ...bareParsed, allowBackgroundUnderstanding: true }, teaching),
    ]).toEqual([false, false]);
    const sensTurn = studyTurn({ ...baseTurn, sensitivity: 'unknown', emotionalWeight: 'high' });
    expect([sensTurn.sensitivity, sensTurn.emotionalWeight,
      permitsCompanionRecall('activity.studyTurn', sensTurn, teaching)]).toEqual(['unknown', 'high', false]);
    const sensClaim = structuredClaim({
      action: 'remember', category: 'preference', authority: 'directive', origin: 'learner',
      text: '不要回忆', scope: { kind: 'general' }, evidence_refs: [], supersedes: null, sensitivity: 'unknown',
    });
    const bareClaim = structuredClaim({
      action: 'remember', category: 'claim', origin: 'learner',
      text: '自由文本无物证主张', scope: { kind: 'general' }, evidence_refs: [], supersedes: null,
    });
    expect([
      sensClaim.sensitivity, permitsCompanionRecall('companion.claim', sensClaim, teaching),
      permitsCompanionRecall('companion.claim', bareClaim, teaching),
      carePauseRowActive({ active: true, expiresAt: '2020-01-01T00:00:00.000Z' }, Date.now()),
      carePauseRowActive({ active: true, expiresAt: '2099-01-01T00:00:00.000Z' }, Date.now()),
    ]).toEqual(['unknown', false, false, false, true]);
    expect(studyRecollection({
      caseId: 'companion', sessionId: stableId('man621-sess-2'), parentId: null,
      model: 'm', baseUrl: 'https://example.test/v1', answer: '函数 方程 导数 跟读 连播 回听 复盘',
    })).toBeUndefined();
    for (const answer of [
      '书里写「他彻底崩溃了，想死的心都有」，作者用了什么修辞？',
      '我并没有情绪失控或抑郁，只是卡在二次函数配方这一步。',
      '物理应力崩溃阈值、家庭电路压力与失眠对照实验数据怎么分析？',
    ]) {
      const value = { ...baseTurn, answer, sensitivity: 'learning', emotionalWeight: 'none' };
      expect(permitsCompanionRecall('activity.studyTurn', value, teaching)).toBe(true);
      expect(studyRecollection(value)).toEqual({ text: answer, object: objectRef, sessionId });
    }
  });
});

describe('MAN-621 Part 3: memory link/merge conservatism', () => {
  const cand = (id: string, text: string, similarity: number): LinkCandidateRow =>
    ({ id, rev: 1, type: 'companion.claim', text, similarity, sourceIds: ['src-a'] });
  const prop = (polarity: 'affirm' | 'deny'): Proposition =>
    ({ subject: 'learner', predicate: 'morning_vocab', scope: 'general', condition: 'daily', polarity });

  it('keeps high-similarity negations and unconfirmed paraphrases separate without structured judge', () => {
    for (const [incomingText, existing] of [
      ['我每天不背单词', '我每天背单词'], ['我不要每天早上背单词', '我每天早上背单词'],
      ['我偏好早晨背单词', '我喜欢早上背单词'],
    ] as const) {
      expect(classifyLinkCandidate({
        incomingText, incomingTier: 'explicit', candidates: [cand('c1', existing, 0.96)],
      })).toEqual({ decision: 'create', similarity: 0.96, conclusionTier: 'explicit' });
    }
  });

  it('disputes mixed equivalent+opposite candidates and refuses arbitrary merge on tied equivalents', () => {
    expect(classifyLinkCandidate({
      incomingText: '偏好A', incomingTier: 'explicit',
      candidates: [cand('c1', '旧A', 0.95), cand('c2', '旧B', 0.91)],
      judge: (_t, row) => ({ incoming: prop('affirm'), existing: prop(row.id === 'c1' ? 'affirm' : 'deny') }),
    })).toMatchObject({ decision: 'dispute', targetId: 'c2', conclusionTier: 'contradiction' });
    expect(classifyLinkCandidate({
      incomingText: '偏好A', incomingTier: 'deductive',
      candidates: [cand('c1', '旧A', 0.93), cand('c2', '旧B', 0.93)],
      judge: () => ({ incoming: prop('affirm'), existing: prop('affirm') }),
    })).toEqual({ decision: 'create', similarity: 0.93, conclusionTier: 'deductive' });
    expect(classifyLinkCandidate({
      incomingText: '偏好A', incomingTier: 'deductive', incomingSourceIds: ['src-b'],
      candidates: [cand('c1', '旧A', 0.93)], judge: () => ({ incoming: prop('affirm'), existing: prop('affirm') }),
    })).toMatchObject({ decision: 'merge', targetId: 'c1', mergedSourceIds: ['src-a', 'src-b'] });
  });
});

describe('MAN-621 Part 4: stable typed error classification & protocol parsing', () => {
  const wordings = ['冲突已变化', 'Conflict occurred', '競合しました', 'Conflit detecte', ''];

  it('classifies typed errors identically across languages and wording mutations', () => {
    const kce = (k: KernelErrorKind, status: number): [string, (m: string) => unknown, number, string] =>
      [k, m => new KernelCommandError(k, m), status, k];
    const cases: readonly [string, (msg: string) => unknown, number, string][] = [
      kce('revision_conflict', 409), kce('proposal_not_found', 404), kce('proposal_decided', 409),
      kce('command_not_found', 404), kce('command_already_undone', 409), kce('command_not_undoable', 409),
      kce('duplicate_command', 409), kce('purpose_write_denied', 403),
      ['protected_draft', m => new ProtectedDraftError(m), 409, 'protected_draft'],
      ['fact_not_found', m => new FactNotFoundError(m), 409, 'proposal_unavailable'],
      ['fact_denied', m => new FactReadDeniedError('purpose', m), 409, 'proposal_unavailable'],
      ['ext_unchecked', m => new ExternalSourceUncheckedError(m), 503, 'source_unavailable'],
      ['ext_temp', m => new ExternalSourceTemporaryError(m), 503, 'source_unavailable'],
      ['merge_conflict', m => new KnowledgeMergeConflict(m), 409, 'proposal_conflict'],
      ['question_conflict', m => new QuestionMetaConflict(m), 409, 'proposal_conflict'],
      ['claim_confirm', m => Object.assign(new ClaimConfirmationRequired(), { message: m }), 403,
        'learner_confirmation_required'],
      ['claim_input', m => new ClaimInputError(m), 400, 'invalid_request'],
      ['asset_basis', m => new AssetBasisError(m), 409, 'proposal_unavailable'],
      ['edge_basis', m => new KnowledgeEdgeBasisError(m), 409, 'proposal_unavailable'],
      ['content_conflict', m => contentConflict(m, 'rev_mismatch'), 409, 'rev_mismatch'],
      ['content_invalid', m => contentInvalid(m, 'bad_field'), 400, 'bad_field'],
      ['content_not_found', m => contentNotFound(m, 'missing_page'), 404, 'missing_page'],
      ['lifecycle', m => new LifecycleError(409, m, 'deletion_watermark_stale'), 409, 'deletion_watermark_stale'],
      ['request_err', m => requestError(409, m, 'custom_conflict'), 409, 'custom_conflict'],
    ];
    for (const [label, make, status, code] of cases) {
      for (const wording of wordings) {
        expect(classifyDecisionError(make(wording)), `${label}:${wording}`)
          .toMatchObject({ status, code, retryable: false });
      }
    }
    for (const kind of ['revision_conflict', 'command_already_undone', 'command_not_undoable'] as const) {
      expect(classifyTypedKernelError(new KernelCommandError(kind, '任意多语文案')).kind).toBe(kind);
    }
  });

  it('never classifies deceptive plain Error wording and preserves strict ID/token/version parsing', () => {
    for (const msg of [
      'Fact revision conflict', 'Proposal not found', 'Proposal already decided',
      'Command already undone: 01ARZ3NDEKTSV4RRFFQ69G5FAV', 'Command is not undoable',
      '已变化 冲突 不可用 无效', 'timeout retryable',
    ]) {
      const err = new Error(msg);
      expect([classifyTypedKernelError(err).kind, classifyDecisionError(err)]).toEqual(['unknown', undefined]);
      expect(() => translateProposalError(err)).toThrow(err);
    }
    for (const bad of [
      'undo:method-template:foo:v0', 'undo:method-template:foo:v2:from-v2', 'undo:method-template:foo:v2:from-v3',
    ]) expect(undoTemplateId(bad)).toBeUndefined();
    for (const fn of [
      () => commandUndoToken('not-a-ulid'), () => undoTemplateId('bad-prefix', true),
      () => textbookUndoToken('undo:classroom-patch:bad:123:sig'),
      () => textbookUndoToken('undo:classroom-patch:01ARZ3NDEKTSV4RRFFQ69G5FAV:abc:sig'),
    ]) expect(fn).toThrow();
  });
});
