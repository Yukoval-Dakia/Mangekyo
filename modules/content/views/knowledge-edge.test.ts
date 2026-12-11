import { expect, it } from 'vitest';
import { assetType } from './asset-contract.ts';
import { conceptLinksFromSnap, knowledgeEdgeType, workspaceEntryType } from './knowledge-edge.ts';

const seededQuestionId = '01ARZ3NDEKTSV4RRFFQ69G5FA1';
const seededConceptId = '01ARZ3NDEKTSV4RRFFQ69G5FA2';
const edgeId = '01ARZ3NDEKTSV4RRFFQ69G5FA3';
const workspaceQuestionId = '01ARZ3NDEKTSV4RRFFQ69G5FA4';

const fact = (id: string, type: string, data: unknown, rev = 1) => ({ id, type, data, rev });
const edge = ({
  questionId = seededQuestionId, conceptId = seededConceptId, questionRev = 2, kind = 'targets_concept',
}: { questionId?: string; conceptId?: string; questionRev?: unknown; kind?: string } = {}) =>
  fact(edgeId, knowledgeEdgeType, {
    kind,
    from: { sourceUse: { id: questionId, rev: questionRev } },
    to: { sourceUse: { id: conceptId } },
  }, 3);
const snap = (...facts: ReturnType<typeof fact>[]) => ({ factsById: new Map(facts.map(row => [row.id, row])) });

const question = fact(seededQuestionId, assetType, { kind: 'question' }, 4);
const concept = fact(seededConceptId, assetType, { kind: 'concept' });
const workspaceQuestion = fact(workspaceQuestionId, workspaceEntryType, { kind: 'question' });
const expectedLink = {
  questionId: seededQuestionId, questionRev: 2, conceptId: seededConceptId,
  edgeRef: { id: edgeId, rev: 3, type: knowledgeEdgeType },
};

it('keeps the revision pinned on the question link and the edge fact reference', () => {
  expect(conceptLinksFromSnap(snap(question, concept, edge()))).toEqual([expectedLink]);
});

it('skips edges with invalid endpoint ULIDs even when those facts exist', () => {
  const malformed = '01ARZ3NDEKTSV4RRFFQ69G5FAI';
  expect(conceptLinksFromSnap(snap(
    { ...question, id: malformed }, concept, edge({ questionId: malformed }),
  ))).toEqual([]);
  expect(conceptLinksFromSnap(snap(
    question, { ...concept, id: malformed }, edge({ conceptId: malformed }),
  ))).toEqual([]);
});

it('skips an edge whose concept fact is missing', () => {
  expect(conceptLinksFromSnap(snap(question, edge()))).toEqual([]);
});

it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, 'invalid'])(
  'skips an edge with invalid question revision %s',
  questionRev => {
    expect(conceptLinksFromSnap(snap(question, concept, edge({ questionRev })))).toEqual([]);
  },
);

it('skips edge kinds other than targets_concept', () => {
  expect(conceptLinksFromSnap(snap(question, concept, edge({ kind: 'related_to' })))).toEqual([]);
});

it('checks authorization by question ID for asset questions', () => {
  const snapshot = snap(question, concept, edge());
  expect(conceptLinksFromSnap(snapshot, new Map())).toEqual([]);
  expect(conceptLinksFromSnap(snapshot, new Map([[seededQuestionId, 4]]))).toEqual([expectedLink]);
});

it('applies the authorization filter to the supplied asset fact type', () => {
  const snapshot = snap(workspaceQuestion, concept, edge({ questionId: workspaceQuestionId }));
  const authorized = new Map([[workspaceQuestionId, 4]]);
  const expected = [{ ...expectedLink, questionId: workspaceQuestionId }];

  expect(conceptLinksFromSnap(snapshot, new Map())).toEqual(expected);
  expect(conceptLinksFromSnap(snapshot, new Map(), workspaceEntryType)).toEqual([]);
  expect(conceptLinksFromSnap(snapshot, authorized, workspaceEntryType)).toEqual(expected);
});
