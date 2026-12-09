#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const BASELINE_REL_PATH = 'scripts/ratchet-baselines.json';
export const ADR_DIR = 'docs/adr';

const ADR_FILE_PATTERN = /^docs\/adr\/[^/]+\.md$/;

const BASE_ENV_KEYS = ['MANGEKYO_BASELINE_BASE_REF', 'BASELINE_BASE_REF'];

function git(root, args) {
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function tryGit(root, args) {
  try {
    return { ok: true, output: git(root, args) };
  } catch (error) {
    return { ok: false, output: '', error };
  }
}

export function flattenNumericLeaves(value, prefix = '', leaves = new Map()) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    leaves.set(prefix, value);
    return leaves;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      flattenNumericLeaves(item, prefix ? `${prefix}[${index}]` : `[${index}]`, leaves);
    });
    return leaves;
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      flattenNumericLeaves(child, prefix ? `${prefix}.${key}` : key, leaves);
    }
  }
  return leaves;
}

export function diffNumericLeaves(baseLeaves, headLeaves) {
  const raised = [];
  const lowered = [];
  const added = [];
  const removed = [];
  for (const [key, value] of headLeaves) {
    if (!baseLeaves.has(key)) {
      added.push({ key, value });
      continue;
    }
    const previous = baseLeaves.get(key);
    if (value > previous) raised.push({ key, from: previous, to: value });
    else if (value < previous) lowered.push({ key, from: previous, to: value });
  }
  for (const [key, value] of baseLeaves) {
    if (!headLeaves.has(key)) removed.push({ key, value });
  }
  return { raised, lowered, added, removed };
}

// A raise may cite the full dotted path, the path below its top-level section,
// or the deepest bucket/sub-key name. The check is intentionally a friction gate,
// not a hard security boundary.
export function bucketMentionTokens(key) {
  const tokens = new Set([key]);
  const segments = key.split('.');
  if (segments.length > 2) tokens.add(segments.slice(1).join('.'));
  if (segments.length > 1) tokens.add(segments[segments.length - 1]);
  return [...tokens];
}

export function evaluateBaselineDirection({ base, head, adrDocuments = [] }) {
  const diff = diffNumericLeaves(flattenNumericLeaves(base ?? {}), flattenNumericLeaves(head ?? {}));
  const covered = [];
  const uncovered = [];
  for (const raise of diff.raised) {
    const tokens = bucketMentionTokens(raise.key);
    const adr = adrDocuments.find(document => tokens.some(token => document.text.includes(token)));
    if (adr) covered.push({ ...raise, adr: adr.path });
    else uncovered.push({ ...raise, tokens });
  }
  return { ok: uncovered.length === 0, ...diff, covered, uncovered };
}

export function resolveBaseCommit(root, { baseRef, env = process.env } = {}) {
  const envRef = BASE_ENV_KEYS.map(key => env[key]).find(Boolean);
  const githubRef = env.GITHUB_BASE_REF ? `origin/${env.GITHUB_BASE_REF}` : null;
  const explicitRef = baseRef || envRef || githubRef;
  const candidates = explicitRef ? [{ ref: explicitRef, explicit: true }] : [{ ref: 'origin/main', explicit: false }];
  const attempts = [];
  for (const candidate of candidates) {
    if (!tryGit(root, ['rev-parse', '--verify', '--quiet', `${candidate.ref}^{commit}`]).ok) {
      attempts.push(`${candidate.ref} (not found)`);
      continue;
    }
    const mergeBase = tryGit(root, ['merge-base', 'HEAD', candidate.ref]);
    if (!mergeBase.ok) {
      attempts.push(`${candidate.ref} (no merge-base with HEAD)`);
      continue;
    }
    return {
      ok: true,
      commit: mergeBase.output.trim(),
      ref: candidate.ref,
      explicit: candidate.explicit,
    };
  }
  return {
    ok: false,
    explicit: Boolean(explicitRef),
    reason: `no usable base ref (tried: ${attempts.join(', ')})`,
  };
}

function parseBaseline(text, label) {
  try {
    return { ok: true, data: JSON.parse(text) };
  } catch (error) {
    return { ok: false, failure: `${label} is not valid JSON: ${error.message}` };
  }
}

function changedAdrDocuments(root, baseCommit, headRef) {
  const diff = tryGit(root, ['diff', '--name-only', '--diff-filter=AM', `${baseCommit}...${headRef}`, '--', ADR_DIR]);
  if (!diff.ok) return { ok: false, failure: `cannot diff ${ADR_DIR} between ${baseCommit} and ${headRef}` };
  const documents = [];
  for (const relPath of diff.output
    .split('\n')
    .map(line => line.trim())
    .filter(relPath => ADR_FILE_PATTERN.test(relPath))) {
    const shown = tryGit(root, ['show', `${headRef}:${relPath}`]);
    if (shown.ok) documents.push({ path: relPath, text: shown.output });
  }
  return { ok: true, documents };
}

export async function checkBaselineDirection({ root = process.cwd(), baseRef, headRef = 'HEAD', env = process.env } = {}) {
  const resolved = resolveBaseCommit(root, { baseRef, env });
  if (!resolved.ok) {
    if (resolved.explicit) {
      return { ok: false, skipped: false, violations: [resolved.reason] };
    }
    return {
      ok: true,
      skipped: true,
      reason: `${resolved.reason}; local run without a base ref skips the direction check`,
    };
  }

  const baseShown = tryGit(root, ['show', `${resolved.commit}:${BASELINE_REL_PATH}`]);
  const headShown = tryGit(root, ['show', `${headRef}:${BASELINE_REL_PATH}`]);
  if (!headShown.ok) {
    return {
      ok: false,
      skipped: false,
      base: resolved.commit,
      violations: [`missing ${BASELINE_REL_PATH} at ${headRef}`],
    };
  }

  const baseParse = baseShown.ok ? parseBaseline(baseShown.output, `base ${BASELINE_REL_PATH}`) : { ok: true, data: {} };
  const headParse = parseBaseline(headShown.output, `head ${BASELINE_REL_PATH}`);
  if (!baseParse.ok || !headParse.ok) {
    return {
      ok: false,
      skipped: false,
      base: resolved.commit,
      violations: [baseParse.failure, headParse.failure].filter(Boolean),
    };
  }

  const adr = changedAdrDocuments(root, resolved.commit, headRef);
  if (!adr.ok) {
    return { ok: false, skipped: false, base: resolved.commit, violations: [adr.failure] };
  }

  const result = evaluateBaselineDirection({
    base: baseParse.data,
    head: headParse.data,
    adrDocuments: adr.documents,
  });
  return {
    ...result,
    skipped: false,
    base: resolved.commit,
    baseRef: resolved.ref,
    headRef,
    baseMissing: !baseShown.ok,
  };
}

function parseArgs(args) {
  const options = { root: undefined, baseRef: undefined };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--base' || arg === '--base-ref') {
      options.baseRef = args[index + 1];
      index += 1;
      continue;
    }
    if (!arg.startsWith('--') && options.root === undefined) options.root = arg;
  }
  return options;
}

function printFailure(result) {
  console.error('check-baseline-direction: FAIL');
  for (const violation of result.violations ?? []) console.error(`  ${violation}`);
  for (const raise of result.uncovered ?? []) {
    console.error(
      `  ${raise.key}: ${raise.from} -> ${raise.to} requires a new or modified docs/adr/*.md ` +
        `mentioning one of: ${raise.tokens.join(', ')}`,
    );
  }
}

function printSuccess(result) {
  const added = result.added ?? [];
  console.log(
    `check-baseline-direction: OK (base ${result.base ?? 'n/a'}; ` +
      `${result.raised.length} raise(s) covered by ADR, ${result.lowered.length} lower, ` +
      `${result.removed.length} removed, ${added.length} added)`,
  );
  for (const raise of result.covered) console.log(`  covered ${raise.key}: ${raise.from} -> ${raise.to} (${raise.adr})`);
  if (added.length > 0) {
    console.log('  added buckets are allowed but must be explained in the PR description:');
    for (const bucket of added) console.log(`    ${bucket.key}: ${bucket.value}`);
  }
}

async function main() {
  const args = process.argv.slice(2);
  const options = parseArgs(args);
  if ((args.includes('--base') || args.includes('--base-ref')) && !options.baseRef) {
    console.error('check-baseline-direction: --base requires a git ref or commit');
    process.exit(2);
  }
  const root = options.root ? path.resolve(options.root) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

  const result = await checkBaselineDirection({ root, baseRef: options.baseRef });
  if (result.skipped) {
    console.log(`check-baseline-direction: SKIP (${result.reason})`);
    process.exit(0);
  }
  if (!result.ok) {
    printFailure(result);
    process.exit(1);
  }
  printSuccess(result);
  process.exit(0);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch(error => {
    console.error(error);
    process.exit(2);
  });
}
