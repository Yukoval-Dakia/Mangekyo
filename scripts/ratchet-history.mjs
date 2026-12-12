import { readFile } from 'node:fs/promises';
import path from 'node:path';

const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const ticketPattern = /^MAN-[1-9]\d*$/;
const isRecord = value => value && typeof value === 'object' && !Array.isArray(value);

function compareVersions(a, b) {
  const prior = b.split('.').map(Number);
  return a.split('.').map((part, i) => Number(part) - prior[i]).find(delta => delta !== 0) ?? 0;
}

// Recompute from measurements, so a retry of the latest version can replace its
// sample without accumulating another interval or inheriting a stale decision.
function classify(releases) {
  let previous;
  let streaks = new Map();
  for (const { version, actual, reopened } of releases) {
    if (!versionPattern.test(version) || (previous && compareVersions(version, previous.version) <= 0)
      || !isRecord(actual) || !isRecord(reopened)) throw new Error('invalid or out-of-order release history');
    for (const [key, ticket] of Object.entries(reopened)) {
      if (!ticketPattern.test(ticket) || streaks.get(key) !== 2 || !Object.hasOwn(actual, key)) {
        throw new Error(`expected a settled line bucket and MAN ticket, received ${key}:${ticket}`);
      }
    }
    const next = new Map();
    for (const [key, value] of Object.entries(actual)) {
      if (!Number.isSafeInteger(value) || value < 0) throw new Error(`invalid measurement for ${key}`);
      const last = previous?.actual[key];
      const streak = streaks.get(key) ?? 0;
      const small = last !== undefined && last - value < Math.max(last / 100, 20);
      if (Object.hasOwn(reopened, key)) next.set(key, 0);
      else if (streak === 2) next.set(key, 2);
      else next.set(key, small ? streak + 1 : 0);
    }
    previous = { version, actual };
    streaks = next;
  }
  return new Set([...streaks].filter(([, count]) => count === 2).map(([key]) => key));
}

export async function planReleaseHistory(root, actual, reopen) {
  const file = path.join(root, 'scripts/ratchet-release-history.json');
  const { version } = JSON.parse(await readFile(path.join(root, 'release-meta.json'), 'utf8'));
  const original = await readFile(file, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  const history = original === undefined ? { schemaVersion: 1, releases: [] } : JSON.parse(original);
  if (history.schemaVersion !== 1 || !Array.isArray(history.releases)) throw new Error('invalid release history');
  const { releases } = history;
  if (original !== undefined && !releases.length) throw new Error('empty release history');
  if (original !== undefined) classify(releases);
  const retry = releases.at(-1)?.version === version ? releases.pop() : null;
  const reopened = { ...retry?.reopened };
  for (const entry of reopen) {
    const [key, ticket, ...rest] = entry.split(':');
    if (!Object.hasOwn(actual, key) || !ticketPattern.test(ticket) || rest.length || (Object.hasOwn(reopened, key) && reopened[key] !== ticket)) {
      throw new Error(`invalid --reopen=${entry}, expected bucket:MAN-123`);
    }
    reopened[key] = ticket;
  }
  releases.push({ version, actual, reopened });
  const settled = classify(releases);
  const text = JSON.stringify(history, null, 2) + '\n';
  return { file, version, text, changed: text !== original, settled };
}
