#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

export const BASELINE_REL_PATH = 'scripts/ratchet-baselines.json';
export const ADR_DIR = 'docs/adr';

const ADR_FILE_PATTERN = /^docs\/adr\/[^/]+\.md$/;

const BASE_ENV_KEYS = ['MANGEKYO_BASELINE_BASE_REF', 'BASELINE_BASE_REF'];
const ZERO_COMMIT_PATTERN = /^0+$/;

function isUsableEventBefore(value) {
  return typeof value === 'string' && value.trim() !== '' && !ZERO_COMMIT_PATTERN.test(value.trim());
}

function isGitHubActions(env) {
  return env.GITHUB_ACTIONS === 'true';
}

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

function flattenLeaves(value, prefix = '', leaves = new Map()) {
  if (Array.isArray(value) && value.length > 0) {
    value.forEach((item, index) => flattenLeaves(item, `${prefix}[${index}]`, leaves));
  } else if (value !== null && typeof value === 'object' && Object.keys(value).length > 0) {
    for (const [key, child] of Object.entries(value)) {
      flattenLeaves(child, prefix ? `${prefix}.${key}` : key, leaves);
    }
  } else if (prefix !== '' || typeof value === 'number') {
    leaves.set(prefix, value);
  }
  return leaves;
}

function numericLeaves(leaves) {
  return new Map([...leaves].filter(([, value]) => typeof value === 'number' && Number.isFinite(value)));
}

export function flattenNumericLeaves(value) {
  return numericLeaves(flattenLeaves(value));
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

// ADR coverage may cite the full dotted path, the path below its top-level
// section, or the deepest bucket/sub-key name.
export function bucketMentionTokens(key) {
  const tokens = new Set([key]);
  const bucket = key.replace(/\[\d+\]/g, '');
  tokens.add(bucket);
  const segments = bucket.split('.');
  if (segments.length > 2) tokens.add(segments.slice(1).join('.'));
  if (segments.length > 1) tokens.add(segments[segments.length - 1]);
  return [...tokens];
}

function matchAdrFor(entry, adrDocuments) {
  const tokens = bucketMentionTokens(entry.key);
  const adr = adrDocuments.find(document => tokens.some(token => document.text.includes(token)));
  return adr ? { ...entry, adr: adr.path } : { ...entry, tokens };
}

function evaluateEntries(entries, adrDocuments) {
  const covered = [];
  const uncovered = [];
  for (const entry of entries) {
    const match = matchAdrFor(entry, adrDocuments);
    if (match.adr) covered.push(match);
    else uncovered.push(match);
  }
  return { covered, uncovered };
}

// ADR-0051 fixes the initial ceiling. Once present it cannot be removed and reintroduced at 87.
export function kagamiCeilingViolations(head, base) {
  const previous = base?.semanticRatchets?.noBypassKagamiFullScan;
  const next = head?.semanticRatchets?.noBypassKagamiFullScan;
  if (previous === undefined && next === undefined) return [];
  const limit = Math.min(87, previous ?? 87);
  if (Number.isSafeInteger(next) && next >= 0 && next <= limit) return [];
  return [`semanticRatchets.noBypassKagamiFullScan must be an integer in [0, ${limit}] (ADR-0051), got ${next}`];
}

export function evaluateBaselineDirection({ base, head, adrDocuments = [], release = false, postMerge = false }) {
  const baseLeaves = flattenLeaves(base ?? {});
  const headLeaves = flattenLeaves(head ?? {});
  const baseNumeric = numericLeaves(baseLeaves);
  const headNumeric = numericLeaves(headLeaves);
  const diff = diffNumericLeaves(baseNumeric, headNumeric);

  const otherChanges = [];
  for (const key of new Set([...baseLeaves.keys(), ...headLeaves.keys()])) {
    if (baseNumeric.has(key) || headNumeric.has(key)) continue;
    if (!isDeepStrictEqual(baseLeaves.get(key), headLeaves.get(key))) otherChanges.push({ key });
  }

  const raised = evaluateEntries(diff.raised, adrDocuments);
  const lowered = evaluateEntries(diff.lowered, adrDocuments);
  const added = evaluateEntries(diff.added, adrDocuments);
  const removed = evaluateEntries(diff.removed, adrDocuments);
  const other = evaluateEntries(otherChanges, adrDocuments);
  const uncoveredCount = [raised, lowered, added, removed, other]
    .reduce((count, group) => count + group.uncovered.length, 0);
  // Release prep and the post-merge push of that release PR may only waive
  // numeric lowerings. A raise, addition, removal or any other change still
  // needs its own ADR coverage, so neither signal can loosen the gate.
  const exemptPureLowering = release || postMerge;
  const releaseOnlyLowered = exemptPureLowering && [diff.raised, diff.added, diff.removed, otherChanges]
    .every(entries => entries.length === 0);
  const exemptLowered = releaseOnlyLowered ? lowered.uncovered.length : 0;
  const violations = kagamiCeilingViolations(head, base);
  return {
    ok: !violations.length && uncoveredCount === exemptLowered,
    violations,
    ...diff,
    covered: raised.covered,
    uncovered: raised.uncovered,
    coveredLowered: lowered.covered,
    uncoveredLowered: lowered.uncovered,
    coveredAdded: added.covered,
    uncoveredAdded: added.uncovered,
    coveredRemoved: removed.covered,
    uncoveredRemoved: removed.uncovered,
    coveredOther: other.covered,
    uncoveredOther: other.uncovered,
    exemptLowered,
    exemption: exemptLowered > 0
      ? (release ? 'MANGEKYO_RATCHET_RELEASE=1' : 'MANGEKYO_RATCHET_POST_MERGE=1')
      : null,
  };
}

function resolveCandidate(root, ref) {
  if (!tryGit(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).ok) {
    return { ok: false, attempt: `${ref} (not found)` };
  }
  const mergeBase = tryGit(root, ['merge-base', 'HEAD', ref]);
  if (!mergeBase.ok || mergeBase.output.trim() === '') {
    return { ok: false, attempt: `${ref} (no merge-base with HEAD)` };
  }
  return { ok: true, commit: mergeBase.output.trim() };
}

export function resolveBaseCommit(root, { baseRef, env = process.env } = {}) {
  const envRef = BASE_ENV_KEYS.map(key => env[key]).find(Boolean);
  const explicitRef = baseRef || envRef;
  if (explicitRef) {
    const resolved = resolveCandidate(root, explicitRef);
    if (!resolved.ok) {
      return { ok: false, explicit: true, reason: `no usable base ref (tried: ${resolved.attempt})` };
    }
    return { ok: true, commit: resolved.commit, ref: explicitRef, source: 'explicit', explicit: true };
  }

  // Pull requests must use the target branch recorded by GitHub.
  if (env.GITHUB_BASE_REF) {
    const ref = `origin/${env.GITHUB_BASE_REF}`;
    const resolved = resolveCandidate(root, ref);
    if (!resolved.ok) {
      return { ok: false, explicit: true, reason: `no usable base ref (tried: ${resolved.attempt})` };
    }
    return { ok: true, commit: resolved.commit, ref, source: 'GITHUB_BASE_REF', explicit: false };
  }

  // Pushes must compare against event.before. Falling back to origin/main on a
  // push to main would compare HEAD with itself and silently produce an empty diff.
  const eventBefore = typeof env.GITHUB_EVENT_BEFORE === 'string' ? env.GITHUB_EVENT_BEFORE.trim() : '';
  if (isUsableEventBefore(eventBefore)) {
    const resolved = resolveCandidate(root, eventBefore);
    if (resolved.ok) {
      return { ok: true, commit: resolved.commit, ref: eventBefore, source: 'GITHUB_EVENT_BEFORE', explicit: false };
    }
    if (isGitHubActions(env)) {
      return { ok: false, explicit: true, reason: `no usable push base: ${resolved.attempt}` };
    }
  } else if (isGitHubActions(env)) {
    // Schedule/workflow_dispatch and new-branch pushes have no event.before.
    return { ok: false, explicit: false, reason: 'no event.before base for this GitHub event' };
  }

  // Local development without a usable GitHub base still compares against main.
  const fallback = resolveCandidate(root, 'origin/main');
  if (fallback.ok) {
    return { ok: true, commit: fallback.commit, ref: 'origin/main', source: 'origin/main', explicit: false };
  }
  const attempts = [eventBefore ? `${eventBefore} (unusable)` : null, fallback.attempt].filter(Boolean);
  return {
    ok: false,
    explicit: false,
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
      reason: `${resolved.reason}; baseline direction gate was NOT enforced`,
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

  if (baseShown.ok && baseShown.output !== headShown.output && isDeepStrictEqual(baseParse.data, headParse.data)) {
    return {
      ok: false,
      skipped: false,
      base: resolved.commit,
      violations: [`formatting-only change to ${BASELINE_REL_PATH} has no bucket for ADR coverage`],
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
    release: env.MANGEKYO_RATCHET_RELEASE === '1',
    postMerge: env.MANGEKYO_RATCHET_POST_MERGE === '1',
  });
  return {
    ...result,
    skipped: false,
    base: resolved.commit,
    baseRef: resolved.ref,
    baseSource: resolved.source,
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
  for (const lower of result.uncoveredLowered ?? []) {
    console.error(
      `  lowered ${lower.key}: ${lower.from} -> ${lower.to} requires a new or modified docs/adr/*.md ` +
        `mentioning one of: ${lower.tokens.join(', ')}`,
    );
  }
  for (const addition of result.uncoveredAdded ?? []) {
    console.error(
      `  added ${addition.key}: ${addition.value} requires a new or modified docs/adr/*.md ` +
        `mentioning one of: ${addition.tokens.join(', ')}`,
    );
  }
  for (const removal of result.uncoveredRemoved ?? []) {
    console.error(
      `  removed ${removal.key}: was ${removal.value} and requires a new or modified docs/adr/*.md ` +
        `mentioning one of: ${removal.tokens.join(', ')}`,
    );
  }
  for (const change of result.uncoveredOther ?? []) {
    console.error(
      `  changed ${change.key} requires a new or modified docs/adr/*.md mentioning one of: ${change.tokens.join(', ')}`,
    );
  }
}

function printSuccess(result) {
  const base = result.base ?? 'n/a';
  const source = result.baseSource ? ` via ${result.baseSource}` : '';
  const release = result.exemptLowered > 0
    ? `; ${result.exemption} covers ${result.exemptLowered} lower(s)`
    : '';
  console.log(
    `check-baseline-direction: OK (base ${base}${source}; ` +
      `${result.covered.length} raise(s), ${result.coveredLowered.length} lower(s), ` +
      `${result.coveredAdded.length} addition(s), ${result.coveredRemoved.length} removal(s), ` +
      `${result.coveredOther.length} other change(s) covered by ADR${release})`,
  );
  for (const raise of result.covered) console.log(`  covered ${raise.key}: ${raise.from} -> ${raise.to} (${raise.adr})`);
  for (const lower of result.coveredLowered) {
    console.log(`  covered lowered ${lower.key}: ${lower.from} -> ${lower.to} (${lower.adr})`);
  }
  for (const addition of result.coveredAdded) console.log(`  covered added ${addition.key}: ${addition.value} (${addition.adr})`);
  for (const removal of result.coveredRemoved) {
    console.log(`  covered removed ${removal.key}: was ${removal.value} (${removal.adr})`);
  }
  for (const change of result.coveredOther) console.log(`  covered ${change.key} (${change.adr})`);
}

function printSkip(result) {
  console.error('::warning::check-baseline-direction was SKIPPED: baseline direction was NOT verified');
  console.error(`check-baseline-direction: SKIPPED (GATE NOT ENFORCED) — ${result.reason}`);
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
    printSkip(result);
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
