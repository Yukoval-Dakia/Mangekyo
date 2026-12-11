import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = relative => readFile(path.join(root, relative), 'utf8');

// ADR-0020 §5.1 fixes the order: every Anti-Goodhart Gate v2 check first, the single
// ratchet:down tightening last, so a failing gate exits before baselines are rewritten.
const RELEASE_PREPARE =
  'pnpm check:contracts && pnpm build:kernel && pnpm typecheck && pnpm check:structure && ' +
  'pnpm check:architecture-map && pnpm check:test-budget && pnpm test:boundary && pnpm test && pnpm ratchet:down';

describe('release:prepare', () => {
  it('runs the full gate before the single ratchet:down tightening', async () => {
    const { scripts } = JSON.parse(await read('package.json'));
    expect(scripts['release:prepare']).toBe(RELEASE_PREPARE);
    expect(scripts['ratchet:down']).toBe('node scripts/check-structure.mjs --update-ratchet --release');
  });

  it('keeps baseline tightening reachable only through release:prepare', async () => {
    const { scripts } = JSON.parse(await read('package.json'));
    const callers = Object.entries(scripts)
      .filter(([name, command]) => name !== 'release:prepare' && command.includes('ratchet:down'))
      .map(([name]) => name);
    expect(callers).toEqual([]);
    const update = Object.entries(scripts)
      .filter(([, command]) => command.includes('--update-ratchet'))
      .map(([name]) => name);
    expect(update).toEqual(['ratchet:down']);
  });

  it('exempts only release-branch PRs and post-merge main pushes from the baseline freeze', async () => {
    const lines = (await read('.github/workflows/ci.yml')).split('\n');
    expect(lines.filter(line => line.includes('MANGEKYO_RATCHET_RELEASE'))).toHaveLength(1);
    expect(lines.filter(line => line.includes('MANGEKYO_RATCHET_POST_MERGE'))).toHaveLength(1);
    const start = lines.findIndex(line => line.trim() === '- name: Check baseline direction');
    expect(start).toBeGreaterThan(-1);
    const step = [];
    for (const line of lines.slice(start)) {
      if (step.length > 0 && /^ {6}- /.test(line)) break;
      step.push(line);
    }
    const block = step.join('\n');
    expect(block).toContain('MANGEKYO_RATCHET_RELEASE:');
    expect(block).toContain("github.event_name == 'pull_request'");
    expect(block).toContain("startsWith(github.head_ref, 'release/')");
    // The post-merge signal is push-only and main-only; it never runs on a pull request.
    expect(block).toContain('MANGEKYO_RATCHET_POST_MERGE:');
    expect(block).toContain("github.event_name == 'push'");
    expect(block).toContain("github.ref == 'refs/heads/main'");
    expect(block.match(/'1' \|\| ''/g)).toHaveLength(2);
    expect(block).toContain('run: pnpm check:baseline-direction');
  });

  it('never runs release:prepare from pull request CI', async () => {
    const runs = (await read('.github/workflows/ci.yml'))
      .split('\n')
      .filter(line => line.trim().startsWith('run:'));
    expect(runs.some(line => line.includes('release:prepare'))).toBe(false);
  });
});
