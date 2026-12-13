import assert from 'node:assert/strict';
import test from 'node:test';

const domain = await import('@mangekyo/kernel');

test('domain package has no database execution entrypoint', async () => {
  assert.equal('createPgDb' in domain, false);
  assert.equal('createPgliteDb' in domain, false);
  await assert.rejects(
    import('@mangekyo/kernel/db'),
    (error) => error?.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED',
  );
});

test('host API entry exposes the host-only runtime barrel', async () => {
  const host = await import('@mangekyo/kernel/host-api');
  assert.equal(typeof host.openDurableJobs, 'function');
  assert.equal(typeof host.mountDurableJobRoutes, 'function');
  assert.equal(typeof host.createPgDb, 'function');
  assert.equal(typeof host.factId, 'function');
  assert.equal(typeof host.runEffect, 'function');
  assert.equal(typeof host.isBusSpoilerProtected, 'function');
  assert.equal(typeof host.projectBusSpoilers, 'function');
  assert.equal(host.stripSpoilerFields, domain.stripSpoilerFields);
  // Named surface, not `export *`: domain-only exports must stay out of the host barrel.
  assert.equal('answerControlView' in host, false);
  assert.equal(typeof domain.answerControlView, 'function');
  // Host assembly lives in runtime/host, not in the kernel public surface (ADR-0027).
  assert.equal('createLearnerHost' in host, false);
  assert.equal('createLearnerHost' in domain, false);
});

test('missing fact classification survives separate package loads', async () => {
  const built = await import('./package/dist/kernel/src/index.js');
  assert.notEqual(built.FactNotFoundError, domain.FactNotFoundError);
  assert.ok(new built.FactNotFoundError() instanceof domain.FactNotFoundError);
  assert.ok(new domain.FactNotFoundError() instanceof built.FactNotFoundError);
  assert.ok(!(new Error('missing') instanceof domain.FactNotFoundError));
});
