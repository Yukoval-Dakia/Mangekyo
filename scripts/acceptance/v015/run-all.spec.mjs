import { pathToFileURL } from 'node:url';
import { validateJourneyCatalog, runGoldenJourneys } from './journeys.spec.mjs';
import { startIsolatedStudio } from './lib/chaos-and-clock.mjs';
import { validateRedTeamCorpus, runRedTeamGates } from './redteam.spec.mjs';

const VALID_GATES = new Set(['shadow', 'retrieval', 'rehearsal', 'bundle']);

export function parseCliArgs(argv) {
  let mode = 'dry-run', targetUrl, allowRestart = false, redteamMode;
  const journeyIds = [], gateNames = [], errors = [];
  const nextVal = i => (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : null);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') mode = 'dry-run';
    else if (a === '--isolated') mode = 'isolated';
    else if (a === '--allow-restart') allowRestart = true;
    else if (a === '--target') { const v = nextVal(i); if (!v) errors.push('Missing --target'); else { targetUrl = v; mode = 'live'; i++; } }
    else if (a === '--redteam-mode') { const v = nextVal(i); if (v !== 'dry-run' && v !== 'live') errors.push(`Invalid --redteam-mode: ${v ?? ''}`); else { redteamMode = v; i++; } }
    else if (a === '--journey') {
      const raw = nextVal(i); if (!raw) { errors.push('Missing --journey'); continue; }
      i++;
      for (const t of raw.split(',')) { const n = Number(t); if (!t || !Number.isInteger(n) || n < 1 || n > 8) errors.push(`Invalid --journey: ${t}`); else journeyIds.push(n); }
    } else if (a === '--gate') {
      const raw = nextVal(i); if (!raw) { errors.push('Missing --gate'); continue; }
      i++;
      for (const t of raw.split(',')) { if (!VALID_GATES.has(t)) errors.push(`Invalid --gate: ${t}`); else gateNames.push(t); }
    } else errors.push(`Unknown argument: ${a}`);
  }
  return { mode, redteamMode, targetUrl, allowRestart, journeyIds, gateNames, errors };
}

export async function runAll(argv = process.argv.slice(2)) {
  const opts = parseCliArgs(argv);
  if (opts.errors.length) {
    return { ok: false, mode: opts.mode, targetUrl: opts.targetUrl ?? null, errors: opts.errors, catalogValidation: { ok: false, skipped: true }, corpusValidation: { ok: false, skipped: true }, journeys: null, redteam: null };
  }
  const runJourneys = opts.journeyIds.length > 0 || opts.gateNames.length === 0;
  const runGates = opts.gateNames.length > 0 || opts.journeyIds.length === 0;
  const catalogValidation = runJourneys ? validateJourneyCatalog() : { ok: true, skipped: true };
  const corpusValidation = runGates ? validateRedTeamCorpus() : { ok: true, skipped: true };
  const journeys = runJourneys ? await runGoldenJourneys({ mode: opts.mode, targetUrl: opts.targetUrl, journeyIds: opts.journeyIds.length ? opts.journeyIds : undefined, allowRestart: opts.allowRestart }) : null;
  let redteam = null;
  if (runGates) {
    const rtMode = opts.redteamMode ?? (opts.mode === 'dry-run' ? 'dry-run' : 'live');
    let iso = null;
    try {
      let rtTarget = opts.targetUrl;
      if (opts.mode === 'isolated' && rtMode === 'live' && !rtTarget && (!opts.gateNames.length || opts.gateNames.includes('rehearsal'))) {
        iso = await startIsolatedStudio();
        rtTarget = iso.url;
      }
      redteam = await runRedTeamGates({ mode: rtMode, gateNames: opts.gateNames.length ? opts.gateNames : undefined, targetUrl: rtTarget });
    } catch (err) {
      redteam = { ok: false, mode: rtMode, passed: 0, failed: 1, gates: [], error: err instanceof Error ? err.message : String(err) };
    } finally { if (iso) await iso.stop().catch(() => {}); }
  }
  const ok = catalogValidation.ok && corpusValidation.ok && (journeys ? journeys.ok : true) && (redteam ? redteam.ok : true);
  return { ok, mode: opts.mode, targetUrl: opts.targetUrl ?? null, catalogValidation, corpusValidation, journeys, redteam };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await runAll();
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exit(1);
}
