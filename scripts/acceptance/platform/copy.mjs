import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

// p0_copy is an approved, inactive local restore. Never open it as the benchmark target.
export async function cloneRestore(pg, url) {
  const adminUrl = new URL(url);
  adminUrl.pathname = '/postgres';
  const admin = new pg.Client({ connectionString: adminUrl.href });
  const name = 'p0_run_' + randomBytes(12).toString('hex');
  const target = new URL(url);
  target.pathname = '/' + name;
  await admin.connect();
  try {
    const { rows } = await admin.query('SELECT current_database() AS db, current_setting($1) AS version', ['server_version_num']);
    assert(rows[0].db === 'postgres' && Math.floor(Number(rows[0].version) / 10000) === 18);
    await admin.query('CREATE DATABASE ' + name + ' TEMPLATE p0_copy');
  } catch (error) {
    await admin.end();
    throw error;
  }
  return {
    url: target,
    async close() {
      try {
        await admin.query('DROP DATABASE ' + name);
      } finally {
        await admin.end();
      }
    },
  };
}

// The ledger uses learner ticks, not a global sequence. Include the durable event cursor too.
export async function ledger(db) {
  const { rows } = await db.query(`SELECT
    (SELECT count(*) FROM facts) facts,
    (SELECT count(*) FROM fact_revs) revisions,
    (SELECT max(changed_tick) FROM facts) last_head,
    (SELECT max(tick) FROM fact_revs) last_revision,
    (SELECT count(*) FROM commands) commands,
    (SELECT max(tick) FROM commands) last_command,
    (SELECT sum(clock) FROM learners) clocks,
    (SELECT max(seq) FROM durable_job_events) last_event`);
  return rows[0];
}
