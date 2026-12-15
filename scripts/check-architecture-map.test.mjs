import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { tempRepoFixture } from './fixtures/temp-repo.mjs';
import { checkArchitectureMap, expandBraceAlternatives, extractAuthorityPaths } from './check-architecture-map.mjs';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const scriptPath = fileURLToPath(new URL('./check-architecture-map.mjs', import.meta.url));

const MAP_DOC = `# Architecture

## 5. 九大平台能力与复用地图（示例）

> 示例说明。

| 平台层 | 唯一权威入口 | 核心能力（直接复用） | 严禁重复造 |
| :--- | :--- | :--- | :--- |
| 1 | \`modules/demo/views/{a,b}.ts\`, \`modules/demo/views/c.ts\`, \`./settings\`, \`/sandbox/demo\` | \`a/b\` | 无 |
| **2. 示例** | \`modules/demo/config/*.json\` | 通配符 | 无 |

## 6. 下一节

| 平台层 | 唯一权威入口 |
| --- | --- |
| 不该扫到 | \`modules/demo/missing-outside-section.ts\` |
`;

const withTempRepo = tempRepoFixture('mangekyo-architecture-map-');

const completeFixture = {
  'docs/ARCHITECTURE.md': MAP_DOC,
  'modules/demo/views/a.ts': 'export const a = 1;\n',
  'modules/demo/views/b.ts': 'export const b = 2;\n',
  'modules/demo/views/c.ts': 'export const c = 3;\n',
  'modules/demo/config/example.json': '{}\n',
};

describe('check-architecture-map', () => {
  it('expands brace alternatives recursively, including slash-separated entries', () => {
    expect(expandBraceAlternatives('modules/{demo/views/{a,b},facts/c}.ts')).toEqual([
      'modules/demo/views/a.ts',
      'modules/demo/views/b.ts',
      'modules/facts/c.ts',
    ]);
  });

  it('extracts only repository paths from the 唯一权威入口 column of §5', () => {
    expect(extractAuthorityPaths(MAP_DOC)).toEqual([
      'modules/demo/views/a.ts',
      'modules/demo/views/b.ts',
      'modules/demo/views/c.ts',
      'modules/demo/config/*.json',
    ]);
  });

  it('fails with a non-zero exit code when a temporary fixture is missing a path', async () => {
    const incompleteFixture = { ...completeFixture };
    delete incompleteFixture['modules/demo/views/b.ts'];
    await withTempRepo(
      incompleteFixture,
      root => {
        const result = checkArchitectureMap(root);
        expect(result.ok).toBe(false);
        expect(result.checked).toBe(4);
        expect(result.missing).toEqual(['modules/demo/views/b.ts']);

        const cli = spawnSync(process.execPath, [scriptPath, root], { encoding: 'utf8' });
        expect(cli.status).toBe(1);
        expect(cli.stderr).toContain('check-architecture-map: FAIL');
        expect(cli.stderr).toContain('modules/demo/views/b.ts');
      },
    );
  });

  it('passes on a complete temporary fixture and on the real repository map', async () => {
    await withTempRepo(completeFixture, root => {
      const result = checkArchitectureMap(root);
      expect(result).toMatchObject({ ok: true, checked: 4, missing: [] });
    });

    const real = checkArchitectureMap(repoRoot);
    expect(real).toMatchObject({ ok: true, missing: [] });
    expect(real.checked).toBeGreaterThan(0);
  });
});
