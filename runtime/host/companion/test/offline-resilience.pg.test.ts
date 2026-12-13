import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { expect, it } from 'vitest';
import { testDatabaseUrl } from '../../../../kernel/test/learner-database.ts';
import { freePort } from './fixtures/studio-http.ts';

const studioDir = fileURLToPath(new URL('../..', import.meta.url));

it.skipIf(!testDatabaseUrl)('PRD §9.10 serves Today and grading without a model route or Temporal', { timeout: 60_000 }, async () => {
  const schema = `test_${Date.now().toString(36)}${Math.floor(Math.random() * 1e6)}`;
  const pool = new pg.Pool({ connectionString: testDatabaseUrl, max: 2, options: '-c synchronous_commit=off' });
  const httpPort = await freePort();
  const temporalPort = await freePort();
  const directory = mkdtempSync(join(tmpdir(), 'mangekyo-offline-'));
  let log = '';
  const studio = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], {
    cwd: studioDir,
    env: {
      PATH: process.env.PATH!,
      PGOPTIONS: '-c synchronous_commit=off',
      MANGEKYO_PORT: String(httpPort),
      MANGEKYO_DATABASE_URL: testDatabaseUrl!,
      MANGEKYO_DATABASE_SCHEMA: schema,
      TEMPORAL_ADDRESS: `127.0.0.1:${temporalPort}`,
      MANGEKYO_SETTINGS_FILE: join(directory, 'provider.json'),
      MANGEKYO_WORKSPACE_ACCESS_FILE: join(directory, 'workspace.json'),
    },
  });
  studio.stdout.on('data', data => { log += data; });
  studio.stderr.on('data', data => { log += data; });
  const exited = new Promise<number | null>(resolve => studio.once('close', code => resolve(code)));
  const reqHeaders = { connection: 'close' };
  const get = () => fetch(`http://127.0.0.1:${httpPort}/api/practice/riding`, { headers: reqHeaders, signal: AbortSignal.timeout(3000) });
  try {
    let ready = false;
    for (let i = 0; i < 300 && !ready; i++) {
      if (studio.exitCode !== null || studio.signalCode !== null) throw new Error('Studio 进程提前退出：' + log);
      try {
        ready = (await get()).status === 200;
      } catch {
        await delay(60);
      }
    }
    expect(ready, log).toBe(true);
    const surface = await fetch(`http://127.0.0.1:${httpPort}/api/kernel/surface`, { headers: reqHeaders, signal: AbortSignal.timeout(3000) });
    expect(surface.status).toBe(200);
    expect(await surface.json()).toMatchObject({
      modules: expect.arrayContaining(['activity', 'plan']),
      commands: expect.arrayContaining([{ module: 'activity', type: 'activity.recordEvidence' }]),
      facts: expect.arrayContaining([{ module: 'activity', type: 'activity.studyTurn' }]),
    });
    const origin = `http://127.0.0.1:${httpPort}`;
    const post = (route: string, body: object) => fetch(origin + route, {
      method: 'POST', headers: { 'content-type': 'application/json', connection: 'close' }, body: JSON.stringify(body),
      signal: AbortSignal.timeout(3000),
    });
    const saved = await post('/api/papers', { requestId: 'offline-prd-paper', title: '离线复习卷',
      questions: [{ kind: 'numeric', prompt: '1 + 1 = ?', answer: 2, tolerance: 0 }] });
    expect(saved.status).toBe(201);
    const { id } = await saved.json() as { id: string };
    const today = await fetch(origin + '/api/today?timeZone=UTC', { headers: reqHeaders, signal: AbortSignal.timeout(3000) });
    expect(today.status).toBe(200);
    expect(await today.json()).toMatchObject({ items: [{ candidate: { open: { id, kind: 'activity' } } }] });
    const attempt = await post(`/api/papers/${id}/attempts`, { requestId: 'offline-prd-attempt', answers: { q1: '2' } });
    expect(attempt.status).toBe(200);
    const paper = await fetch(`${origin}/api/papers/${id}`, { headers: reqHeaders, signal: AbortSignal.timeout(3000) });
    expect(await paper.json()).toMatchObject({ attempts: [{ feedback: [{ result: 'correct' }] }] });
    for (let i = 0; i < 5; i++) {
      expect((await get()).status).toBe(200);
      await delay(80);
      expect(studio.exitCode, log).toBeNull();
    }
  } finally {
    studio.kill('SIGTERM');
    const code = await Promise.race([exited, delay(15_000).then(() => {
      studio.kill('SIGKILL');
      return 'timeout' as const;
    })]);
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    await pool.end();
    rmSync(directory, { recursive: true, force: true });
    if (code === 'timeout') throw new Error('Studio 未能在 SIGTERM 后干净退出：' + log);
  }
});
