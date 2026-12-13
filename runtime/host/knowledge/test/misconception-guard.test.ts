import { readdirSync, readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const root = new URL('../../../../', import.meta.url);
const source = (path: string) => readFileSync(new URL(path, root), 'utf8');

it('MAN-303 只有追加命令能写错因，旧结晶和旧断言只读', () => {
  const files = readdirSync(new URL('modules/', root), { encoding: 'utf8', withFileTypes: true })
    .filter(entry => entry.isDirectory()).flatMap(({ name }) => {
      const prefix = name + '/commands/';
      return readdirSync(new URL('modules/' + prefix, root), { recursive: true, encoding: 'utf8' })
        .filter(path => path.endsWith('.ts')).map(path => prefix + path);
    });
  const writers = [];
  for (const path of files) {
    const body = source('modules/' + path);
    expect(body, path).not.toMatch(/factType:\s*(?:mistakeCrystalType|['"]companion\.mistakeCrystal['"])|publishMistakeCrystal/);
    expect(body, path).not.toMatch(/kind:\s*['"]misconception['"]/);
    if (/factType:\s*(?:misconceptionType|['"]learner\.misconception['"])/.test(body)) writers.push(path);
  }
  expect(writers).toEqual(['learner/commands/append-misconception.ts']);
  for (const path of ['publish-understanding', 'memory/belief-input']) {
    expect(source('modules/companion/commands/' + path + '.ts')).toContain("data.kind === 'misconception'");
  }
});

it('MAN-303 四端共用同一读源，页面不拼装错因', () => {
  for (const file of ['learner-context', 'organizer', 'companion-inventory', 'textbook-sediments', 'context-regions', 'studio-retrieval']) {
    const body = source('runtime/host/knowledge/' + file + '.ts');
    expect(body, file).toContain('readMisconceptions(');
    expect(body, file).not.toMatch(/\bmistakeCrystal\(|readMistakeCrystals\(/);
  }
  expect(source('runtime/host/research/faculty-signals.ts')).toContain('readMisconceptions(');
  expect(source('surfaces/web/src/textbook/ExamMinefieldPanel.tsx')).not.toMatch(/crystalIds|crystalRules/);
  expect(source('surfaces/web/src/today-v2/ExamTaperCard.tsx')).not.toMatch(/buildFallbackPocketItems|new Set|mistakeReason/);
});
