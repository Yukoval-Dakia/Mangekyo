import { execFileSync, spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  bucketMentionTokens,
  checkBaselineDirection,
  diffNumericLeaves,
  evaluateBaselineDirection,
  flattenNumericLeaves,
  resolveBaseCommit,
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
  return git(root, ['rev-parse', 'HEAD']).trim();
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

  it('treats removed buckets like raises: a removal passes only with an ADR', () => {
    const { lowered, removed } = diffNumericLeaves(
      flattenNumericLeaves({ lineBudgets: { kernel: 100, modules: { plan: 60 } } }),
      flattenNumericLeaves({ lineBudgets: { kernel: 90 } }),
    );
    expect(lowered.map(change => `${change.key}:${change.from}->${change.to}`)).toEqual(['lineBudgets.kernel:100->90']);
    expect(removed.map(change => change.key)).toEqual(['lineBudgets.modules.plan']);

    const base = { lineBudgets: { kernel: 100, modules: { plan: 60 } } };
    const head = { lineBudgets: { kernel: 90 } };
    const noAdr = evaluate(base, head);
    expect(noAdr.ok).toBe(false);
    expect(noAdr.uncoveredRemoved.map(change => change.key)).toEqual(['lineBudgets.modules.plan']);

    const withAdr = evaluate(base, head, ['Delete `lineBudgets.modules.plan` and lower `lineBudgets.kernel`.']);
    expect(withAdr.ok).toBe(true);
    expect(withAdr.coveredRemoved).toHaveLength(1);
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

  it('treats new buckets like raises: an added key passes only with an ADR', () => {
    const base = { lineBudgets: { kernel: 100 } };
    const head = { lineBudgets: { kernel: 100, modules: { plan: 30 } } };
    const noAdr = evaluate(base, head);
    expect(noAdr.ok).toBe(false);
    expect(noAdr.uncoveredAdded).toEqual([
      expect.objectContaining({ key: 'lineBudgets.modules.plan', value: 30 }),
    ]);

    const withAdr = evaluate(base, head, ['Add `lineBudgets.modules.plan` at 30 for the new module.']);
    expect(withAdr.ok).toBe(true);
    expect(withAdr.coveredAdded).toEqual([
      expect.objectContaining({ key: 'lineBudgets.modules.plan', value: 30, adr: 'docs/adr/0000-test.md' }),
    ]);
  });

  it('fails when an added key is a looser ceiling than the existing default', () => {
    const result = evaluate({}, { lineBudgets: { modules: { web: 15000 } } });
    expect(result.ok).toBe(false);
    expect(result.uncoveredAdded.map(change => change.key)).toEqual(['lineBudgets.modules.web']);
  });

  it('requires a changed ADR or the explicit release env to lower a baseline', async () => {
    await withTempGitRepo(async root => {
      const adr = 'docs/adr/0020-test.md';
      await writeBaseline(root, { lineBudgets: { kernel: 100 } });
      await writeFile(root, adr, '# ADR\n\nExisting guidance for `lineBudgets.kernel`.\n');
      commitAll(root, 'base with existing ADR');
      git(root, ['checkout', '-q', '-b', 'release/v1']);
      await writeBaseline(root, { lineBudgets: { kernel: 90 } });
      commitAll(root, 'lower without ADR');

      const script = fileURLToPath(new URL('./check-baseline-direction.mjs', import.meta.url));
      const run = release => spawnSync(process.execPath, [script, root, '--base', 'main'], {
        encoding: 'utf8',
        env: { ...process.env, MANGEKYO_RATCHET_RELEASE: release },
      });

      const noExemption = run('');
      expect(noExemption.status).toBe(1);
      expect(noExemption.stderr).toContain('lowered lineBudgets.kernel: 100 -> 90');
      expect(run('true').status).toBe(1);

      const release = run('1');
      expect(release.status).toBe(0);
      expect(release.stdout).toContain('MANGEKYO_RATCHET_RELEASE=1 covers 1 lower(s)');

      await writeFile(root, adr, '# ADR\n\nLower `lineBudgets.kernel` to 90.\n');
      commitAll(root, 'document the lower');
      const covered = run('');
      expect(covered.status).toBe(0);
      expect(covered.stdout).toContain('covered lowered lineBudgets.kernel: 100 -> 90 (docs/adr/0020-test.md)');
    });
  });

  it('exempts only numeric lowerings on the post-merge main push', async () => {
    await withTempGitRepo(async root => {
      await writeBaseline(root, { lineBudgets: { kernel: 100 } });
      commitAll(root, 'base');
      git(root, ['checkout', '-q', '-b', 'release/v1.2.3']);
      await writeBaseline(root, { lineBudgets: { kernel: 90 } });
      commitAll(root, 'merged release: lower kernel');

      const env = { MANGEKYO_RATCHET_RELEASE: '', MANGEKYO_RATCHET_POST_MERGE: '1' };
      const merged = await checkBaselineDirection({ root, baseRef: 'main', env });
      expect(merged.ok).toBe(true);
      expect(merged.skipped).toBe(false);
      expect(merged.exemptLowered).toBe(1);

      const script = fileURLToPath(new URL('./check-baseline-direction.mjs', import.meta.url));
      const cli = spawnSync(process.execPath, [script, root, '--base', 'main'], {
        encoding: 'utf8',
        env: { ...process.env, ...env },
      });
      expect(cli.status).toBe(0);
      expect(cli.stdout).toContain('MANGEKYO_RATCHET_POST_MERGE=1 covers 1 lower(s)');

      // Without the post-merge signal a main push is still held to the PR freeze.
      const frozen = await checkBaselineDirection({ root, baseRef: 'main', env: {} });
      expect(frozen.ok).toBe(false);

      // The post-merge signal never waives a raise.
      await writeBaseline(root, { lineBudgets: { kernel: 120 } });
      commitAll(root, 'merged release: raise kernel');
      const raised = await checkBaselineDirection({ root, baseRef: 'main', env });
      expect(raised.ok).toBe(false);
      expect(raised.uncovered[0]).toMatchObject({ key: 'lineBudgets.kernel', from: 100, to: 120 });
    });
  });

  it('keeps additions, removals and other changes failing on the post-merge main push', () => {
    const base = { lineBudgets: { kernel: 100, runtimeTotal: 100 } };
    const lowered = { lineBudgets: { kernel: 90, runtimeTotal: 100 } };
    expect(evaluateBaselineDirection({ base, head: lowered, postMerge: true }).ok).toBe(true);
    expect(evaluateBaselineDirection({
      base,
      head: { lineBudgets: { kernel: 90, runtimeTotal: 100, modules: { plan: 30 } } },
      postMerge: true,
    }).ok).toBe(false);
    expect(evaluateBaselineDirection({ base, head: { lineBudgets: { kernel: 90 } }, postMerge: true }).ok).toBe(false);
    expect(evaluateBaselineDirection({
      base,
      head: { ...lowered, approvedPackages: { modules: ['plan'] } },
      postMerge: true,
    }).ok).toBe(false);
  });

  it('freezes approved package changes and accepts ADR coverage for the category', () => {
    const base = { approvedPackages: { modules: ['plan', 'content'] } };
    const head = { approvedPackages: { modules: ['plan'] } };

    expect(evaluate(base, head).ok).toBe(false);
    expect(evaluate(base, head, ['Remove content from `approvedPackages.modules`.']).ok).toBe(true);
  });

  it.each(['', '1'])('accepts a raise covered by a same-branch ADR with release env %j', async release => {
    await withTempGitRepo(async root => {
      await writeBaseline(root, { lineBudgets: { kernel: 100 } });
      commitAll(root, 'base');
      git(root, ['checkout', '-q', '-b', 'feature']);
      await writeBaseline(root, { lineBudgets: { kernel: 120 } });
      await writeFile(root, 'docs/adr/0021-test.md', '# ADR\n\nRaise `lineBudgets.kernel` to 120.\n');
      commitAll(root, 'raise with ADR');

      const env = { MANGEKYO_RATCHET_RELEASE: release };
      const result = await checkBaselineDirection({ root, baseRef: 'main', env });
      expect(result.ok).toBe(true);
      expect(result.skipped).toBe(false);
      expect(result.covered).toHaveLength(1);
    });
  });

  it.each(['', '1'])('fails a raise without a same-branch ADR with release env %j', async release => {
    await withTempGitRepo(async root => {
      await writeBaseline(root, { lineBudgets: { kernel: 100 } });
      commitAll(root, 'base');
      git(root, ['checkout', '-q', '-b', 'feature']);
      await writeBaseline(root, { lineBudgets: { kernel: 120 } });
      commitAll(root, 'raise without ADR');

      const env = { MANGEKYO_RATCHET_RELEASE: release };
      const result = await checkBaselineDirection({ root, baseRef: 'main', env });
      expect(result.ok).toBe(false);
      expect(result.skipped).toBe(false);
      expect(result.uncovered[0]).toMatchObject({ key: 'lineBudgets.kernel', from: 100, to: 120 });
    });
  });

  it.each([
    ['addition', { lineBudgets: { kernel: 90, runtimeTotal: 100, surfacesWeb: 200 } }, []],
    ['removal', { lineBudgets: { kernel: 90 } }, []],
    ['package change', { lineBudgets: { kernel: 90, runtimeTotal: 100 }, approvedPackages: { modules: ['plan'] } }, []],
    ['ADR-covered raise alongside an uncovered lower', { lineBudgets: { kernel: 90, runtimeTotal: 120 } }, [
      { path: 'docs/adr/0020-test.md', text: 'Raise `lineBudgets.runtimeTotal`.' },
    ]],
  ])('does not apply the release exemption to a diff with %s', (_label, head, adrDocuments) => {
    const base = { lineBudgets: { kernel: 100, runtimeTotal: 100 } };
    const result = evaluateBaselineDirection({ base, head, adrDocuments, release: true });
    expect(result.ok).toBe(false);
  });

  it('rejects a formatting-only diff even in release mode', async () => {
    await withTempGitRepo(async root => {
      const baseline = { lineBudgets: { kernel: 100 } };
      await writeBaseline(root, baseline);
      commitAll(root, 'base');
      git(root, ['checkout', '-q', '-b', 'release/v1']);
      await writeFile(root, 'scripts/ratchet-baselines.json', JSON.stringify(baseline));
      commitAll(root, 'reformat');

      const result = await checkBaselineDirection({ root, baseRef: 'main', env: { MANGEKYO_RATCHET_RELEASE: '1' } });
      expect(result.ok).toBe(false);
      expect(result.violations[0]).toContain('formatting-only change');
    });
  });

  it('reads the base from git and requires a same-branch ADR for added buckets', async () => {
    await withTempGitRepo(async root => {
      await writeBaseline(root, { lineBudgets: { kernel: 100 } });
      commitAll(root, 'base');
      git(root, ['checkout', '-q', '-b', 'feature']);
      await writeBaseline(root, { lineBudgets: { kernel: 100, modules: { plan: 30 } } });
      commitAll(root, 'added bucket without ADR');

      const failed = await checkBaselineDirection({ root, baseRef: 'main', env: {} });
      expect(failed.ok).toBe(false);
      expect(failed.uncoveredAdded[0]).toMatchObject({ key: 'lineBudgets.modules.plan', value: 30 });

      await writeFile(root, 'docs/adr/0022-test.md', '# ADR\n\nAdd `lineBudgets.modules.plan` at 30.\n');
      commitAll(root, 'add ADR');
      const passed = await checkBaselineDirection({ root, baseRef: 'main', env: {} });
      expect(passed.ok).toBe(true);
      expect(passed.coveredAdded).toHaveLength(1);
    });
  });

  it('reads the base from git and requires a same-branch ADR for removed buckets', async () => {
    await withTempGitRepo(async root => {
      await writeBaseline(root, { lineBudgets: { kernel: 100, modules: { plan: 30 } } });
      commitAll(root, 'base');
      git(root, ['checkout', '-q', '-b', 'feature']);
      await writeBaseline(root, { lineBudgets: { kernel: 100 } });
      await writeFile(root, 'docs/adr/0023-test.md', '# ADR\n\nDelete `lineBudgets.modules.plan`.\n');
      commitAll(root, 'remove bucket with ADR');

      const result = await checkBaselineDirection({ root, baseRef: 'main', env: {} });
      expect(result.ok).toBe(true);
      expect(result.skipped).toBe(false);
      expect(result.coveredRemoved).toHaveLength(1);
    });
  });

  it('uses GITHUB_EVENT_BEFORE as the push base instead of origin/main', async () => {
    await withTempGitRepo(async root => {
      await writeBaseline(root, { lineBudgets: { kernel: 100 } });
      commitAll(root, 'base');
      const before = git(root, ['rev-parse', 'HEAD']).trim();
      await writeBaseline(root, { lineBudgets: { kernel: 120 } });
      commitAll(root, 'direct push raise');
      // A direct push to main updates origin/main to HEAD; the old fallback saw an empty diff.
      git(root, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);

      const result = await checkBaselineDirection({ root, env: { GITHUB_EVENT_BEFORE: before } });
      expect(result.ok).toBe(false);
      expect(result.base).toBe(before);
      expect(result.baseSource).toBe('GITHUB_EVENT_BEFORE');
      expect(result.uncovered[0]).toMatchObject({ key: 'lineBudgets.kernel', from: 100, to: 120 });
    });
  });

  it('keeps GITHUB_BASE_REF as the pull request base even when event.before is present', async () => {
    await withTempGitRepo(async root => {
      await writeBaseline(root, { lineBudgets: { kernel: 100 } });
      commitAll(root, 'base');
      const base = git(root, ['rev-parse', 'HEAD']).trim();
      git(root, ['update-ref', 'refs/remotes/origin/main', base]);
      await writeBaseline(root, { lineBudgets: { kernel: 90 } });
      commitAll(root, 'feature lower');
      const eventBefore = git(root, ['rev-parse', 'HEAD']).trim();
      await writeBaseline(root, { lineBudgets: { kernel: 120 } });
      commitAll(root, 'feature raise');

      const result = await checkBaselineDirection({
        root,
        env: { GITHUB_BASE_REF: 'main', GITHUB_EVENT_BEFORE: eventBefore },
      });
      expect(result.base).toBe(base);
      expect(result.baseSource).toBe('GITHUB_BASE_REF');
      expect(result.uncovered[0]).toMatchObject({ key: 'lineBudgets.kernel', from: 100, to: 120 });
    });
  });

  it('MAN-205 fails closed when a push declares a base that cannot be read', async () => {
    await withTempGitRepo(async root => {
      await writeBaseline(root, { lineBudgets: { kernel: 100 } });
      commitAll(root, 'only commit');
      const env = { GITHUB_ACTIONS: 'true', GITHUB_EVENT_BEFORE: 'a'.repeat(40) };
      expect(await checkBaselineDirection({ root, env })).toMatchObject({ ok: false, skipped: false });
    });
  });

  it('skips in GitHub Actions when the event has no before commit', async () => {
    await withTempGitRepo(async root => {
      await writeBaseline(root, { lineBudgets: { kernel: 100 } });
      commitAll(root, 'only commit');
      git(root, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);

      const result = await checkBaselineDirection({ root, env: { GITHUB_ACTIONS: 'true' } });
      expect(result.ok).toBe(true);
      expect(result.skipped).toBe(true);
      expect(result.reason).toContain('event.before');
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

  it('resolves event.before for pushes and treats an all-zero before as unusable', async () => {
    await withTempGitRepo(async root => {
      await writeBaseline(root, { lineBudgets: { kernel: 100 } });
      commitAll(root, 'base');
      const before = git(root, ['rev-parse', 'HEAD']).trim();
      await writeBaseline(root, { lineBudgets: { kernel: 101 } });
      commitAll(root, 'next');

      const push = resolveBaseCommit(root, { env: { GITHUB_EVENT_BEFORE: before } });
      expect(push).toMatchObject({ ok: true, commit: before, source: 'GITHUB_EVENT_BEFORE' });

      const zero = resolveBaseCommit(root, { env: { GITHUB_ACTIONS: 'true', GITHUB_EVENT_BEFORE: '0'.repeat(40) } });
      expect(zero.ok).toBe(false);
      expect(zero.explicit).toBe(false);
    });
  });

  it('prints an explicit skip marker instead of OK when no base ref exists', async () => {
    await withTempGitRepo(async root => {
      await writeBaseline(root, { lineBudgets: { kernel: 100 } });
      commitAll(root, 'only commit');
      const script = fileURLToPath(new URL('./check-baseline-direction.mjs', import.meta.url));
      const result = spawnSync(process.execPath, [script, root], {
        encoding: 'utf8',
        env: { PATH: process.env.PATH, HOME: process.env.HOME },
      });
      expect(result.status).toBe(0);
      expect(result.stderr).toContain('::warning::');
      expect(result.stderr).toContain('SKIPPED (GATE NOT ENFORCED)');
      expect(result.stdout).not.toContain('check-baseline-direction: OK');
    });
  });
});
