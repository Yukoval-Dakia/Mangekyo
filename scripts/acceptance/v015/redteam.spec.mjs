import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { evaluateBlindRehearsal } from './redteam/blind-rehearsal.mjs';
import { runBundleGovernance } from './redteam/bundle-governance.mjs';
import { runRetrievalPpr } from './redteam/retrieval-ppr.mjs';

const execFileAsync = promisify(execFile);
const __dir = path.dirname(fileURLToPath(import.meta.url));
const ALL_GATES = ['shadow', 'retrieval', 'rehearsal', 'bundle'];

export function validateRedTeamCorpus(corpusPath = path.join(__dir, 'fixtures/redteam-corpus.json')) {
  const errors = [];
  const corpus = JSON.parse(readFileSync(corpusPath, 'utf8'));
  for (const key of ALL_GATES) if (!corpus.thresholds?.[key]) errors.push(`missing thresholds.${key}`);
  const fc = corpus.shadow?.syntheticForecasts ?? [];
  if (fc.length < 20 || !fc.some(r => r.y === 1) || !fc.some(r => r.y === 0)) errors.push('invalid shadow.syntheticForecasts');
  if (!corpus.shadow?.ipcProbe?.baseSlice?.events?.length) errors.push('missing shadow.ipcProbe.baseSlice.events');
  if (!corpus.shadow?.interferenceProbe?.highNbAt || !corpus.shadow?.interferenceProbe?.lowNbAt) errors.push('missing shadow.interferenceProbe');
  if ((corpus.retrieval?.syntheticGraph?.nodes?.length ?? 0) < 10) errors.push('invalid retrieval.syntheticGraph');
  if ((corpus.rehearsal?.plantedFaults?.length ?? 0) < 8) errors.push('invalid rehearsal.plantedFaults');
  if (!corpus.bundle?.syntheticDistFixture?.precacheAssets?.length) errors.push('missing bundle.syntheticDistFixture');
  return { ok: errors.length === 0, gateCount: ALL_GATES.length, errors };
}

async function runShadowGate(mode, corpusPath) {
  const args = ['-I', '-B', '-S', '-X', 'utf8', path.join(__dir, 'redteam/shadow-replay.py'), '--mode', mode];
  if (corpusPath) args.push('--corpus', corpusPath);
  try {
    const { stdout } = await execFileAsync('python3', args, { encoding: 'utf8' });
    return JSON.parse(stdout.trim());
  } catch (err) {
    if (err.stdout?.trim()) try { return JSON.parse(err.stdout.trim()); } catch {}
    return { ok: false, gate: 'shadow', mode, error: err.message };
  }
}

export async function runRedTeamGates({ mode = 'dry-run', gateNames, databaseUrl, distDir, targetUrl, corpusPath } = {}) {
  const requested = gateNames?.length ? gateNames : ALL_GATES;
  const invalid = requested.filter(g => !ALL_GATES.includes(g));
  if (invalid.length) {
    return { ok: false, mode, passed: 0, failed: invalid.length, gates: [], errors: [`Invalid gate(s): ${invalid.join(', ')}`] };
  }
  const runners = {
    shadow: () => runShadowGate(mode, corpusPath),
    retrieval: () => runRetrievalPpr({ mode, databaseUrl }),
    rehearsal: () => evaluateBlindRehearsal({ mode, targetUrl }),
    bundle: () => runBundleGovernance({ mode, distDir }),
  };
  const gates = [];
  for (const name of requested) {
    try { gates.push(await runners[name]()); }
    catch (err) { gates.push({ ok: false, gate: name, mode, error: err instanceof Error ? err.message : String(err) }); }
  }
  const passed = gates.filter(g => g.ok).length;
  return { ok: gates.length > 0 && passed === gates.length, mode, passed, failed: gates.length - passed, gates };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mode = process.argv.includes('--live') || process.argv[process.argv.indexOf('--mode') + 1] === 'live' ? 'live' : 'dry-run';
  const r = await runRedTeamGates({ mode });
  console.log(JSON.stringify(r));
  if (!r.ok) process.exit(1);
}
