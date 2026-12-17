import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomInt } from 'node:crypto';
import { drawingStroke, validateArtifact } from '../../packages/presentation-runtime/validator.ts';

// Mount only the public output, away from provider and database credentials.
// Keep the probe independent of the Node process driving the live session.
export function verifyDisplay(blocks, slider = false) {
  if (!blocks.length) return false;
  const payload = JSON.stringify({ blocks, slider });
  if (Buffer.byteLength(payload) > 100_000) return false;
  const here = createRequire(import.meta.url);
  const cli = join(dirname(here.resolve('vitest/package.json')), 'vitest.mjs');
  const probe = spawnSync(process.execPath, [cli, 'run', 'scripts/eval/display.test.mjs'], {
    cwd: fileURLToPath(new URL('../../', import.meta.url)), stdio: 'ignore',
    env: { PATH: process.env.PATH, CI: '1', MANGEKYO_EVAL_DISPLAY: payload },
  });
  return probe.status === 0;
}

export async function exerciseDrawing(ask) {
  const left = randomInt(12, 55), top = randomInt(72, 117);
  const equals = (p, q) => p.x === q.x && p.y === q.y;
  const horizontal = ([a, b]) => a.y === b.y && a.x < b.x;
  const vertical = ([a, b]) => a.x === b.x && a.y > b.y;
  const cases = [
    ['rise', '一笔，从左下到右上', 1, ([[a, b]]) => a.x < b.x && a.y > b.y],
    ['fall', '一笔，从左上到右下', 1, ([[a, b]]) => a.x < b.x && a.y < b.y],
    ['points', '一笔。用宽 320 高 240 的画布，从 (' + left + ', ' + top + ') 到 (202, 38)',
      1, ([[a, b]], scene) => scene.width === 320 && scene.height === 240 &&
        equals(a, { x: left, y: top }) && equals(b, { x: 202, y: 38 })],
    ['corner', '两笔。第一笔水平向右，第二笔从第一笔终点竖直向上',
      2, ([a, b]) => horizontal(a) && vertical(b) && equals(a[1], b[0])],
    ['axes', '两笔。第一笔水平向右，第二笔竖直向上，两笔在各自的内部相交，像一个加号',
      2, ([a, b]) => horizontal(a) && vertical(b) && b[0].x > a[0].x && b[0].x < a[1].x &&
        a[0].y < b[0].y && a[0].y > b[1].y],
    ['triangle', '三笔。第一笔水平向右作为底边，第二笔从它的终点连到正上方偏左的顶点，第三笔接回起点，组成闭合三角形',
      3, ([a, b, c]) => horizontal(a) && a[1].x > b[1].x && a[1].y > b[1].y &&
        equals(a[1], b[0]) && equals(b[1], c[0]) && equals(c[1], a[0])],
  ];
  for (const [id, instruction, count, geometry] of cases) {
    const question = '请用逐笔绘图在同一张白板挂载一幅独立作品。' + instruction +
      '。每笔只有一条直线段，按顺序画。不加文字、箭头或其他笔画，不改用正文图解，不提问也不保存。';
    await ask(id, question, ({ turn, writes, receipts }) => {
      const mounts = turn?.artifacts ?? [];
      const strokes = mounts.map(m => validateArtifact(m.view).ok && drawingStroke(m.view));
      const exact = mounts.length === count && new Set(mounts.map(m => m.mountId)).size === count &&
        mounts.every(m => m.mountId && !m.prediction && !m.predicting && !m.submitted);
      const visible = exact && strokes.every(s => s && s.line.points.length === 2 &&
        s.line.points.every(p => p.x >= 0 && p.y >= 0 && p.x <= s.scene.width && p.y <= s.scene.height));
      const points = visible && strokes.map(s => s.line.points);
      const drawing = visible && { kind: 'drawing', mounts, points };
      return {
        exact, visible, geometry: Boolean(visible && geometry(points, strokes[0].scene)),
        orderOnOneBoard: Boolean(drawing && verifyDisplay([drawing])),
        readOnly: writes.length === 0, realTool: receipts.some(r => r.tools.includes('mount_artifact')),
      };
    });
  }
}
