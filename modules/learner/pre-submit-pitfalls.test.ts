import { expect, it } from 'vitest';
import type { BusWitness, Revision, Tick } from '@mangekyo/kernel';
import { learner, snapshot, use } from './test/facts.ts';
import { projectPreSubmitPitfalls, type PreSubmitPitfallRead } from './views/pre-submit-pitfalls.ts';

const asOfAt = '2026-12-01T00:00:00Z';
const paper = use(2, 'activity.workbookPaper');
const concept = use(3, 'content.asset');
const claim = use(4, 'companion.claim');
const turn = { ...use(5, 'activity.studyTurn'), rev: 2 as Revision, accessEpoch: '8' as Tick };
const quote = { id: turn.id, rev: 1, accessEpoch: '7', start: 2, excerpt: '读题' };
const item = { itemId: 'q1', number: 1, conceptIds: [concept.id] };
const history = [6, 7].map(n => ({ submission: use(n, 'activity.workbookAttempt'), itemId: item.itemId }));

async function reminders(citation = quote, source: BusWitness = turn, revoked = false) {
  const read: PreSubmitPitfallRead = {
    scope: { learner, purpose: 'teaching', recipient: 'review' },
    async openPaper() {
      return { ref: paper, items: [item], basis: [concept] };
    },
    async reopen(_scope, ref) {
      if (ref.id === claim.id) return snapshot(ref, {
        version: 1, authority: 'directive', sticky: true, category: 'claim', text: '读题', valid_until: null,
        origin: 'turn', action: 'correct', evidence_refs: [citation],
      });
      if (ref.id === turn.id) return revoked ? undefined : {
        ...snapshot(ref, { caseId: 'companion', memoryVersion: 1, workspaceRevision: 'w1', answer: '认真读题。' }),
        equivalentSince: { purpose: 'teaching', rev: 1 as Revision },
      };
      return snapshot(ref, ref.id === concept.id ? { kind: 'concept' } : {});
    },
    async openItem(_scope, row) {
      const { id, rev } = row.submission;
      return {
        ...row, activity: use(id === history[0]!.submission.id ? 8 : 9, 'activity.workbookPaper'),
        source: { ref: use(10, 'content.asset'), itemId: item.itemId }, grade: use(11, 'activity.grade'),
        admittedAt: '9' as Tick, basis: [{ ...claim, mode: 'pinned' }],
        evaluation: { ref: use(12, 'activity.evaluation'), concept, basis: [concept] },
        event: {
          ref: id, rev, occurred_at: asOfAt, concept_ids: [concept.id], item_novelty: 'same',
          outcome: 'incorrect', help_level: 'independent', error_stage: 'reading', claim_ids: [claim.id],
        },
      };
    },
  };
  return projectPreSubmitPitfalls(read, {
    paper, history, asOfAt, observedThrough: '10' as Tick,
    rules: [{ ref: claim, kind: 'sticky', conceptIds: [concept.id], errorStage: 'reading', basis: [source] }],
  });
}

it('原话跨修订须有连续的教学授权，仅返回固定提醒和题号', async () => {
  const expected = [{ text: '重读题干，条件和限制都看全了吗？', anchors: [{ itemId: 'q1', number: 1 }] }];
  expect(await reminders()).toEqual(expected);
  expect(await reminders({ ...quote, rev: 2, accessEpoch: '8' }, { ...turn, mode: 'pinned' })).toEqual(expected);
  expect(await reminders(quote, { ...turn, mode: 'pinned' })).toEqual([]);
  expect(await reminders({ ...quote, accessEpoch: '6' })).toEqual([]);
  expect(await reminders({ ...quote, start: 0 })).toEqual([]);
  expect(await reminders(quote, turn, true)).toEqual([]);
});
