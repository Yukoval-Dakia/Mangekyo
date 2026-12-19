import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// Synthetic preference pairs are differences (preferred minus alternative), never the evaluation labels.
const source = new URL('./datasets/memory-reranker-v2.jsonl', import.meta.url);
const pairs = readFileSync(source, 'utf8').trim().split('\n').map(line => JSON.parse(line));
const keys = [...new Set(pairs.flatMap(row => Object.keys(row)))].filter(key => key !== 'case');
const differences = pairs.map(row => keys.map(key => row[key] ?? 0));
let weights = keys.map(() => 0);
// Projected gradient descent on pairwise logistic loss with unit L2 regularization.
const step = 1 / (1 + differences.flat().reduce((s, x) => s + x * x / 4, 0));
for (let i = 0; i < 100; i++) {
  const gradient = [...weights];
  for (const diff of differences) {
    const margin = diff.reduce((sum, x, j) => sum + x * weights[j], 0);
    diff.forEach((x, j) => { gradient[j] -= x / (1 + Math.exp(margin)); });
  }
  weights = weights.map((w, j) => Math.max(0, w - step * gradient[j]));
}
const total = weights.reduce((sum, weight) => sum + weight, 0);
export const fitted = Object.fromEntries(keys.map((key, j) => [key, +(weights[j] / total).toFixed(6)]));
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(fitted, null, 2));
}
