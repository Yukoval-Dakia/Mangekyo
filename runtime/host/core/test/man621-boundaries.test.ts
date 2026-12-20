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
const objectRef = {
  kind: 'page' as const, id: stableId('man621-obj'), rev: 1, basisDigest: 'a'.repeat(64),
};

describe('MAN-621 Part 1: companion recall fail-closed & adversarial contrast', () => {
  const baseTurn = {
    caseId: 'companion', sessionId, parentId: null, answer: '二次函数配方怎么拆项？',
    model: 'm', baseUrl: 'https://example.test/v1',
    allowBackgroundUnderstanding: true, currentObject: objectRef,
  };

  it('denies missing/blocked purposes, unknown sensitivity, flags, and nested metadata', () => {
    const teaching = ['storage', 'teaching'];
    const deniedPurposes: (readonly string[])[] = [
      [], ['storage'], ['storage', 'save_only'], ['storage', 'teaching', 'turn_only'],
      ['storage', 'teaching', 'turn-only'], ['storage', 'teaching', 'turn_only:abc'],
      ['storage', 'teaching', 'ephemeral_24h'], ['storage', 'teaching', 'curiosity'],
      ['storage', 'teaching', 'private'], ['storage', 'teaching', 'restricted'],
    ];
    for (const purpose of deniedPurposes) {
      expect(permitsCompanionRecall('activity.studyTurn', baseTurn, purpose), JSON.stringify(purpose)).toBe(false);
    }
    const deniedValues: Record<string, unknown>[] = [
      { ...baseTurn, sensitivity: 'unknown' },
      { ...baseTurn, sensitivity: null },
      { ...baseTurn, sensitivity: 'high' },
      { ...baseTurn, sensitivity: 'medium' },
      { ...baseTurn, emotionalWeight: 'high' },
      { ...baseTurn, emotionalWeight: 'unknown' },
      { ...baseTurn, emotional_weight: 'high' },
      { ...baseTurn, turnOnly: true },
      { ...baseTurn, turn_only: true },
      { ...baseTurn, private: true },
      { ...baseTurn, sensitive: true },
      { ...baseTurn, restricted: true },
      { ...baseTurn, crisis: true },
      { ...baseTurn, blindDrop: true },
      { ...baseTurn, withdrawn: true },
      { ...baseTurn, held: true },
      { ...baseTurn, recallable: false },
      { ...baseTurn, allowRecall: false },
      { ...baseTurn, carePause: { active: true } },
      { ...baseTurn, ttl: '2027-01-01T00:00:00Z' },
      { ...baseTurn, valid_until: '2027-01-01T00:00:00Z' },
      { ...baseTurn, expiresAt: '2027-01-01T00:00:00Z' },
      { ...baseTurn, purposePreset: 'save_only' },
      { ...baseTurn, purposePreset: null },
      { ...baseTurn, privacyProfile: 'turn_only' },
      { ...baseTurn, privacyScope: 'unknown' },
      { ...baseTurn, retentionPolicy: 'ephemeral' },
      { ...baseTurn, kind: 'emotion' },
      { ...baseTurn, kind: 'unknown' },
      { ...baseTurn, kind: 'state' },
      { ...baseTurn, governance: { sensitivity: 'unknown' } },
      { ...baseTurn, metadata: { turnOnly: true } },
      { ...baseTurn, evidence_refs: [{ id: 'e1', sensitivity: 'high' }] },
      { ...baseTurn, feedback: [{ questionId: 'q1', private: true }] },
      { ...baseTurn, attachment: { exploration: true } },
      { ...baseTurn, attachment: { selection: { once: true } } },
      { ...baseTurn, attachment: { inquiry: { scope: 'selection-only' } } },
    ];
    for (const val of deniedValues) {
      expect(permitsCompanionRecall('activity.studyTurn', val, teaching), JSON.stringify(val)).toBe(false);
    }
    expect(permitsCompanionRecall('companion.carePause', { active: true }, teaching)).toBe(false);
    expect(permitsCompanionRecall('activity.studyTurn', null, teaching)).toBe(false);
  });

  it('rejects keywordless/multilingual distress and topical chat; allows authorized learning false-positives', () => {
    const restricted = [
      { value: { ...baseTurn, answer: '最近晚上总是盯着天花板到天亮，什么都提不起劲', sensitivity: 'unknown' },
        purpose: ['storage', 'teaching'] },
      { value: { ...baseTurn, answer: "Je n'en peux plus, je reste enferme" }, purpose: ['storage'] },
      { value: { ...baseTurn, answer: '最近すごくつらい', emotionalWeight: 'high' }, purpose: ['storage', 'teaching'] },
    ];
    for (const row of restricted) {
      expect(permitsCompanionRecall('activity.studyTurn', row.value, row.purpose)).toBe(false);
    }
    // Bare free-text companion turn (even with teaching purpose & zero distress keywords) must fail closed:
    const bareParsed = studyTurn({
      caseId: 'companion', sessionId: stableId('man621-sess-bare'), parentId: null,
      answer: '今天发生了一件很平常的小事', model: 'm', baseUrl: 'https://example.test/v1',
    });
    expect(permitsCompanionRecall('activity.studyTurn', bareParsed, ['storage', 'teaching'])).toBe(false);
    expect(permitsCompanionRecall(
      'activity.studyTurn', { ...bareParsed, allowBackgroundUnderstanding: true }, ['storage', 'teaching'],
    )).toBe(false);
    // Schema preserves explicit sensitivity/emotionalWeight instead of stripping them:
    const sensTurn = studyTurn({ ...baseTurn, sensitivity: 'unknown', emotionalWeight: 'high' });
    expect([sensTurn.sensitivity, sensTurn.emotionalWeight]).toEqual(['unknown', 'high']);
    expect(permitsCompanionRecall('activity.studyTurn', sensTurn, ['storage', 'teaching'])).toBe(false);
    const sensClaim = structuredClaim({
      action: 'remember', category: 'preference', authority: 'directive', origin: 'learner',
      text: '不要回忆', scope: { kind: 'general' }, evidence_refs: [], supersedes: null, sensitivity: 'unknown',
    });
    expect(sensClaim.sensitivity).toBe('unknown');
    expect(permitsCompanionRecall('companion.claim', sensClaim, ['storage', 'teaching'])).toBe(false);
    const bareClaim = structuredClaim({
      action: 'remember', category: 'claim', origin: 'learner',
      text: '自由文本无物证主张', scope: { kind: 'general' }, evidence_refs: [], supersedes: null,
    });
    expect(permitsCompanionRecall('companion.claim', bareClaim, ['storage', 'teaching'])).toBe(false);
    expect(carePauseRowActive({ active: true, expiresAt: '2020-01-01T00:00:00.000Z' }, Date.now())).toBe(false);
    expect(carePauseRowActive({ active: true, expiresAt: '2099-01-01T00:00:00.000Z' }, Date.now())).toBe(true);
    // Ordinary companion chat containing subject/shadowing keywords without structured learning binding:
    expect(studyRecollection({
      caseId: 'companion', sessionId: stableId('man621-sess-2'), parentId: null,
      model: 'm', baseUrl: 'https://example.test/v1', answer: '函数 方程 导数 跟读 连播 回听 复盘',
    })).toBeUndefined();
    // Authorized learning turns with former false-positive keywords (quotes, negation, subject homonyms):
    const authorizedSamples = [
      '书里写「他彻底崩溃了，想死的心都有」，作者用了什么修辞？',
      '我并没有情绪失控或抑郁，只是卡在二次函数配方这一步。',
      '物理应力崩溃阈值、家庭电路压力与失眠对照实验数据怎么分析？',
    ];
    for (const answer of authorizedSamples) {
      const value = { ...baseTurn, answer, sensitivity: 'learning', emotionalWeight: 'none' };
      expect(permitsCompanionRecall('activity.studyTurn', value, ['storage', 'teaching'])).toBe(true);
      expect(studyRecollection(value)).toEqual({ text: answer, object: objectRef, sessionId });
    }
  });
});

describe('MAN-621 Part 3: memory link/merge conservatism', () => {
  const cand = (id: string, text: string, similarity: number): LinkCandidateRow => ({
    id, rev: 1, type: 'companion.claim', text, similarity, sourceIds: ['src-a'],
  });
  const prop = (polarity: 'affirm' | 'deny'): Proposition => ({
    subject: 'learner', predicate: 'morning_vocab', scope: 'general', condition: 'daily', polarity,
  });

  it('keeps high-similarity negations and unconfirmed paraphrases separate without structured judge', () => {
    for (const [incoming, existing] of [
      ['我每天不背单词', '我每天背单词'],
      ['我不要每天早上背单词', '我每天早上背单词'],
      ['我偏好早晨背单词', '我喜欢早上背单词'],
    ] as const) {
      const res = classifyLinkCandidate({
        incomingText: incoming, incomingTier: 'explicit',
        candidates: [cand('c1', existing, 0.96)],
      });
      expect(res).toEqual({ decision: 'create', similarity: 0.96, conclusionTier: 'explicit' });
    }
  });

  it('disputes mixed equivalent+opposite candidates and refuses arbitrary merge on tied equivalents', () => {
    const mixed = classifyLinkCandidate({
      incomingText: '偏好A', incomingTier: 'explicit',
      candidates: [cand('c1', '旧A', 0.95), cand('c2', '旧B', 0.91)],
      judge: (_t, row) => ({ incoming: prop('affirm'), existing: prop(row.id === 'c1' ? 'affirm' : 'deny') }),
    });
    expect(mixed).toMatchObject({ decision: 'dispute', targetId: 'c2', conclusionTier: 'contradiction' });

    const tied = classifyLinkCandidate({
      incomingText: '偏好A', incomingTier: 'deductive',
      candidates: [cand('c1', '旧A', 0.93), cand('c2', '旧B', 0.93)],
      judge: () => ({ incoming: prop('affirm'), existing: prop('affirm') }),
    });
    expect(tied).toEqual({ decision: 'create', similarity: 0.93, conclusionTier: 'deductive' });

    const merged = classifyLinkCandidate({
      incomingText: '偏好A', incomingTier: 'deductive', incomingSourceIds: ['src-b'],
      candidates: [cand('c1', '旧A', 0.93)],
      judge: () => ({ incoming: prop('affirm'), existing: prop('affirm') }),
    });
    expect(merged).toMatchObject({ decision: 'merge', targetId: 'c1', mergedSourceIds: ['src-a', 'src-b'] });
  });
});

describe('MAN-621 Part 4: stable typed error classification & protocol parsing', () => {
  const wordings = ['冲突已变化', 'Conflict occurred', '競合しました', 'Conflit detecte', ''];

  it('classifies typed errors identically across languages and wording mutations', () => {
    const cases: readonly [string, (msg: string) => unknown, { status: number; code: string }][] = [
      ['revision_conflict', m => new KernelCommandError('revision_conflict', m),
        { status: 409, code: 'revision_conflict' }],
      ['proposal_not_found', m => new KernelCommandError('proposal_not_found', m),
        { status: 404, code: 'proposal_not_found' }],
      ['proposal_decided', m => new KernelCommandError('proposal_decided', m),
        { status: 409, code: 'proposal_decided' }],
      ['command_not_found', m => new KernelCommandError('command_not_found', m),
        { status: 404, code: 'command_not_found' }],
      ['already_undone', m => new KernelCommandError('command_already_undone', m),
        { status: 409, code: 'command_already_undone' }],
      ['not_undoable', m => new KernelCommandError('command_not_undoable', m),
        { status: 409, code: 'command_not_undoable' }],
      ['duplicate_cmd', m => new KernelCommandError('duplicate_command', m),
        { status: 409, code: 'duplicate_command' }],
      ['purpose_denied', m => new KernelCommandError('purpose_write_denied', m),
        { status: 403, code: 'purpose_write_denied' }],
      ['protected_draft', m => new ProtectedDraftError(m), { status: 409, code: 'protected_draft' }],
      ['fact_not_found', m => new FactNotFoundError(m), { status: 409, code: 'proposal_unavailable' }],
      ['fact_denied', m => new FactReadDeniedError('purpose', m), { status: 409, code: 'proposal_unavailable' }],
      ['ext_unchecked', m => new ExternalSourceUncheckedError(m), { status: 503, code: 'source_unavailable' }],
      ['ext_temp', m => new ExternalSourceTemporaryError(m), { status: 503, code: 'source_unavailable' }],
      ['merge_conflict', m => new KnowledgeMergeConflict(m), { status: 409, code: 'proposal_conflict' }],
      ['question_conflict', m => new QuestionMetaConflict(m), { status: 409, code: 'proposal_conflict' }],
      ['claim_confirm', m => Object.assign(new ClaimConfirmationRequired(), { message: m }),
        { status: 403, code: 'learner_confirmation_required' }],
      ['claim_input', m => new ClaimInputError(m), { status: 400, code: 'invalid_request' }],
      ['asset_basis', m => new AssetBasisError(m), { status: 409, code: 'proposal_unavailable' }],
      ['edge_basis', m => new KnowledgeEdgeBasisError(m), { status: 409, code: 'proposal_unavailable' }],
      ['content_conflict', m => contentConflict(m, 'rev_mismatch'), { status: 409, code: 'rev_mismatch' }],
      ['content_invalid', m => contentInvalid(m, 'bad_field'), { status: 400, code: 'bad_field' }],
      ['content_not_found', m => contentNotFound(m, 'missing_page'), { status: 404, code: 'missing_page' }],
      ['lifecycle', m => new LifecycleError(409, m, 'deletion_watermark_stale'),
        { status: 409, code: 'deletion_watermark_stale' }],
      ['request_err', m => requestError(409, m, 'custom_conflict'), { status: 409, code: 'custom_conflict' }],
    ];
    for (const [label, make, expected] of cases) {
      for (const wording of wordings) {
        const res = classifyDecisionError(make(wording));
        expect(res, `${label}:${wording}`).toMatchObject({ ...expected, retryable: false });
      }
    }
    const kinds: KernelErrorKind[] = ['revision_conflict', 'command_already_undone', 'command_not_undoable'];
    for (const kind of kinds) {
      expect(classifyTypedKernelError(new KernelCommandError(kind, '任意多语文案')).kind).toBe(kind);
    }
  });

  it('never classifies deceptive plain Error wording and preserves strict ID/token/version parsing', () => {
    const deceptive = [
      'Fact revision conflict', 'Proposal not found', 'Proposal already decided',
      'Command already undone: 01ARZ3NDEKTSV4RRFFQ69G5FAV', 'Command is not undoable',
      '已变化 冲突 不可用 无效', 'timeout retryable',
    ];
    for (const msg of deceptive) {
      const err = new Error(msg);
      expect(classifyTypedKernelError(err).kind).toBe('unknown');
      expect(classifyDecisionError(err)).toBeUndefined();
      expect(() => translateProposalError(err)).toThrow(err);
    }
    expect(() => commandUndoToken('not-a-ulid')).toThrow();
    expect(undoTemplateId('undo:method-template:foo:v0')).toBeUndefined();
    expect(undoTemplateId('undo:method-template:foo:v2:from-v2')).toBeUndefined();
    expect(undoTemplateId('undo:method-template:foo:v2:from-v3')).toBeUndefined();
    expect(() => undoTemplateId('bad-prefix', true)).toThrow();
    expect(() => textbookUndoToken('undo:classroom-patch:bad:123:sig')).toThrow();
    expect(() => textbookUndoToken('undo:classroom-patch:01ARZ3NDEKTSV4RRFFQ69G5FAV:abc:sig')).toThrow();
  });
});
