#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HARNESS_DIR = dirname(fileURLToPath(import.meta.url));
const PY_HARNESS = join(HARNESS_DIR, 'python-harness.py');
const NODE_HARNESS = join(HARNESS_DIR, 'node-harness.mjs');

function readStdin() {
  return new Promise(resolve => {
    const chunks = [];
    process.stdin.on('data', chunk => chunks.push(chunk));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', () => resolve(''));
  });
}

function capText(text, maxBytes) {
  const buf = Buffer.from(String(text ?? ''), 'utf8');
  return buf.length <= maxBytes ? String(text ?? '') : buf.subarray(0, maxBytes).toString('utf8');
}

function parseRssKb(metaText, nonce) {
  let rssKb = 0;
  const pattern = new RegExp(`^MGKYO_RSS_${nonce}=(\\d+)$`, 'gm');
  for (const match of String(metaText ?? '').matchAll(pattern)) {
    rssKb = Math.max(rssKb, Number.parseInt(match[1] ?? '0', 10));
  }
  return rssKb;
}

function harnessInvocation(req, kind, sourcePath, cpuSec, memoryMb) {
  const submode = req.entrypoint === undefined ? 'script' : 'entry';
  const tail = req.entrypoint === undefined ? [] : [String(req.entrypoint)];
  if (req.language === 'python') {
    const rest = kind === 'check'
      ? ['check', sourcePath, cpuSec, memoryMb]
      : ['run', sourcePath, submode, cpuSec, memoryMb, ...tail];
    return { cmd: 'python3', args: ['-I', PY_HARNESS, ...rest] };
  }
  const rest = kind === 'check' ? ['check', sourcePath] : ['run', sourcePath, submode, ...tail];
  const vmFlag = kind === 'check' ? ['--experimental-vm-modules'] : [];
  return {
    cmd: process.execPath,
    args: [
      '--no-warnings', ...vmFlag, `--max-old-space-size=${memoryMb}`, '--disable-proto=throw',
      '--no-addons', '--permission', `--allow-fs-read=${sourcePath}`, NODE_HARNESS, ...rest,
    ],
  };
}

function runHarness(spec, opts) {
  const nonce = randomBytes(16).toString('hex');
  const child = spawnSync(spec.cmd, spec.args, {
    cwd: opts.cwd,
    input: opts.input,
    encoding: 'utf8',
    timeout: opts.timeout,
    maxBuffer: opts.maxBuffer,
    stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
    env: { ...opts.env, MGKYO_META_NONCE: nonce },
  });
  const rssKb = parseRssKb(child.output?.[3] ?? '', nonce);
  return { child, rssKb };
}

async function main() {
  const raw = await readStdin();
  const req = JSON.parse(raw || '{}');
  const tmpRoot = realpathSync(tmpdir());
  const workDir = mkdtempSync(join(tmpRoot, 'mgkyo-box-'));
  const results = [];
  let timedOut = false;
  let compileError;
  let peakRssKb = 0;

  try {
    const ext = req.language === 'python' ? 'py' : (req.language === 'typescript' ? 'mts' : 'mjs');
    const sourcePath = join(workDir, `student.${ext}`);
    writeFileSync(sourcePath, String(req.sourceCode ?? ''), { encoding: 'utf8', mode: 0o400 });

    const perCaseTimeout = Math.max(100, Number(req.limits?.timeoutMs ?? 2000));
    const maxOutputBytes = Math.max(1024, Number(req.limits?.maxOutputBytes ?? 65536));
    const memoryMb = String(Math.max(32, Math.min(512, Math.round(Number(req.limits?.memoryMb ?? 128)))));
    const cpuSec = String(Math.ceil(perCaseTimeout / 1000) + 1);
    const deadline = Date.now() + Math.max(perCaseTimeout, Number(req.totalTimeoutMs ?? 15000));
    const cases = Array.isArray(req.cases) ? req.cases : [];
    const childEnv = {
      PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
      HOME: workDir,
      TMPDIR: workDir,
      PYTHONDONTWRITEBYTECODE: '1',
      PYTHONNOUSERSITE: '1',
      PYTHONSAFEPATH: '1',
      PYTHONUTF8: '1',
      NODE_OPTIONS: '',
    };

    const checkSpec = harnessInvocation(req, 'check', sourcePath, cpuSec, memoryMb);
    const preBudget = Math.min(5000, Math.max(2000, perCaseTimeout), Math.max(1, deadline - Date.now()));
    const { child: precheck, rssKb: preRss } = runHarness(checkSpec, {
      cwd: workDir, timeout: preBudget, maxBuffer: Math.max(maxOutputBytes, 65536) * 2, env: childEnv,
    });
    peakRssKb = Math.max(peakRssKb, preRss);
    if (precheck.error?.code === 'ETIMEDOUT' && Date.now() >= deadline) {
      timedOut = true;
    } else if (precheck.status !== 0) {
      const detail = capText((precheck.stderr || '').trim() || '语法预检失败。', maxOutputBytes);
      compileError = detail;
      const exitCode = Number.isInteger(precheck.status) ? precheck.status : 1;
      for (const tc of cases) {
        results.push({ caseId: tc.caseId, status: 'syntax_error', stderr: detail, durationMs: 0, exitCode });
      }
    } else {
      const runSpec = harnessInvocation(req, 'run', sourcePath, cpuSec, memoryMb);
      for (const tc of cases) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          timedOut = true;
          results.push({ caseId: tc.caseId, status: 'timeout', durationMs: 0 });
          continue;
        }
        const started = Date.now();
        const { child, rssKb } = runHarness(runSpec, {
          cwd: workDir,
          input: String(tc.input ?? ''),
          timeout: Math.min(perCaseTimeout, remaining),
          maxBuffer: maxOutputBytes * 2,
          env: childEnv,
        });
        peakRssKb = Math.max(peakRssKb, rssKb);
        const durationMs = Math.max(0, Date.now() - started);
        if (child.error?.code === 'ETIMEDOUT') {
          results.push({ caseId: tc.caseId, status: 'timeout', durationMs });
          continue;
        }
        if (child.error?.code === 'ENOBUFS') {
          results.push({ caseId: tc.caseId, status: 'output_limit_exceeded', durationMs });
          continue;
        }
        const stdout = capText(child.stdout ?? '', maxOutputBytes);
        const stderr = capText(child.stderr ?? '', maxOutputBytes);
        const exitCode = Number.isInteger(child.status) ? child.status : 1;
        if (exitCode !== 0) {
          results.push({
            caseId: tc.caseId,
            status: 'runtime_error',
            actualOutput: stdout,
            ...(stderr.trim() ? { stderr } : {}),
            durationMs,
            exitCode,
          });
          continue;
        }
        results.push({
          caseId: tc.caseId,
          status: 'passed',
          actualOutput: stdout,
          ...(stderr.trim() ? { stderr } : {}),
          durationMs,
          exitCode: 0,
        });
      }
    }
  } catch (err) {
    compileError = err instanceof Error ? err.message : String(err);
  } finally {
    try { rmSync(workDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  const peakMemoryMb = peakRssKb > 0 ? Math.round((peakRssKb / 1024) * 100) / 100 : undefined;
  const report = {
    results,
    ...(compileError ? { compileError } : {}),
    ...(timedOut ? { timedOut: true } : {}),
    ...(peakMemoryMb !== undefined ? { peakMemoryMb } : {}),
  };
  process.stdout.write(JSON.stringify(report) + '\n');
}

main().catch(err => {
  process.stdout.write(JSON.stringify({ results: [], compileError: err instanceof Error ? err.message : String(err) }) + '\n');
});
