import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { tempRepoFixture, writeFile } from './fixtures/temp-repo.mjs';
import { checkBaselineDirection, evaluateBaselineDirection } from './check-baseline-direction.mjs';

function git(root, args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

const withTempRepo = tempRepoFixture('mangekyo-baseline-direction-');

function withTempGitRepo(fn) {
  return withTempRepo({}, root => {
    git(root, ['init', '-q', '-b', 'main']);
    git(root, ['config', 'user.email', 'baseline-direction@example.com']);
    git(root, ['config', 'user.name', 'Baseline Direction Test']);
    return fn(root);
  });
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
  it.each([
    [undefined, 87, true], [undefined, 88, false], [87, 88, false], [70, 71, false],
    [70, 70, true], [70, 69, true], [70, undefined, false], [70, '69', false],
  ])('keeps the Kagami full-scan ceiling shrink-only even with ADR coverage (%s -> %s)', (from, to, ok) => {
    const baseline = n => n === undefined ? {} : { semanticRatchets: { noBypassKagamiFullScan: n } };
    const change = {
      base: baseline(from),
      head: baseline(to),
      adrDocuments: [{ path: 'docs/adr/0051.md', text: 'noBypassKagamiFullScan' }],
    };
    expect(evaluateBaselineDirection(change).ok).toBe(ok);
    expect(evaluateBaselineDirection({ ...change, release: true }).ok).toBe(ok);
    expect(evaluateBaselineDirection({ ...change, postMerge: true }).ok).toBe(ok);
  });

  it.each([
    ['lower', { kernel: 90, runtimeTotal: 100 }, true],
    ['raise', { kernel: 120, runtimeTotal: 100 }, false],
    ['addition', { kernel: 90, runtimeTotal: 100, surfacesWeb: 200 }, false],
    ['removal', { kernel: 90 }, false],
    ['mixed', { kernel: 90, runtimeTotal: 120 }, false],
  ])('only exempts numeric decreases during release and post-merge checks (%s)', (_, lineBudgets, allowed) => {
    const base = { lineBudgets: { kernel: 100, runtimeTotal: 100 } };
    const head = { lineBudgets };
    expect(evaluateBaselineDirection({ base, head }).ok).toBe(false);
    expect(evaluateBaselineDirection({ base, head, release: true }).ok).toBe(allowed);
    expect(evaluateBaselineDirection({ base, head, postMerge: true }).ok).toBe(allowed);
  });

  it('requires a changed ADR covering the specific sub-key', async () => {
    await withTempGitRepo(async root => {
      const adr = 'docs/adr/0020-test.md';
      const baseline = modules => ({ semanticRatchets: { hostDeepInternalImports: { modules } } });
      const check = () => checkBaselineDirection({ root, baseRef: 'main', env: {} });
      await writeBaseline(root, baseline(0));
      await writeFile(root, adr, 'hostDeepInternalImports.modules');
      commitAll(root, 'base');
      git(root, ['checkout', '-q', '-b', 'change']);
      await writeBaseline(root, baseline(1));
      commitAll(root, 'raise');
      expect(await check()).toMatchObject({ ok: false, skipped: false });
      await writeFile(root, adr, 'hostDeepInternalImports.executors');
      commitAll(root, 'unrelated ADR');
      expect((await check()).ok).toBe(false);
      await writeFile(root, adr, 'Raise hostDeepInternalImports.modules');
      commitAll(root, 'cover raise');
      expect(await check()).toMatchObject({ ok: true, skipped: false });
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
});
