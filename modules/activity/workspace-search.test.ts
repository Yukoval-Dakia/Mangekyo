import { expect, it } from 'vitest';
import type { RecallWitness } from '@mangekyo/contracts/recall';
import { candidateKey, fuseWorkspaceCandidates, projectWorkspaceRecall } from './views/workspace-search.ts';

const a = { learner: 'learner', id: 'a', type: 'activity.workspaceEntry', rev: 1, accessEpoch: '0', fts: true, trgm: false };
const b = { ...a, id: 'b' };

it('gives each witness one vote per channel and uses the kernel one-based RRF ranks', () => {
  const rows = fuseWorkspaceCandidates([a, { ...a, trgm: true }, b], { matched: 'semantic', candidates: [b, b] });
  expect(rows.map(({ candidate, rank, matched }) => [candidate.id, rank, [...matched]])).toEqual([
    ['b', 1 / 62 + 1 / 61, ['fts', 'semantic']],
    ['a', 1 / 61, ['fts', 'trgm']],
  ]);
});

it('keeps lexical order on ties and never joins stale, cross-learner or cross-type witnesses', () => {
  const distinct = [b, { ...a, learner: 'other' }, { ...a, type: 'other' }, { ...a, rev: 2 }, { ...a, accessEpoch: '1' }];
  const rows = fuseWorkspaceCandidates([a], { matched: 'semantic', candidates: distinct });
  expect(rows.map(row => candidateKey(row.candidate))).toEqual([a, ...distinct].map(candidateKey));
  expect([...rows[0]!.matched]).toEqual(['fts']);
});

const direct: RecallWitness = { id: 'a', rev: 1, type: a.type, epoch: '0', mode: 'following' };
const other = { ...direct, id: 'b' };
const point = (w: RecallWitness) => ({
  point: { factRef: { id: w.id, rev: w.rev } }, witnesses: [w], channels: ['R3'] as const,
});
const packet = {
  receipt: { version: 'recall@1', digest: 'digest', embedding: { status: 'used', profile: 'tutoring' } },
  degraded: [], omissions: [], regions: {},
} as const;

it('does not label the R3 n-gram fallback semantic, even with an embedded query', () => {
  const items = [point(direct)];
  expect(projectWorkspaceRecall(a.learner, { items, vectorMatches: [], packet }).candidates).toEqual([]);
  const degraded = [{ cause: 'embedding_unconfigured', profile: 'tutoring', scene: 'workspace_search' }] as const;
  const receipt = { ...packet.receipt, embedding: { status: 'degraded', profile: 'tutoring' } } as const;
  const fallback = projectWorkspaceRecall(a.learner, { items, vectorMatches: [], packet: { ...packet, receipt, degraded } });
  expect(fallback).toMatchObject({ candidates: [], recall: { receipt, degraded } });
});

it('intersects direct admitted R3 witnesses with vector evidence in final item order', () => {
  const dropped = { ...direct, id: 'outside-budget' };
  const basis = { ...direct, id: 'basis' };
  const items = [{ ...point(other), witnesses: [basis, other] }, point(direct)];
  const vectorMatches = [direct, dropped, basis, other];
  const hit = projectWorkspaceRecall(a.learner, { items, vectorMatches, packet });
  expect(hit.candidates).toEqual([other, direct].map(({ id, type, rev, epoch }) => ({
    learner: a.learner, id, type, rev, accessEpoch: epoch,
  })));
  const invalid = [
    { ...direct, epoch: '1' }, { ...direct, rev: 2 }, { ...direct, type: 'other' }, basis, dropped,
  ];
  expect(projectWorkspaceRecall(a.learner, { items, vectorMatches: invalid, packet }).candidates).toEqual([]);
  const nonVector = [{ ...point(other), channels: ['R1'] as const }, { ...point(direct), point: {} }];
  expect(projectWorkspaceRecall(a.learner, { items: nonVector, vectorMatches, packet }).candidates).toEqual([]);
});
