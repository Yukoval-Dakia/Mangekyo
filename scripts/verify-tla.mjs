#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SPECS = path.join(ROOT, '.agents', 'skills', 'formal-verify-mangekyo', 'specs');
const MODELS = [
  { name: 'CommandIdempotencyAndRev', invariants: ['Inv_NoBurnedResurrection',
    'Inv_IdempotentReceiptStable', 'Inv_NoLostUpdate', 'Inv_GrantContinuationSound'] },
  { name: 'ExclusiveEffectAndOcrLock', invariants: ['Inv_AtMostOncePaidSend',
    'Inv_NoStaleGenerationCommit', 'Inv_ExclusiveMaintenanceLease', 'Inv_CircuitBreakerMonotonic'] },
];

function declaredInvariants(cfg) {
  const names = [];
  let active = false;
  for (const raw of cfg.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line === 'INVARIANTS') { active = true; continue; }
    if (/^[A-Z]+(?:\s|$)/.test(line)) { active = false; continue; }
    if (active) names.push(line);
  }
  return names;
}

function validateModel(model) {
  const errors = [];
  const tlaPath = path.join(SPECS, `${model.name}.tla`);
  const cfgPath = path.join(SPECS, `${model.name}.cfg`);
  for (const file of [tlaPath, cfgPath]) {
    if (!existsSync(file) || readFileSync(file, 'utf8').trim() === '') errors.push(`missing/empty: ${file}`);
  }
  if (errors.length) return errors;
  const tla = readFileSync(tlaPath, 'utf8');
  const cfg = readFileSync(cfgPath, 'utf8');
  if (!tla.includes(`---- MODULE ${model.name} ----`)) errors.push('.tla module header missing/mismatched');
  if (!tla.includes('====')) errors.push('.tla missing closing ==== marker');
  if (!/^Init\s*==/m.test(tla) || !/^Next\s*==/m.test(tla)) errors.push('.tla missing Init/Next');
  if (!/^INIT\s+\S+/m.test(cfg) || !/^NEXT\s+\S+/m.test(cfg)) errors.push('.cfg missing INIT/NEXT');
  const declared = declaredInvariants(cfg);
  if (!declared.length) errors.push('.cfg has no non-empty INVARIANTS declaration');
  const defined = name => new RegExp(`^${name}\\s*==`, 'm').test(tla);
  for (const name of model.invariants) {
    if (!declared.includes(name)) errors.push(`.cfg missing invariant ${name}`);
    if (!defined(name)) errors.push(`.tla missing invariant ${name}`);
  }
  for (const name of declared) if (!defined(name)) errors.push(`.tla missing declared invariant ${name}`);
  return errors;
}

function findOnPath(name) {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const file = path.join(dir, name);
    try {
      accessSync(file, constants.X_OK);
      return file;
    } catch {
      // keep searching PATH
    }
  }
  return null;
}

function resolveRuntime() {
  const tlc = findOnPath('tlc');
  if (tlc) return { command: tlc, args: [] };
  const java = findOnPath('java') ?? (process.env.JAVA_HOME && path.join(process.env.JAVA_HOME, 'bin', 'java'));
  if (!java || !existsSync(java)) return null;
  const jars = [process.env.TLA2TOOLS_JAR, '/usr/local/share/tla2tools.jar',
    path.join(os.homedir(), 'tla2tools.jar')].filter(Boolean);
  const jar = jars.find(file => existsSync(file));
  return jar ? { command: java, args: ['-XX:+UseParallelGC', '-cp', jar, 'tlc2.TLC'] } : null;
}

function runModel(model, runtime) {
  const meta = mkdtempSync(path.join(os.tmpdir(), 'mangekyo-tla-'));
  let run;
  try {
    const args = [...runtime.args, '-metadir', meta, '-config', `${model.name}.cfg`, `${model.name}.tla`];
    run = spawnSync(runtime.command, args, { cwd: SPECS, encoding: 'utf8', timeout: 120_000, maxBuffer: 16e6 });
  } finally {
    rmSync(meta, { recursive: true, force: true });
  }
  const output = `${run.stdout ?? ''}\n${run.stderr ?? ''}`;
  const match = output.match(/(\d[\d,]*) states generated, (\d[\d,]*) distinct states found, (\d[\d,]*) states left/);
  const noError = output.includes('Model checking completed. No error has been found.');
  const exit = run.status ?? run.signal ?? run.error?.message ?? 'unknown';
  return run.error || run.status !== 0 || !noError || !match || match[3] !== '0'
    ? { ok: false, detail: `TLC failed (exit ${exit})`, output }
    : { ok: true, generated: match[1], distinct: match[2] };
}

const args = process.argv.slice(2);
const unknown = args.filter(arg => arg !== '--syntax-only');
if (unknown.length) {
  console.error(`Usage: node scripts/verify-tla.mjs [--syntax-only]\nUnknown arguments: ${unknown.join(' ')}`);
  process.exit(2);
}
const errors = MODELS.flatMap(model => validateModel(model).map(error => `${model.name}: ${error}`));
if (errors.length) {
  for (const error of errors) console.error(`[TLA] ${error}`);
  process.exit(1);
}
console.log(`[TLA] ${MODELS.length} models statically valid (files complete, invariants declared).`);
if (args.includes('--syntax-only')) process.exit(0);
const runtime = resolveRuntime();
if (!runtime) {
  console.error('[TLA] TLC runtime not found; refusing to report success without model checking.');
  console.error('[TLA] Install `tlc` on PATH, or Java 17+ with tla2tools.jar:');
  console.error('[TLA]   export TLA2TOOLS_JAR=/absolute/path/to/tla2tools.jar');
  console.error('[TLA]   or place the jar at /usr/local/share/tla2tools.jar or ~/tla2tools.jar');
  console.error('[TLA]   download: https://github.com/tlaplus/tlaplus/releases/latest/download/tla2tools.jar');
  console.error('[TLA] Static-only check (NOT a TLC proof): node scripts/verify-tla.mjs --syntax-only');
  process.exit(1);
}
let failed = false;
for (const model of MODELS) {
  const result = runModel(model, runtime);
  if (!result.ok) {
    console.error(`[TLA] ${model.name}: ${result.detail}`);
    console.error(result.output.trim());
    failed = true;
    continue;
  }
  console.log(`[TLA] ${model.name}: ${result.generated} states generated, ${result.distinct} distinct, 0 violations`);
}
process.exit(failed ? 1 : 0);
