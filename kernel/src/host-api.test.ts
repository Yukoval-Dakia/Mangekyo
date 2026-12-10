import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import * as writes from './commands/writes.ts';
import * as candidate from './derivations/candidate.ts';
import * as gather from './derivations/gather.ts';
import type { CandidateHooks, CandidatePolicy } from './host-api.ts';
import * as hostApi from './host-api.ts';
import * as lifecycle from './lifecycle.ts';

// MAN-210: runtime/host must reach these kernel internals through this barrel only (ADR-0018).
describe('host-api host surface', () => {
  it('re-exports lifecycle, gather, candidate and fact-write primitives by identity', () => {
    expect(hostApi.assertDeletionWatermark).toBe(lifecycle.assertDeletionWatermark);
    expect(hostApi.assertUnburned).toBe(lifecycle.assertUnburned);
    expect(hostApi.deletionState).toBe(lifecycle.deletionState);
    expect(hostApi.deletionWatermark).toBe(lifecycle.deletionWatermark);
    expect(hostApi.eraseOriginal).toBe(lifecycle.eraseOriginal);
    expect(hostApi.gatherSnapshot).toBe(gather.gatherSnapshot);
    expect(hostApi.MissingSlotInputs).toBe(gather.MissingSlotInputs);
    expect(hostApi.sealCandidate).toBe(candidate.sealCandidate);
    expect(hostApi.submitCandidate).toBe(candidate.submitCandidate);
    expect(hostApi.applyFactWrites).toBe(writes.applyFactWrites);
  });

  it('exposes candidate policy and hooks as types, not runtime values', () => {
    const contracts: (CandidatePolicy | CandidateHooks)[] = [];
    expect('CandidatePolicy' in hostApi).toBe(false);
    expect('CandidateHooks' in hostApi).toBe(false);
    expect(contracts).toEqual([]);
  });

  it('declares explicit named exports only, never a wildcard re-export', async () => {
    const source = await readFile(new URL('./host-api.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/^export\s+\*/m);
    expect(source).toMatch(/^export \{/m);
  });
});
