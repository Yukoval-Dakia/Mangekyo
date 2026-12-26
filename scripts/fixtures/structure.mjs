import { expect } from 'vitest';
import { checkStructure } from '../check-structure.mjs';
import { tempRepoFixture } from './temp-repo.mjs';

export const withTempRepo = tempRepoFixture('mangekyo-structure-');
export const check = files => withTempRepo(files, checkStructure);

export async function accepts(files) {
  const report = await check(files);
  expect(report.violations).toEqual([]);
  expect(report.ok).toBe(true);
  return report.stats;
}

export async function rejects(files, ...fragments) {
  const { ok, violations, stats } = await check(files);
  const matches = violations.some(line => fragments.every(fragment => line.includes(fragment)));
  expect(matches, violations.join('\n')).toBe(true);
  expect(ok).toBe(false);
  return stats;
}
