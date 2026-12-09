import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  bucketMentionTokens,
  checkBaselineDirection,
  diffNumericLeaves,
  evaluateBaselineDirection,
  flattenNumericLeaves,
} from './check-baseline-direction.mjs';

function evaluate(base, head, adrTexts = []) {
  return evaluateBaselineDirection({
    base,
    head,
    adrDocuments: adrTexts.map((text, index) => ({ path: `docs/adr/000${index}-test.md`, text })),
  });
}

function git(root, args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

async function withTempGitRepo(fn) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mangekyo-baseline-direction-'));
  try {
    git(root, ['init', '-q', '-b', 'main']);
    git(root, ['config', 'user.email', 'baseline-direction@example.com']);
    git(root, ['config', 'user.name', 'Baseline Direction Test']);
    return await fn(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

async function writeFile(root, relPath, text) {
  const fullPath = path.join(root, relPath);
  await fs.mkdir(path.dirname(fullPath), { recursive: true });
  await fs.writeFile(fullPath, text, 'utf8');
}

async function writeBaseline(root, data) {
  await writeFile(root, 'scripts/ratchet-baselines.json', `${JSON.stringify(data, null, 2)}\n`);
}

function commitAll(root, message) {
  git(root, ['add', '--all']);
  git(root, ['commit', '-q', '-m', message]);
}

describe('check-baseline-direction', () => {
  it('flattens nested numeric leaves and ignores strings and arrays of strings', () => {
    const leaves = flattenNumericLeaves({
      version: 2,
      note: 'not a number',
      approvedPackages: { modules: ['plan', 'content'] },
      semanticRatchets: { hostDeepInternalImports: { modules: 747, executors: 139, kernel: 250 } },
    });
    expect([...leaves.keys()]).toEqual([
      'version',
      'semanticRatchets.hostDeepInternalImports.modules',
      'semanticRatchets.hostDeepInternalImports.executors',
      'semanticRatchets.hostDeepInternalImports.kernel',
    ]);
  });

  it('passes a pure ratchet-down: every value decreases and removed buckets are allowed', () => {
    const { lowered, removed } = diffNumericLeaves(
      flattenNumericLeaves({ lineBudgets: { kernel: 100, modules: { plan: 60 } } }),
      flattenNumericLeaves({ lineBudgets: { kernel: 90 } }),
    );
    expect(lowered.map(change => `${change.key}:${change.from}->${change.to}`)).toEqual(['lineBudgets.kernel:100->90']);
    expect(removed.map(change => change.key)).toEqual(['lineBudgets.modules.plan']);

    const result = evaluate({ lineBudgets: { kernel: 100 } }, { lineBudgets: { kernel: 90 } });
    expect(result.ok).toBe(true);
    expect(result.raised).toEqual([]);
    expect(result.uncovered).toEqual([]);
  });

  it('fails a raise without an ADR that mentions the bucket', () => {
    const result = evaluate({ lineBudgets: { kernel: 100 } }, { lineBudgets: { kernel: 101 } });
    expect(result.ok).toBe(false);
    expect(result.uncovered).toHaveLength(1);
    expect(result.uncovered[0]).toMatchObject({ key: 'lineBudgets.kernel', from: 100, to: 101 });

    const unrelated = evaluate({ lineBudgets: { kernel: 100 } }, { lineBudgets: { kernel: 101 } }, [
      'This ADR only talks about surfacesWeb.',
    ]);
    expect(unrelated.ok).toBe(false);
  });

  it('passes a raise covered by a newly added or modified ADR', () => {
    const result = evaluate({ lineBudgets: { kernel: 100 } }, { lineBudgets: { kernel: 101 } }, [
      '# ADR\n\nRaise `lineBudgets.kernel` from 100 to 101 for a documented reason.\n',
    ]);
    expect(result.ok).toBe(true);
    expect(result.covered).toHaveLength(1);
    expect(result.covered[0]).toMatchObject({ key: 'lineBudgets.kernel', adr: 'docs/adr/0000-test.md' });
  });

  it('matches nested ratchet sub-keys such as hostDeepInternalImports.modules', () => {
    const result = evaluate(
      { semanticRatchets: { hostDeepInternalImports: { modules: 10, executors: 5 } } },
      { semanticRatchets: { hostDeepInternalImports: { modules: 12, executors: 5 } } },
      ['Raise `hostDeepInternalImports.modules` to 12.'],
    );
    expect(result.ok).toBe(true);
    expect(result.raised.map(raise => raise.key)).toEqual(['semanticRatchets.hostDeepInternalImports.modules']);
    expect(bucketMentionTokens('semanticRatchets.hostDeepInternalImports.modules')).toEqual([
      'semanticRatchets.hostDeepInternalImports.modules',
      'hostDeepInternalImports.modules',
      'modules',
    ]);

    const wrongSubKey = evaluate(
      { semanticRatchets: { hostDeepInternalImports: { modules: 10, executors: 5 } } },
      { semanticRatchets: { hostDeepInternalImports: { modules: 12, executors: 5 } } },
      ['Raise `hostDeepInternalImports.executors` only.'],
    );
    expect(wrongSubKey.ok).toBe(false);
  });

  it('allows new buckets but reports them for the PR description', () => {
    const result = evaluate({ lineBudgets: { kernel: 100 } }, { lineBudgets: { kernel: 100, modules: { plan: 30 } } });
    expect(result.ok).toBe(true);
    expect(result.raised).toEqual([]);
    expect(result.added).toEqual([{ key: 'lineBudgets.modules.plan', value: 30 }]);
  });

  it('reads the base from git and accepts a raise with a same-branch ADR', async () => {
    await withTempGitRepo(async root => {
      await writeBaseline(root, { lineBudgets: { kernel: 100 } });
      commitAll(root, 'base');
      git(root, ['checkout', '-q', '-b', 'feature']);
      await writeBaseline(root, { lineBudgets: { kernel: 120 } });
      await writeFile(root, 'docs/adr/0021-test.md', '# ADR\n\nRaise `lineBudgets.kernel` to 120.\n');
      commitAll(root, 'raise with ADR');

      const result = await checkBaselineDirection({ root, baseRef: 'main', env: {} });
      expect(result.ok).toBe(true);
      expect(result.skipped).toBe(false);
      expect(result.covered).toHaveLength(1);
    });
  });

  it('reads the base from git and fails a raise without a same-branch ADR', async () => {
    await withTempGitRepo(async root => {
      await writeBaseline(root, { lineBudgets: { kernel: 100 } });
      commitAll(root, 'base');
      git(root, ['checkout', '-q', '-b', 'feature']);
      await writeBaseline(root, { lineBudgets: { kernel: 120 } });
      commitAll(root, 'raise without ADR');

      const result = await checkBaselineDirection({ root, baseRef: 'main', env: {} });
      expect(result.ok).toBe(false);
      expect(result.skipped).toBe(false);
      expect(result.uncovered[0]).toMatchObject({ key: 'lineBudgets.kernel', from: 100, to: 120 });
    });
  });

  it('skips with a hint when no base ref can be resolved', async () => {
    await withTempGitRepo(async root => {
      await writeBaseline(root, { lineBudgets: { kernel: 100 } });
      commitAll(root, 'only commit');

      const result = await checkBaselineDirection({ root, env: {} });
      expect(result.ok).toBe(true);
      expect(result.skipped).toBe(true);
      expect(result.reason).toContain('origin/main');
    });
  });
});
