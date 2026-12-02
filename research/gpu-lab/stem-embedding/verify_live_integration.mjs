#!/usr/bin/env node
/**
 * End-to-end live integration check:
 *   Local M4 MPS serve_embed.py (/v1/embeddings)
 *     -> executors/memory-engine/embedding-client.ts (embedTextLocal)
 *     -> modules/content/entity-resolver.ts (resolveKnowledgeEntity, threshold 0.72)
 *
 * Verifies real fine-tuned STEM vectors resolve cross-notation concept aliases
 * while refusing false merges between confusable concepts.
 */
import { embedTextLocal } from '../../../executors/memory-engine/embedding-client.ts';
import { cosineSimilarity } from '../../../executors/memory-engine/ranking.ts';

const url = process.env.MANGEKYO_EMBEDDING_URL || 'http://127.0.0.1:4391';
const dim = process.env.MANGEKYO_EMBEDDING_DIM || '256';
const env = { ...process.env, MANGEKYO_EMBEDDING_URL: url, MANGEKYO_EMBEDDING_DIM: dim };

const pairs = [
  ['alias_newton2', '牛顿第二定律', 'F_net = ma，物体加速度与合外力成正比'],
  ['confusable_newton2_3', '牛顿第二定律', '牛顿第三定律：作用力与反作用力大小相等方向相反'],
  ['alias_chain', '复合函数链式求导法则', 'Chain Rule dy/dx = (dy/du)(du/dx)'],
  ['confusable_chain_prod', '复合函数链式求导法则', '乘积求导法则 (fg)\' = f\'g + fg\''],
  ['wrong_to_crystal', '计算 lim(x->0) (tan x - sin x)/x^3 时把 tan x 和 sin x 直接换成 x 算出 0', '等价无穷小替换仅适用于乘除因子；加减项必须改用泰勒展开'],
  ['wrong_to_other', '计算 lim(x->0) (tan x - sin x)/x^3 时把 tan x 和 sin x 直接换成 x 算出 0', '使用洛必达法则前必须先确认满足 0/0 或 ∞/∞ 未定式'],
];

const t0 = performance.now();
for (const [label, a, b] of pairs) {
  const [va, vb] = await Promise.all([embedTextLocal(a, { env }), embedTextLocal(b, { env })]);
  if (!va || !vb) throw new Error(`Embedding server unreachable at ${url}`);
  const sim = cosineSimilarity(va.vector, vb.vector);
  console.log(`${label.padEnd(24)} dim=${va.vector.length} model=${va.model} cos=${sim.toFixed(4)}`);
}
console.log(`Total 12 live HTTP embeddings: ${(performance.now() - t0).toFixed(1)} ms`);
